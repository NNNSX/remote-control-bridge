#!/usr/bin/env node
/**
 * Compact client for the loopback Remote Control Bridge single service.
 * Default output is bounded: `wait`/`run` print one terminal summary instead of
 * the raw job document (which echoes the command and duplicates stdout in an
 * events array — large outputs freeze agent terminals). Use --full for raw JSON.
 *
 * Transfers (upload/download) use raw node:http requests instead of fetch so
 * long transfers are not killed by undici's 300s header/body timeouts, and
 * support offset resume, retry with backoff, and optional directory batch mode.
 */

import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';

const base = process.env.RCB_BRIDGE_URL || 'http://127.0.0.1:8877';
const DEFAULT_MAX_CHARS = 12000;
const DEFAULT_MAX_WAIT_SECONDS = 1800;
const BOOLEAN_FLAGS = new Set(['full', 'quiet', 'verify', 'dry-run', 'no-resume', 'dir', 'proxy']);
const REPEATABLE_FLAGS = new Set(['exclude']);
const RESUME_KEEP_THRESHOLD = 50 * 1024 * 1024;
const TRANSFER_STALL_MS = 60000;
const RETRYABLE_NETWORK_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'EAI_AGAIN']);
const FATAL_TRANSFER_PATTERN = /ENOSPC|EACCES|ENOENT|No such file|permission denied|No space left|size mismatch|authentication|denied/i;

const bridgeUrl = new URL(base);
const transport = bridgeUrl.protocol === 'https:' ? https : http;
const bridgeHost = {
  hostname: bridgeUrl.hostname,
  port: Number(bridgeUrl.port || (bridgeUrl.protocol === 'https:' ? 443 : 80)),
  // The bridge binds IPv4 loopback only; a named host would otherwise risk
  // resolving to ::1 first on Windows.
  ...(net.isIP(bridgeUrl.hostname) === 0 ? { family: 4 } : {}),
};

const interruptState = { interrupted: false, controllers: new Set(), activeDownloadParts: new Set() };
process.on('SIGINT', () => {
  if (interruptState.interrupted) process.exit(1);
  interruptState.interrupted = true;
  process.stderr.write('\nbridge-client: interrupt received, stopping transfers...\n');
  for (const controller of interruptState.controllers) { try { controller.abort(); } catch {} }
});

function usage(message) {
  if (message) console.error(`Error: ${message}`);
  console.error(`Usage:
  node bridge-client.mjs status
  node bridge-client.mjs sessions
  node bridge-client.mjs run --command <shell-command> [--timeout-seconds <positive-int>]
                             [--proxy] [--session <session-id-prefix>] [--full] [--quiet]
  node bridge-client.mjs submit --command <shell-command> [--timeout-seconds <positive-int>] [--proxy] [--full]
  node bridge-client.mjs proxy status|open|close [--session <session-id-prefix>]
  node bridge-client.mjs wait --job-id <job-id> [--interval-ms <positive-int>]
                              [--max-chars <positive-int>] [--max-wait <seconds>]
                              [--quiet] [--full]
  node bridge-client.mjs cancel --job-id <job-id>
  node bridge-client.mjs ls --path <remote-directory>
  node bridge-client.mjs tail --path <remote-file> [--lines <1-2000>]
  node bridge-client.mjs preview --path <remote-path>
  node bridge-client.mjs upload --local <local-file> --remote <remote-file-path>
                                [--no-resume] [--retries <0-10>] [--verify] [--quiet]
  node bridge-client.mjs download --remote <remote-file-path> --local <local-file>
                                  [--no-resume] [--retries <0-10>] [--verify] [--quiet]
  node bridge-client.mjs upload --dir --local <local-dir> --remote <remote-dir>
                                [--parallel <1-6>] [--on-conflict update|overwrite|skip]
                                [--exclude <glob>]... [--dry-run]
                                [--no-resume] [--retries <0-10>] [--verify] [--quiet]
  node bridge-client.mjs download --dir --remote <remote-dir> --local <local-dir>
                                  [--parallel <1-6>] [--on-conflict update|overwrite|skip]
                                  [--exclude <glob>]... [--dry-run]
                                  [--no-resume] [--retries <0-10>] [--verify] [--quiet]

  --session      target a specific session id (unique prefix) instead of the
                 default Agent route (newest authorized session)
  --full         print the raw document (submit reply / final job JSON) once
  --max-chars    cap for stdout in the compact wait summary (default 12000, stderr 2000)
  --max-wait     abort wait after N seconds and print the last known state (default 1800, 0 = unlimited)
  --quiet        suppress progress output and poll heartbeats on stderr
  --no-resume    disable offset resume (default: resume uploads via a deterministic
                 upload id and downloads via a local <file>.rcbpart sidecar)
  --retries      automatic retry count for transient transfer errors (default 3;
                 backoff 2s/4s/8s; fatal errors fail immediately)
  --verify       after the transfer, compare sha256 of the local file against
                 remote sha256sum (Linux remotes; adds a run job per file)
  --dir          batch mode: transfer a directory tree recursively
  --parallel     batch worker count, 1-6 (default 3)
  --on-conflict  batch policy when the target file exists (default update:
                 transfer when size or mtime differs; overwrite: always;
                 skip: never overwrite existing targets)
  --exclude      batch glob to skip, repeatable (*, ?, ** supported; a pattern
                 without / matches the file name at any depth)
  --dry-run      batch mode: list planned transfers and exit without moving data
  --proxy        run/submit: open the SOCKS reverse proxy for this job and inject
                 socks5h proxy environment variables into the remote command
                 (lets an offline host reach the internet through this machine;
                 the forward stays open afterwards — close it with "proxy close")

  Interrupted transfers (Ctrl-C) keep resumable parts and exit 130; rerun the
  same command to continue where they left off.`);
  process.exit(message ? 2 : 0);
}

function argsToMap(argv) {
  const map = new Map();
  const flags = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) usage(`unexpected argument: ${token}`);
    const key = token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) { flags.add(key); continue; }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) usage(`missing value for --${key}`);
    if (REPEATABLE_FLAGS.has(key)) {
      const list = map.has(key) ? map.get(key) : [];
      list.push(value);
      map.set(key, list);
    } else map.set(key, value);
    i += 1;
  }
  return { map, flags };
}

function positiveInt(value, name) {
  if (!/^\d+$/.test(value) || Number(value) <= 0) usage(`--${name} must be a positive integer`);
  return Number(value);
}

function nonNegativeInt(value, name) {
  if (!/^\d+$/.test(value)) usage(`--${name} must be a non-negative integer`);
  return Number(value);
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function makeAbortError() {
  return Object.assign(new Error('aborted by user interrupt'), { code: 'RCB_ABORT' });
}

function classifyTransferError(error) {
  if (error?.code === 'RCB_ABORT') return 'abort';
  const message = String(error?.message || '');
  if (FATAL_TRANSFER_PATTERN.test(message)) return 'fatal';
  if (RETRYABLE_NETWORK_CODES.has(error?.code)) return 'retry';
  if (/stalled|no bytes|end of file|EOF|socket hang up|premature close/i.test(message)) return 'retry';
  const status = Number(error?.status || 0);
  if ([408, 409, 425, 429, 500, 502, 503, 504].includes(status)) return 'retry';
  if ([400, 401, 403, 404].includes(status)) return 'fatal';
  return 'fatal';
}

function fmtBytes(value) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let size = Number(value) || 0;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${unit === 0 ? size : size.toFixed(1)} ${units[unit]}`;
}

function createProgress({ label, total = 0, quiet = false }) {
  if (quiet) return { add() {}, setBase() {}, setTotal() {}, clear() {}, finish() {} };
  const isTty = Boolean(process.stderr.isTTY);
  let baseBytes = 0;
  let done = 0;
  let knownTotal = total;
  let lastRender = 0;
  let lastNonTty = 0;
  let lastLineLen = 0;
  let finished = false;
  const render = (force) => {
    if (finished) return;
    const now = Date.now();
    if (!force && now - lastRender < 250) return;
    lastRender = now;
    const bytes = baseBytes + done;
    const pct = knownTotal > 0 ? ` (${Math.min(100, (bytes / knownTotal) * 100).toFixed(1)}%)` : '';
    const text = `${label}: ${fmtBytes(bytes)}${knownTotal > 0 ? ` / ${fmtBytes(knownTotal)}` : ''}${pct}`;
    if (isTty) {
      const pad = lastLineLen > text.length ? ' '.repeat(lastLineLen - text.length) : '';
      process.stderr.write(`\r${text}${pad}`);
      lastLineLen = text.length;
      return;
    }
    if (!force && now - lastNonTty < 2000) return;
    lastNonTty = now;
    process.stderr.write(`${text}\n`);
  };
  return {
    add(n) { done += n; render(false); },
    setBase(n) { baseBytes = Math.max(0, Number(n) || 0); done = 0; render(false); },
    setTotal(n) { knownTotal = Math.max(0, Number(n) || 0); render(true); },
    clear() {
      if (isTty && lastLineLen > 0) {
        process.stderr.write(`\r${' '.repeat(lastLineLen)}\r`);
        lastLineLen = 0;
      }
    },
    finish() {
      if (finished) return;
      render(true);
      finished = true;
      if (isTty) process.stderr.write('\n');
    },
  };
}

function withSession(requestPath, session) {
  if (!session) return requestPath;
  return `${requestPath}${requestPath.includes('?') ? '&' : '?'}session=${encodeURIComponent(session)}`;
}

async function request(requestPath, options = {}) {
  let response;
  try {
    response = await fetch(`${base}${requestPath}`, options);
  } catch (error) {
    throw new Error(`bridge unavailable at ${base}: ${error.message}`);
  }
  const contentType = response.headers.get('content-type') || '';
  const body = contentType.includes('application/json')
    ? await response.json()
    : await response.text();
  if (!response.ok) {
    const detail = typeof body === 'string' ? body : JSON.stringify(body);
    throw new Error(`bridge HTTP ${response.status}: ${detail}`);
  }
  return body;
}

function print(value) {
  if (typeof value === 'string') process.stdout.write(value.endsWith('\n') ? value : `${value}\n`);
  else process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function oneLine(text, limit) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}...`;
}

function truncate(text, limit) {
  const value = String(text ?? '');
  if (value.length <= limit) return { text: value, truncated: false };
  const head = Math.floor(limit * 0.6);
  const tail = limit - head;
  const marker = `\n...[truncated ${value.length - limit} of ${value.length} chars]...\n`;
  return { text: value.slice(0, head) + marker + value.slice(-tail), truncated: true };
}

function compactJob(job, maxChars) {
  const out = truncate(job?.stdout ?? '', maxChars);
  const err = truncate(job?.stderr ?? '', Math.min(2000, maxChars));
  return {
    job_id: job?.job_id ?? null,
    status: job?.status ?? null,
    exit_status: job?.exit_status ?? null,
    signal: job?.signal ?? null,
    error: job?.error ?? null,
    timed_out: job?.timed_out ?? null,
    duration_ms: job?.duration_ms ?? null,
    command: oneLine(job?.command, 160),
    stdout: out.text,
    stdout_truncated: out.truncated,
    stderr: err.text,
    stderr_truncated: err.truncated,
  };
}

async function pollJobTerminal({ jobId, session, quiet, maxWaitSeconds = DEFAULT_MAX_WAIT_SECONDS, interval = 1000, onPoll }) {
  const terminal = new Set(['completed', 'succeeded', 'failed', 'error', 'cancelled', 'canceled', 'done', 'timed_out', 'timeout']);
  const deadline = maxWaitSeconds > 0 ? Date.now() + maxWaitSeconds * 1000 : Infinity;
  const url = withSession(`/api/v1/agent/jobs/${encodeURIComponent(jobId)}`, session);
  let lastResult = null;
  while (Date.now() < deadline) {
    let result;
    let fetchAttempt = 0;
    for (;;) {
      try { result = await request(url); break; }
      catch (error) {
        fetchAttempt += 1;
        if (fetchAttempt >= 3) throw error;
        if (!quiet) process.stderr.write(`bridge: poll failed (${fetchAttempt}/2), retrying: ${error.message}\n`);
        await sleep(2000 * fetchAttempt);
      }
    }
    lastResult = result;
    const state = String(result?.status || '').toLowerCase();
    onPoll?.(state);
    if (terminal.has(state) || result?.finished_at) return { result, timedOut: false };
    if (Date.now() + interval >= deadline) break;
    await sleep(interval);
  }
  return { result: lastResult, timedOut: true };
}

async function waitJob({ jobId, options, flags }) {
  const interval = options.has('interval-ms') ? positiveInt(options.get('interval-ms'), 'interval-ms') : 1000;
  const maxChars = options.has('max-chars') ? positiveInt(options.get('max-chars'), 'max-chars') : DEFAULT_MAX_CHARS;
  const rawMaxWait = options.get('max-wait');
  if (rawMaxWait !== undefined && !/^\d+$/.test(rawMaxWait)) usage('--max-wait must be a non-negative integer (seconds, 0 = unlimited)');
  const maxWaitSeconds = rawMaxWait === undefined ? DEFAULT_MAX_WAIT_SECONDS : Number(rawMaxWait);
  const quiet = flags.has('quiet');
  const full = flags.has('full');
  let lastBeat = 0;
  const { result, timedOut } = await pollJobTerminal({
    jobId,
    session: options.get('session'),
    quiet,
    maxWaitSeconds,
    interval,
    onPoll: quiet ? undefined : (state) => {
      const now = Date.now();
      if (now - lastBeat >= 5000) {
        process.stderr.write(`bridge: job ${jobId} ${state || 'unknown'}\n`);
        lastBeat = now;
      }
    },
  });
  if (!timedOut) {
    print(full ? result : compactJob(result, maxChars));
    // Exit-code contract (README/PLAYBOOK): 0 = remote success, 1 = failure.
    // A terminal fetch alone is not success: failed/timed_out/cancelled jobs and
    // non-zero remote exit codes must exit 1 so callers can branch on them.
    const exitStatus = result?.exit_status;
    const success = result?.status === "completed" && (exitStatus === 0 || exitStatus == null);
    return success ? 0 : 1;
  }
  const summary = full ? { ...(result ?? {}), wait_timeout: true } : { ...compactJob(result, maxChars), wait_timeout: true };
  print(summary);
  return 1;
}

function localSha256(localPath) {
  // Async streaming hash: a sync 2 GiB read would stall other batch workers
  // long enough to trip their 60s transfer stall guards.
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(localPath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function remoteSha256Command(remotePath) {
  const quoted = `'${String(remotePath).replace(/'/g, `'\\''`)}'`;
  return `sha256sum -- ${quoted}`;
}

async function remoteSha256(remotePath, session, quiet) {
  const created = await request(withSession('/api/v1/agent/commands', session), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: remoteSha256Command(remotePath), timeout_seconds: 3600 }),
  });
  const { result, timedOut } = await pollJobTerminal({ jobId: created?.job_id, session, quiet, maxWaitSeconds: 3600, interval: 2000 });
  if (timedOut || !result) throw new Error('remote sha256sum did not finish in time');
  if (Number(result?.exit_status) !== 0) throw new Error(`remote sha256sum failed (exit ${result?.exit_status}): ${oneLine(result?.stderr, 200)}`);
  const match = /(?:^|\s)([a-f0-9]{64})\b/.exec(String(result?.stdout || ''));
  if (!match) throw new Error(`could not parse remote sha256sum output: ${oneLine(result?.stdout, 120)}`);
  return match[1];
}

async function verifyPair({ localPath, remotePath, session, quiet }) {
  if (!quiet) process.stderr.write(`verifying sha256: ${localPath}\n`);
  const [local, remote] = await Promise.all([localSha256(localPath), remoteSha256(remotePath, session, quiet)]);
  if (local !== remote) throw new Error(`sha256 mismatch: local ${local.slice(0, 12)}..., remote ${remote.slice(0, 12)}...`);
  return local;
}

function uploadIdFor(remotePath, size, mtimeMs) {
  // No session id in the hash: a reconnect mints a new session and resume must
  // survive it. mtimeMs invalidates the part when a same-size file is rewritten.
  return crypto.createHash('sha256').update(`${remotePath}\n${size}\n${mtimeMs}`).digest('hex').slice(0, 16);
}

async function probeUploadOffset({ remotePath, uploadId, session, total }) {
  try {
    const probe = await request(withSession(`/api/v1/agent/files/upload-status?path=${encodeURIComponent(remotePath)}&upload_id=${uploadId}`, session));
    return Math.min(Number(probe?.offset || 0), total);
  } catch { return 0; }
}

function uploadAttempt({ requestPath, localPath, offset, total, mtimeMs, signal, onProgress }) {
  return new Promise((resolve, reject) => {
    let guard = null;
    let onAbort = null;
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (guard) clearInterval(guard);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const fail = (error) => { cleanup(); reject(error); };
    const finish = (value) => { cleanup(); resolve(value); };
    const req = transport.request({
      ...bridgeHost,
      method: 'PUT',
      path: requestPath,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(total - offset),
        'x-rcb-mtime': String(mtimeMs),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('aborted', () => fail(new Error('upload response aborted')));
      res.on('error', fail);
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const status = Number(res.statusCode);
        if (status >= 200 && status < 300) {
          try { finish(JSON.parse(body)); }
          catch { fail(new Error(`invalid upload response: ${oneLine(body, 120)}`)); }
        } else {
          const error = new Error(`bridge HTTP ${status}: ${oneLine(body, 300)}`);
          error.status = status;
          fail(error);
        }
      });
    });
    req.on('error', fail);
    let lastProgress = Date.now();
    guard = setInterval(() => {
      if (Date.now() - lastProgress > TRANSFER_STALL_MS) req.destroy(new Error('client stall: no bytes for 60s'));
    }, 15000);
    guard.unref?.();
    onAbort = () => req.destroy(makeAbortError());
    if (signal) {
      if (signal.aborted) { fail(makeAbortError()); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (total - offset <= 0) { req.end(); return; }
    const stream = fs.createReadStream(localPath, { start: offset, end: total - 1 });
    stream.on('data', (chunk) => { lastProgress = Date.now(); onProgress?.(chunk.length); });
    stream.on('error', (error) => { req.destroy(); fail(error); });
    stream.pipe(req);
  });
}

async function doUpload({ localPath, remotePath, session, opts, progress }) {
  const stat = fs.statSync(localPath);
  const total = stat.size;
  const mtimeMs = Math.round(stat.mtimeMs);
  const uploadId = uploadIdFor(remotePath, total, mtimeMs);
  // The offset must ride on EVERY attempt: without it the server treats the
  // PUT as a fresh upload, unlinks the part, and the size check fails.
  const uploadPathFor = (attemptOffset) => {
    const params = new URLSearchParams({ path: remotePath, total: String(total) });
    if (opts.resume) {
      params.set('upload_id', uploadId);
      params.set('offset', String(attemptOffset));
    }
    return withSession(`/api/v1/agent/files/upload?${params.toString()}`, session);
  };
  let offset = 0;
  let resumedFrom = 0;
  if (opts.resume) {
    offset = await probeUploadOffset({ remotePath, uploadId, session, total });
    resumedFrom = offset;
  }
  progress?.setBase(offset);
  if (total > 0) progress?.setTotal(total);
  let attempt = 0;
  for (;;) {
    attempt += 1;
    let result;
    try {
      result = await uploadAttempt({
        requestPath: uploadPathFor(offset),
        localPath,
        offset,
        total,
        mtimeMs,
        signal: opts.signal,
        onProgress: (n) => progress?.add(n),
      });
    } catch (error) {
      const kind = classifyTransferError(error);
      if (kind !== 'retry' || attempt > opts.retries) throw error;
      if (!opts.quiet) {
        progress?.clear();
        process.stderr.write(`${remotePath}: retry ${attempt}/${opts.retries}: ${error.message}\n`);
      }
      await sleep(2000 * 2 ** Math.min(attempt - 1, 2));
      offset = opts.resume ? await probeUploadOffset({ remotePath, uploadId, session, total }) : 0;
      progress?.setBase(offset);
      continue;
    }
    // Server echoes the authoritative path; a 409-class mismatch is retried
    // above via re-probe, so reaching here means the part was accepted.
    return { path: result?.path || remotePath, bytes_total: total, resumed_from: resumedFrom > 0 ? resumedFrom : null };
  }
}

function downloadAttempt({ requestPath, partPath, metaPath, remotePath, offset, signal, onProgress }) {
  return new Promise((resolve, reject) => {
    let guard = null;
    let onAbort = null;
    let settled = false;
    let out = null;
    let lastProgress = Date.now();
    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (guard) clearInterval(guard);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const fail = (error) => {
      cleanup();
      try { out?.destroy(); } catch {}
      reject(error);
    };
    const finish = (value) => { cleanup(); resolve(value); };
    const req = transport.request({
      ...bridgeHost,
      method: 'GET',
      path: requestPath,
      headers: offset > 0 ? { range: `bytes=${offset}-` } : {},
    }, (res) => {
      const status = Number(res.statusCode);
      const remoteSize = Number(res.headers['x-rcb-size'] ?? res.headers['content-length'] ?? 0);
      const remoteMtimeMs = Number(res.headers['x-rcb-mtime'] || 0);
      if (status < 200 || status >= 300) {
        // Drain the error body, then fail with the status attached — never
        // pipe an error document into the part file and call it a download.
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('aborted', () => fail(new Error('download response aborted')));
        res.on('error', fail);
        res.on('end', () => {
          const error = new Error(`bridge HTTP ${status}: ${oneLine(Buffer.concat(chunks).toString('utf8'), 300)}`);
          error.status = status;
          fail(error);
        });
        return;
      }
      if (offset > 0) {
        if (status !== 206 || (remoteSize > 0 && remoteSize < offset)) {
          // Server ignored the range or the sidecar is stale for this file.
          res.resume();
          finish({ restart: true });
          return;
        }
        let meta = null;
        try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {}
        if (!meta || Number(meta.size) !== remoteSize
          || (remoteMtimeMs > 0 && Number(meta.mtime_ms) > 0 && Number(meta.mtime_ms) !== remoteMtimeMs)
          || String(meta.remote || '') !== String(remotePath)) {
          res.resume();
          finish({ restart: true });
          return;
        }
      }
      try {
        out = fs.createWriteStream(partPath, { flags: offset > 0 ? 'a' : 'w' });
      } catch (error) { fail(error); return; }
      if (offset === 0) {
        try { fs.writeFileSync(metaPath, JSON.stringify({ remote: remotePath, size: remoteSize, mtime_ms: remoteMtimeMs })); } catch {}
      }
      let received = 0;
      res.on('data', (chunk) => { lastProgress = Date.now(); received += chunk.length; onProgress?.(chunk.length); });
      res.on('aborted', () => fail(new Error('download response aborted')));
      res.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => finish({ restart: false, received, remoteSize, remoteMtimeMs }));
      res.pipe(out);
    });
    req.on('error', fail);
    guard = setInterval(() => {
      if (Date.now() - lastProgress > TRANSFER_STALL_MS) req.destroy(new Error('client stall: no bytes for 60s'));
    }, 15000);
    guard.unref?.();
    onAbort = () => req.destroy(makeAbortError());
    if (signal) {
      if (signal.aborted) { fail(makeAbortError()); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.end();
  });
}

async function doDownload({ remotePath, localPath, session, opts, progress }) {
  const partPath = `${localPath}.rcbpart`;
  const metaPath = `${partPath}.meta`;
  interruptState.activeDownloadParts.add(partPath);
  fs.mkdirSync(path.dirname(path.resolve(localPath)), { recursive: true });
  const requestPath = withSession(`/api/v1/agent/files/download?path=${encodeURIComponent(remotePath)}`, session);
  let offset = 0;
  let restarted = false;
  if (opts.resume && fs.existsSync(partPath)) offset = Math.max(0, fs.statSync(partPath).size);
  progress?.setBase(offset);
  let attempt = 0;
  for (;;) {
    attempt += 1;
    let result;
    try {
      result = await downloadAttempt({ requestPath, partPath, metaPath, remotePath, offset, signal: opts.signal, onProgress: (n) => progress?.add(n) });
    } catch (error) {
      const kind = classifyTransferError(error);
      if (kind !== 'retry' || attempt > opts.retries) throw error;
      if (!opts.quiet) {
        progress?.clear();
        process.stderr.write(`${remotePath}: retry ${attempt}/${opts.retries}: ${error.message}\n`);
      }
      await sleep(2000 * 2 ** Math.min(attempt - 1, 2));
      offset = opts.resume && fs.existsSync(partPath) ? Math.max(0, fs.statSync(partPath).size) : 0;
      progress?.setBase(offset);
      continue;
    }
    if (result.restart) {
      if (restarted) throw new Error('download restarted more than once; aborting to avoid a resume loop');
      restarted = true;
      offset = 0;
      try { fs.rmSync(metaPath, { force: true }); } catch {}
      progress?.setBase(0);
      continue;
    }
    const totalBytes = offset + result.received;
    if (result.remoteSize > 0 && totalBytes !== result.remoteSize) {
      if (attempt <= opts.retries) {
        const error = new Error(`download truncated: got ${totalBytes} of ${result.remoteSize} bytes`);
        error.code = 'ETIMEDOUT';
        if (!opts.quiet) {
          progress?.clear();
          process.stderr.write(`${remotePath}: retry ${attempt}/${opts.retries}: ${error.message}\n`);
        }
        await sleep(2000 * 2 ** Math.min(attempt - 1, 2));
        offset = opts.resume && fs.existsSync(partPath) ? Math.max(0, fs.statSync(partPath).size) : 0;
        progress?.setBase(offset);
        continue;
      }
      throw new Error(`download truncated after ${attempt} attempts: got ${totalBytes} of ${result.remoteSize} bytes`);
    }
    fs.renameSync(partPath, localPath);
    if (result.remoteMtimeMs > 0) {
      const date = new Date(result.remoteMtimeMs);
      try { fs.utimesSync(localPath, date, date); } catch {}
    }
    try { fs.rmSync(metaPath, { force: true }); } catch {}
    interruptState.activeDownloadParts.delete(partPath);
    return { bytes: totalBytes, resumed_from: offset > 0 ? offset : null };
  }
}

function globToRegex(glob) {
  const pattern = String(glob).trim();
  if (!pattern) usage('--exclude must not be empty');
  const body = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\/\*\*\//g, '\0S\0')
    .replace(/\*\*/g, '\0D\0')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\0S\0/g, '/(?:.*/)?')
    .replace(/\0D\0/g, '.*');
  return !pattern.includes('/') ? new RegExp(`(^|/)${body}$`) : new RegExp(`^${body}$`);
}

function parseExclude(pattern) {
  const trimmed = String(pattern).trim();
  const dirGlob = trimmed.endsWith('/');
  const base = dirGlob ? trimmed.slice(0, -1) : trimmed;
  return { regex: globToRegex(base), dirPrefix: dirGlob ? `${base}/` : null };
}

function isExcluded(rel, excludes) {
  return excludes.some((rule) => rule.regex.test(rel) || (rule.dirPrefix && String(rel).startsWith(rule.dirPrefix)));
}

function localWalk(root, excludes) {
  const files = [];
  const visit = (dir, prefix, depth) => {
    if (depth > 64) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.name.includes('.rcb-part-') || entry.name.endsWith('.rcbpart') || entry.name.endsWith('.rcbpart.meta')) continue;
      if (isExcluded(rel, excludes)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full, rel, depth + 1);
      else if (entry.isFile()) {
        const stat = fs.statSync(full);
        files.push({ path: rel, size: stat.size, mtime_ms: Math.round(stat.mtimeMs) });
      }
    }
  };
  visit(root, '', 0);
  return files;
}

function localWalkSafe(root, excludes) {
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];
  } catch { return []; }
  return localWalk(root, excludes);
}

async function remoteWalk(remoteDir, session, quiet) {
  const result = await request(withSession(`/api/v1/agent/files/walk?path=${encodeURIComponent(remoteDir)}`, session));
  if (result?.truncated && !quiet) process.stderr.write(`warning: remote walk truncated at 20000 files under ${result?.root}\n`);
  if (Number(result?.skipped_names) > 0 && !quiet) process.stderr.write(`warning: skipped ${result.skipped_names} remote entries with path-unsafe names (contain backslash, slash, colon, or NUL) under ${result?.root}\n`);
  return { files: Array.isArray(result?.files) ? result.files : [], exists: result?.exists !== false };
}

function joinRemote(dir, rel) {
  const clean = String(dir || '.').replace(/\/+$/, '');
  if (!clean || clean === '.') return rel;
  return `${clean}/${rel}`;
}

function joinLocal(dir, rel, { untrusted = false } = {}) {
  // For downloads the remote tree is untrusted input: a POSIX-legal name can carry
  // `\`, `..`, or NTFS-ADS colons that would escape the target directory on Windows
  // (mkdirSync for the parent runs BEFORE the server sees the remote path). Uploads
  // walk the local filesystem, so only containment applies there.
  const root = path.resolve(dir);
  const segments = String(rel).split('/');
  if (untrusted) {
    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..' || /[\\:\0]/.test(segment) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(segment)) {
        throw new Error(`refusing unsafe remote path segment: ${JSON.stringify(segment)}`);
      }
    }
  }
  const joined = path.resolve(root, ...segments);
  const rootPrefix = (root.endsWith(path.sep) ? root : root + path.sep).toLowerCase();
  const joinedLower = joined.toLowerCase();
  if (joinedLower !== root.toLowerCase() && !joinedLower.startsWith(rootPrefix)) {
    throw new Error(`refusing local path outside the target directory: ${joined}`);
  }
  return joined;
}

function planAction({ policy, peer, file }) {
  if (policy === 'overwrite') return peer ? 'overwrite' : 'new';
  if (!peer) return 'new';
  if (policy === 'skip') return 'skip';
  if (Number(peer.size || 0) !== Number(file.size || 0)) return 'update';
  if (Number(file.mtime_ms || 0) > Number(peer.mtime_ms || 0) + 999) return 'update';
  return 'same';
}

async function transferBatch({ direction, localPath, remotePath, session, opts }) {
  if (direction === 'upload' && (!fs.existsSync(localPath) || !fs.statSync(localPath).isDirectory())) {
    usage(`--dir upload requires an existing local directory: ${localPath}`);
  }
  const sourceDir = direction === 'upload' ? localPath : remotePath;
  const targetDir = direction === 'upload' ? remotePath : localPath;
  const isPartFile = (rel) => String(rel).includes('.rcb-part-') || /\.rcbpart(\.meta)?$/.test(String(rel));
  let sourceFiles;
  let peerFiles;
  if (direction === 'upload') {
    sourceFiles = localWalk(localPath, opts.excludes);
    peerFiles = (await remoteWalk(remotePath, session, opts.quiet)).files;
  } else {
    const walk = await remoteWalk(remotePath, session, opts.quiet);
    if (!walk.exists) throw new Error(`remote directory not found: ${remotePath}`);
    sourceFiles = walk.files.filter((file) => !isPartFile(file.path) && !isExcluded(file.path, opts.excludes));
    peerFiles = localWalkSafe(localPath, opts.excludes);
  }
  const peerMap = new Map(peerFiles.map((file) => [file.path, file]));
  const tasks = [];
  let skipped = 0;
  for (const file of sourceFiles) {
    const action = planAction({ policy: opts.onConflict, peer: peerMap.get(file.path) || null, file });
    if (action === 'skip' || action === 'same') { skipped += 1; continue; }
    tasks.push({ file, action });
  }
  if (opts.dryRun) {
    for (const task of tasks) print({ action: task.action, path: task.file.path, size: task.file.size, mtime_ms: task.file.mtime_ms });
    print({ dry_run: true, direction, source: sourceDir, target: targetDir, transfers: tasks.length, skipped, total_bytes: tasks.reduce((sum, task) => sum + task.file.size, 0) });
    return { exitCode: 0 };
  }
  if (!tasks.length) {
    print({ direction, transferred: 0, skipped, failed: 0, failures: [] });
    return { exitCode: 0 };
  }
  const progress = createProgress({ label: `${direction} ${tasks.length} files`, total: tasks.reduce((sum, task) => sum + task.file.size, 0), quiet: opts.quiet });
  // Per-file transfers must not reset the batch totals every time they probe
  // their own offset/size; only add() and clear() forward to the batch bar.
  const fileProgress = { add: (n) => progress.add(n), setBase() {}, setTotal() {}, clear: () => progress.clear(), finish() {} };
  const failures = [];
  let transferred = 0;
  let cursor = 0;
  const worker = async () => {
    while (!interruptState.interrupted) {
      const index = cursor;
      cursor += 1;
      if (index >= tasks.length) return;
      const task = tasks[index];
      try {
        const localTarget = joinLocal(localPath, task.file.path, { untrusted: direction === 'download' });
        const remoteTarget = joinRemote(remotePath, task.file.path);
        if (direction === 'upload') {
          await doUpload({ localPath: localTarget, remotePath: remoteTarget, session, opts, progress: fileProgress });
        } else {
          await doDownload({ remotePath: remoteTarget, localPath: localTarget, session, opts, progress: fileProgress });
        }
        if (opts.verify) await verifyPair({ localPath: localTarget, remotePath: remoteTarget, session, quiet: opts.quiet });
        transferred += 1;
        if (!opts.quiet) {
          progress.clear();
          process.stderr.write(`done ${task.file.path} (${transferred}/${tasks.length})\n`);
        }
      } catch (error) {
        if (error.code === 'RCB_ABORT') return;
        failures.push({ path: task.file.path, error: error.message });
        if (!opts.quiet) {
          progress.clear();
          process.stderr.write(`FAILED ${task.file.path}: ${error.message}\n`);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.parallel, tasks.length) }, worker));
  progress.finish();
  if (interruptState.interrupted) discardSmallDownloadParts();
  print({
    direction,
    transferred,
    skipped,
    failed: failures.length,
    failures,
    ...(interruptState.interrupted ? { interrupted: true } : {}),
  });
  if (interruptState.interrupted) return { exitCode: 130 };
  if (failures.length) return { exitCode: 1 };
  return { exitCode: 0 };
}

async function transferSingle({ direction, localPath, remotePath, session, opts }) {
  if (direction === 'upload' && (!fs.existsSync(localPath) || !fs.statSync(localPath).isFile())) {
    usage(`--local must be an existing file: ${localPath}`);
  }
  const label = direction === 'upload'
    ? `upload ${path.basename(localPath)}`
    : `download ${path.posix.basename(String(remotePath).replace(/\\/g, '/'))}`;
  const progress = createProgress({
    label,
    total: direction === 'upload' && fs.existsSync(localPath) ? fs.statSync(localPath).size : 0,
    quiet: opts.quiet,
  });
  try {
    let outcome;
    if (direction === 'upload') {
      const result = await doUpload({ localPath, remotePath, session, opts, progress });
      outcome = { uploaded: true, remote: result.path, local: localPath, bytes: result.bytes_total, resumed_from: result.resumed_from };
      if (opts.verify) outcome.sha256 = await verifyPair({ localPath, remotePath: result.path, session, quiet: opts.quiet });
    } else {
      const result = await doDownload({ remotePath, localPath, session, opts, progress });
      outcome = { downloaded: true, remote: remotePath, local: localPath, bytes: result.bytes, resumed_from: result.resumed_from };
      if (opts.verify) outcome.sha256 = await verifyPair({ localPath, remotePath, session, quiet: opts.quiet });
    }
    return { exitCode: 0, outcome };
  } finally {
    progress.finish();
  }
}

async function main() {
  const [operation, ...rest] = process.argv.slice(2);
  if (!operation) usage();
  let proxyAction = null;
  if (operation === 'proxy') {
    proxyAction = rest[0] && !rest[0].startsWith('--') ? rest.shift() : 'status';
    if (!['status', 'open', 'close'].includes(proxyAction)) usage(`proxy action must be status, open, or close`);
  }
  const { map: options, flags } = argsToMap(rest);
  const session = options.get('session');

  if (operation === 'status') {
    const [sessionInfo, status] = await Promise.all([
      request(withSession('/api/v1/agent/session', session)),
      request(withSession('/api/v1/agent/status', session)),
    ]);
    print({ session: sessionInfo, status });
    return;
  }

  if (operation === 'sessions') {
    print(await request('/api/v1/agent/sessions'));
    return;
  }

  if (operation === 'proxy') {
    const method = proxyAction === 'open' ? 'POST' : proxyAction === 'close' ? 'DELETE' : 'GET';
    print(await request(withSession('/api/v1/agent/proxy', session), { method }));
    return;
  }

  if (operation === 'run' || operation === 'submit') {
    const command = options.get('command');
    if (!command) usage('--command is required');
    const payload = { command };
    if (flags.has('proxy')) payload.proxy = true;
    if (options.has('timeout-seconds')) payload.timeout_seconds = positiveInt(options.get('timeout-seconds'), 'timeout-seconds');
    const created = await request(withSession('/api/v1/agent/commands', session), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (operation === 'submit') {
      if (flags.has('full')) print(created);
      else print({ job_id: created?.job_id ?? null, terminal_id: created?.terminal_id ?? null, status: created?.status ?? null });
      return;
    }
    process.exitCode = await waitJob({ jobId: created?.job_id, options, flags });
    if (flags.has('proxy')) {
      let stillOpen = true;
      try { stillOpen = Boolean((await request(withSession('/api/v1/agent/proxy', session)))?.enabled); } catch {}
      if (stillOpen) process.stderr.write(`bridge: socks proxy still open on the remote loopback; run "proxy close${session ? ` --session ${session}` : ''}" when done.\n`);
    }
    return;
  }

  if (operation === 'wait') {
    const jobId = options.get('job-id');
    if (!jobId) usage('--job-id is required');
    process.exitCode = await waitJob({ jobId, options, flags });
    return;
  }

  if (operation === 'cancel') {
    const jobId = options.get('job-id');
    if (!jobId) usage('--job-id is required');
    print(await request(withSession(`/api/v1/agent/jobs/${encodeURIComponent(jobId)}`, session), { method: 'DELETE' }));
    return;
  }

  if (operation === 'ls') {
    const remotePath = options.get('path') || '.';
    print(await request(withSession(`/api/v1/agent/files?path=${encodeURIComponent(remotePath)}`, session)));
    return;
  }

  if (operation === 'tail') {
    const remotePath = options.get('path');
    if (!remotePath) usage('--path is required');
    const lines = options.has('lines') ? nonNegativeInt(options.get('lines'), 'lines') : 200;
    print(await request(withSession('/api/v1/agent/logs', session), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: remotePath, lines }),
    }));
    return;
  }

  if (operation === 'preview') {
    const remotePath = options.get('path');
    if (!remotePath) usage('--path is required');
    print(await request(withSession(`/api/v1/agent/files/preview?path=${encodeURIComponent(remotePath)}`, session)));
    return;
  }

  if (operation === 'upload' || operation === 'download') {
    const opts = {
      resume: !flags.has('no-resume'),
      retries: options.has('retries') ? nonNegativeInt(options.get('retries'), 'retries') : 3,
      verify: flags.has('verify'),
      quiet: flags.has('quiet'),
      dryRun: flags.has('dry-run'),
      parallel: options.has('parallel') ? positiveInt(options.get('parallel'), 'parallel') : 3,
      onConflict: options.get('on-conflict') || 'update',
      excludes: [].concat(options.get('exclude') ?? []).map(parseExclude),
      signal: null,
    };
    if (!['update', 'overwrite', 'skip'].includes(opts.onConflict)) usage('--on-conflict must be update, overwrite, or skip');
    if (opts.parallel > 6) usage('--parallel must be between 1 and 6');
    if (opts.retries > 10) usage('--retries must be between 0 and 10');
    const localPath = options.get('local');
    const remotePath = options.get('remote');
    if (!localPath || !remotePath) usage('--local and --remote are required');
    const controller = new AbortController();
    opts.signal = controller.signal;
    interruptState.controllers.add(controller);
    try {
      const outcome = flags.has('dir')
        ? await transferBatch({ direction: operation, localPath, remotePath, session, opts })
        : await transferSingle({ direction: operation, localPath, remotePath, session, opts });
      if (outcome.outcome) print(outcome.outcome);
      process.exitCode = outcome.exitCode;
    } finally {
      interruptState.controllers.delete(controller);
    }
    return;
  }

  usage(`unknown operation: ${operation}`);
}

function discardSmallDownloadParts() {
  for (const partPath of [...interruptState.activeDownloadParts]) {
    try {
      if (!fs.existsSync(partPath)) { interruptState.activeDownloadParts.delete(partPath); continue; }
      const size = fs.statSync(partPath).size;
      if (size < RESUME_KEEP_THRESHOLD) {
        fs.rmSync(partPath, { force: true });
        try { fs.rmSync(`${partPath}.meta`, { force: true }); } catch {}
        interruptState.activeDownloadParts.delete(partPath);
        process.stderr.write(`discarded partial download (< ${fmtBytes(RESUME_KEEP_THRESHOLD)}): ${partPath}\n`);
      } else {
        process.stderr.write(`kept partial download (${fmtBytes(size)}): ${partPath}\nrerun the same command to resume.\n`);
      }
    } catch {}
  }
}

main().catch((error) => {
  if (interruptState.interrupted || error?.code === 'RCB_ABORT') {
    discardSmallDownloadParts();
    if (interruptState.activeDownloadParts.size) process.stderr.write('rerun the same command to resume (upload parts are kept on the remote automatically).\n');
    process.stderr.write('bridge-client: interrupted (exit 130)\n');
    process.exit(130);
  }
  console.error(error.message);
  process.exit(1);
});
