#!/usr/bin/env node
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { Client } from "ssh2";
import { Server as TusServer } from "@tus/server";
import { authorized, loadOrCreateKey } from "./lib/auth.mjs";
import { agentScopeForRequest, enabledAgentScopes, parseCommandRequest, tailTextLines } from "./lib/agent-api.mjs";
import { createControlPlane } from "./lib/control-plane.mjs";
import { mediaTypeForPath } from "./lib/file-media.mjs";
import { decodeTextPreview, isKnownBinaryPath, MAX_IMAGE_PREVIEW_BYTES, MAX_TEXT_PREVIEW_BYTES } from "./lib/file-preview.mjs";
import { cpuUsageFromSamples } from "./lib/resource-status.mjs";
import { AGENT_GRANT_RENEW_INTERVAL_MS, AGENT_GRANT_TTL_SECONDS, createTerminal, ensureTerminal, scheduleAgentGrantRenewal, sessionConnectionPolicy, sshKeepaliveOptions, stopAgentGrantRenewal } from "./lib/session-policy.mjs";
import { clearRecoveryCookie, issueSessionRecovery, recoverSessions, recoveryCookie, removeSessionRecovery, recoveryTokenFromCookie } from "./lib/session-recovery.mjs";
import { SftpTusStore } from "./lib/sftp-tus-store.mjs";
import { authorizeTusRequest } from "./lib/tus-request.mjs";
import { handleSocksConnection } from "./lib/socks-proxy.mjs";
import { sftpReadPipelined, sftpWritePipelined } from "./lib/sftp-pipelined.mjs";
import { createCredentialVault } from "./lib/credential-vault.mjs";
import { createCockpitPairing } from "./lib/cockpit-pairing.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const options = {};
for (let i = 2; i < process.argv.length; i += 1) {
  const item = process.argv[i];
  if (item.startsWith("--")) options[item.slice(2)] = !process.argv[i + 1] || process.argv[i + 1].startsWith("--") ? true : process.argv[++i];
}
const port = Number(options.port || 8877);
const dataDir = path.resolve(String(options["data-dir"] || path.join(root, "..", "data")));
const knownHostsPath = path.join(dataDir, "known_hosts");
const keyPath = path.join(dataDir, "sessiond.key");
const persistentTasksEnabled = ["1", "true", "yes"].includes(String(options["persistent-tasks"] || process.env.RCB_PERSISTENT_TASKS || "").toLowerCase());
// The cockpit UI no longer uploads; the agent CLI transfers files over
// /api/v1/agent/files/*. tus stays off unless explicitly re-enabled.
const tusEnabled = ["1", "true", "yes"].includes(String(options["enable-tus"] || process.env.RCB_ENABLE_TUS || "").toLowerCase());
// Local SSH private keys are a privileged credential: key-based connect is off
// unless explicitly enabled, or any loopback process could make the bridge use
// an unguarded ~/.ssh key against a known host.
const sshKeyAuthEnabled = ["1", "true", "yes"].includes(String(options["enable-ssh-key-auth"] || process.env.RCB_ENABLE_SSH_KEY_AUTH || "").toLowerCase());
const remoteTaskDeletionEnabled = persistentTasksEnabled && ["1", "true", "yes"].includes(String(options["remote-task-deletion"] || process.env.RCB_REMOTE_TASK_DELETION || "").toLowerCase());
const agentGrantScopes = enabledAgentScopes({ persistentTasksEnabled, remoteTaskDeletionEnabled });
let RemoteTaskService;
let createSftpTaskRemote;
let TaskIndex;
let taskOwnerKey;
if (persistentTasksEnabled) {
  ({ RemoteTaskService } = await import("./lib/remote-task-service.mjs"));
  ({ createSftpTaskRemote } = await import("./lib/sftp-task-remote.mjs"));
  ({ TaskIndex, taskOwnerKey } = await import("./lib/task-index.mjs"));
}
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("--port must be between 1024 and 65535");

const serviceKey = await loadOrCreateKey(keyPath);
// Cockpit bootstrap token: Origin/Sec-Fetch-Site are browser-enforced headers any
// local process can forge, so the saved-password and session-creation routes need an
// unforgeable shared secret. The token persists in node-data/ (inside the user
// profile, unreadable to other Windows users) and is stable across restarts, so the
// browser only bootstraps once; it travels as ?token= on first open and then as a
// header from localStorage.
const cockpitTokenPath = path.join(dataDir, "cockpit.token");
let cockpitToken = null;
try {
  cockpitToken = (await fs.readFile(cockpitTokenPath, "utf8")).trim();
} catch (error) {
  // A transient read error (AV lock, EACCES) must NOT silently regenerate the token:
  // that would invalidate the browser's saved copy. Only a missing file bootstraps.
  if (error?.code !== "ENOENT") throw error;
}
if (!cockpitToken || !/^[A-Za-z0-9_-]{32,128}$/.test(cockpitToken)) {
  cockpitToken = crypto.randomBytes(32).toString("base64url");
  await fs.mkdir(dataDir, { recursive: true });
  const tokenTmp = `${cockpitTokenPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tokenTmp, cockpitToken, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tokenTmp, cockpitTokenPath).catch(async (renameError) => { try { await fs.unlink(tokenTmp); } catch {} throw renameError; });
}
let cockpitTokenMtimeMs = 0;
try { cockpitTokenMtimeMs = (await fs.stat(cockpitTokenPath)).mtimeMs; } catch {}
// `manage-services-node.mjs Token rotate` rewrites the file in place; refresh BEFORE
// comparing (not on miss — a still-valid old token would otherwise never reach the
// mtime check and rotation would never revoke it). Stat is throttled to ~4/s so
// hammered requests cannot turn this into an IO amplifier; a wrong-token request
// leaks nothing through it.
let lastTokenStatAt = 0;
let tokenRefreshInFlight = null;
function refreshCockpitToken() {
  // Concurrent callers during an in-flight stat/read must share that refresh, not
  // fall through the 250ms throttle onto the pre-rotation token (lastTokenStatAt is
  // set before the awaits, so the throttle window already covers the read).
  if (tokenRefreshInFlight) return tokenRefreshInFlight;
  const now = Date.now();
  if (now - lastTokenStatAt < 250) return Promise.resolve();
  lastTokenStatAt = now;
  tokenRefreshInFlight = (async () => {
    try {
      const stat = await fs.stat(cockpitTokenPath);
      if (stat.mtimeMs !== cockpitTokenMtimeMs) {
        const value = (await fs.readFile(cockpitTokenPath, "utf8")).trim();
        if (/^[A-Za-z0-9_-]{32,128}$/.test(value)) {
          cockpitToken = value;
          cockpitTokenMtimeMs = stat.mtimeMs;
        }
      }
    } catch {}
  })().finally(() => { tokenRefreshInFlight = null; });
  return tokenRefreshInFlight;
}
async function cockpitTokenValid(request, urlObject) {
  await refreshCockpitToken();
  const expectedBuffer = Buffer.from(String(cockpitToken));
  const given = Buffer.from(String(request.headers["x-rcb-cockpit-token"] || urlObject.searchParams.get("token") || ""));
  return given.length === expectedBuffer.length && crypto.timingSafeEqual(given, expectedBuffer);
}
const control = await createControlPlane({ dataDir });
let localTaskIndex = null;
let localTaskIndexError = null;
if (persistentTasksEnabled) {
  try { localTaskIndex = await TaskIndex.open({ file: path.join(dataDir, "task-history.sqlite") }); }
  catch (error) { localTaskIndexError = error.message; }
}
const sessions = new Map();
const pendingHostKeys = new Map();
const credentialVault = createCredentialVault(dataDir);
const cockpitPairing = createCockpitPairing();
// One in-flight connect per saved-credential target: double-clicked reconnect
// chips must not spawn duplicate SSH sessions.
const connectingKeys = new Set();
let nextJob = 1;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
// Bounded retention for finished jobs: without eviction every completed job keeps its stdout/stderr
// (and per-chunk copies inside job.events) in session.jobs + terminal.jobs forever, which exhausted
// the V8 heap during bulk large-output transfers (an OOM crash shaped this cap).
const MAX_COMPLETED_JOBS = 64;
const MAX_COMPLETED_OUTPUT_BUDGET = 32 * 1024 * 1024;
const MIN_COMPLETED_JOBS_KEPT = 8;

// Crash last words: log before dying without swallowing (uncaughtExceptionMonitor lets the
// crash proceed); unhandledRejection keeps Node's crash default but leaves a trace.
// writeSync(2) so the line flushes to the manage pipe before process.exit.
process.on("uncaughtExceptionMonitor", (error) => { try { fsSync.writeSync(2, `${JSON.stringify({ ts: new Date().toISOString(), event: "uncaught_exception", message: error?.message || String(error), stack: error?.stack || null })}\n`); } catch {} });
process.on("unhandledRejection", (reason) => { try { fsSync.writeSync(2, `${JSON.stringify({ ts: new Date().toISOString(), event: "unhandled_rejection", message: reason?.message || String(reason), stack: reason?.stack || null })}\n`); } catch {} process.exit(1); });
// Piped stdio from the manage anchor: if the anchor dies the pipes emit async EPIPE
// "error" events that try/catch around write cannot see; swallow or the bridge crashes
// and drops every live SSH session.
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

function json(response, status, value, headers = {}) {
  if (response.headersSent || response.writableEnded || response.destroyed) return;
  const body = JSON.stringify(value);
  try {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store", ...headers });
    response.end(body);
  } catch (error) {
    if (!['EPIPE', 'ECONNRESET', 'ECONNABORTED'].includes(error?.code)) throw error;
  }
}

async function readBody(request, maxBytes = 131072) {
  let raw = "";
  for await (const chunk of request) {
    raw += chunk;
    if (Buffer.byteLength(raw) > maxBytes) throw new Error("request body is too large");
  }
  const value = JSON.parse(raw || "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("request body must be an object");
  return value;
}

function id(prefix) { return `${prefix}-${crypto.randomBytes(18).toString("base64url")}`; }
function fingerprintBuffer(value) { return `SHA256:${Buffer.from(value).toString("base64").replace(/=+$/, "")}`; }
function bindingKey(host, port, username) { return `${host}|${port}|${username}`; }

async function knownFingerprints(host, port) {
  let text;
  try { text = await fs.readFile(knownHostsPath, "utf8"); } catch (error) { if (error.code === "ENOENT") return new Set(); throw error; }
  const names = new Set([host, port === 22 ? host : `[${host}]:${port}`]);
  const result = new Set();
  for (const line of text.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 3 || fields[0].startsWith("#")) continue;
    if (fields[0].split(",").some((name) => names.has(name))) {
      try { result.add(fingerprintBuffer(crypto.createHash("sha256").update(Buffer.from(fields[2], "base64")).digest())); } catch {}
    }
  }
  return result;
}

async function trustPending(token) {
  const pending = pendingHostKeys.get(token);
  if (!pending || pending.expires < Date.now()) throw new Error("host key confirmation expired");
  pendingHostKeys.delete(token);
  await fs.mkdir(path.dirname(knownHostsPath), { recursive: true });
  const knownHostName = pending.port === 22 ? pending.host : `[${pending.host}]:${pending.port}`;
  await fs.appendFile(knownHostsPath, `${knownHostName} ${pending.keyType} ${pending.keyBase64}\n`, { encoding: "utf8", mode: 0o600 });
  return { trusted: true, host: pending.host, port: pending.port, fingerprint: pending.fingerprint, key_type: pending.keyType };
}

async function connectSsh(data) {
  const known = await knownFingerprints(data.host, Number(data.port || 22));
  let trustError;
  let acceptedFingerprint;
  const client = new Client();
  const connection = await new Promise((resolve, reject) => {
    client.once("ready", () => resolve(client));
    client.once("error", reject);
    const config = {
      host: data.host, port: Number(data.port || 22), username: data.username,
      readyTimeout: 90000,
      ...sshKeepaliveOptions(),
      hostVerifier: (rawKey) => {
        const fp = fingerprintBuffer(crypto.createHash("sha256").update(rawKey).digest());
        if (known.has(fp)) { acceptedFingerprint = fp; return true; }
        let keyType = "ssh-unknown";
        try { const length = rawKey.readUInt32BE(0); if (length > 0 && length < 64) keyType = rawKey.subarray(4, 4 + length).toString("utf8") || keyType; } catch {}
        trustError = { host: data.host, port: Number(data.port || 22), keyType, keyBase64: Buffer.from(rawKey).toString("base64"), fingerprint: fp };
        return false;
      },
    };
    if (data.auth_method === "key") {
      if (!sshKeyAuthEnabled) throw new Error("SSH key authentication is disabled; start the service with --enable-ssh-key-auth (or set RCB_ENABLE_SSH_KEY_AUTH=1) to allow it");
      config.privateKey = requireKey();
    }
    else config.password = data.password;
    client.connect(config);
  }).catch((error) => {
    // Auth failures reject before "ready", so without this line they leave no trace
    // in any log (the persistent error listener only attaches after ready).
    try { process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), event: "ssh_connect_failed", host: data.host, username: data.username, auth_method: data.auth_method || "password", message: error?.message || String(error) })}\n`); } catch {}
    if (trustError) {
      const now = Date.now();
      for (const [token, entry] of pendingHostKeys) if (entry.expires < now) pendingHostKeys.delete(token);
      const token = id("trust");
      pendingHostKeys.set(token, { ...trustError, expires: now + 120000 });
      const result = new Error("SSH host key is not trusted yet");
      result.trustRequired = { token, ...trustError };
      throw result;
    }
    if (/authentication methods failed/i.test(error?.message || "")) { error.code = "auth_failed"; error.status_code = 401; }
    throw error;
  });
  // Without a persistent listener a second runtime "error" emission (e.g. keepalive
  // failure followed by ECONNRESET) crashes the whole single-process service.
  connection.on("error", (error) => { try { process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), event: "ssh_client_error", host: data.host, message: error?.message || String(error) })}\n`); } catch {} });
  return { client: connection, fingerprint: acceptedFingerprint };
}

function requireKey() {
  const file = process.env.RCB_SSH_KEY || path.join(process.env.USERPROFILE || process.env.HOME || "", ".ssh", "id_ed25519");
  return requireKeyCache(file);
}
const keyCache = new Map();
function requireKeyCache(file) {
  if (!keyCache.has(file)) keyCache.set(file, fsSync.readFileSync(file));
  return keyCache.get(file);
}

function sessionBinding(session) { return { host: session.host, port: session.port, username: session.username, fingerprint: session.fingerprint }; }
function startAgentGrantRenewal(session) {
  if (!session.agentEnabled || !session.controlGrantId) return;
  // Adopted grants may be close to expiry: schedule the first renewal relative to the
  // remaining TTL instead of waiting a full interval.
  const remainingMs = Number(session.controlGrantExpiresAt) > 0 ? Number(session.controlGrantExpiresAt) * 1000 - Date.now() : 0;
  const firstDelayMs = remainingMs > 0 ? Math.max(1000, Math.min(AGENT_GRANT_RENEW_INTERVAL_MS, Math.floor(remainingMs / 2))) : 1000;
  scheduleAgentGrantRenewal(session, (grantId) => control.renew(grantId, sessionBinding(session), AGENT_GRANT_TTL_SECONDS), { firstDelayMs });
}
function applyAgentGrant(session, grant, restartRenewal = true) {
  session.agentEnabled = true;
  session.controlGrantId = grant.grant_id;
  session.controlGrantExpiresAt = grant.expires_at ?? grant.exp ?? null;
  if (restartRenewal || !session.agentRenewTimer) startAgentGrantRenewal(session);
  return grant;
}
async function revokeAgentGrant(session, { force = false } = {}) {
  stopAgentGrantRenewal(session);
  const binding = sessionBinding(session);
  session.agentEnabled = false;
  session.controlGrantId = null;
  session.controlGrantExpiresAt = null;
  if (force) {
    // A forced revoke disables the Agent for every session sharing this host binding —
    // detached siblings included (their renewal may already have failed and detached
    // them, but their proxies can still be listening). Detach and revoke the WHOLE
    // binding BEFORE closing proxies: the in-memory flip is synchronous, so in-flight
    // agent requests cannot adopt a grant (and reopen a proxy) during the awaited
    // unforwardIn calls. The SOCKS reverse proxy is an agent-only facility with an
    // unauthenticated remote listener.
    const peers = [...sessions.values()].filter((other) => other !== session && JSON.stringify(sessionBinding(other)) === JSON.stringify(binding));
    for (const other of peers) detachAgentGrant(other);
    try { await control.revokeBinding(binding); } catch {}
    await Promise.allSettled([session, ...peers].map((target) => closeProxy(target)));
    return;
  }
  const shared = [...sessions.values()].some((other) => other !== session && other.agentEnabled && JSON.stringify(sessionBinding(other)) === JSON.stringify(binding));
  if (!shared) { try { await control.revokeBinding(binding); } catch {} }
}
function detachAgentGrant(session) {
  stopAgentGrantRenewal(session);
  session.agentEnabled = false;
  session.controlGrantId = null;
  session.controlGrantExpiresAt = null;
}
async function closeProxy(session) {
  session.proxyEpoch = (session.proxyEpoch || 0) + 1;
  session.proxyClosingCount = (session.proxyClosingCount || 0) + 1;
  try {
    const opening = session.proxyOpening;
    if (opening) {
      let raceTimer;
      const settled = await Promise.race([
        opening.then(() => true, () => false),
        new Promise((resolve) => { raceTimer = setTimeout(resolve, 2000); raceTimer.unref?.(); }),
      ]);
      clearTimeout(raceTimer);
      if (!settled && session.proxyOpening === opening) session.proxyOpening = null;
    }
    const proxy = session.proxy;
    if (!proxy) return;
    session.proxy = null;
    session.client.removeListener("tcp connection", proxy.onConnection);
    for (const channel of proxy.channels || []) { try { channel.destroy(); } catch {} }
    proxy.channels.clear();
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); };
      const timer = setTimeout(finish, 2000);
      timer.unref?.();
      try { session.client.unforwardIn("127.0.0.1", proxy.port, finish); } catch { finish(); }
    });
  } finally { session.proxyClosingCount -= 1; }
}
async function ensureProxy(session) {
  // Agent-only facility: a job submitted before an Agent toggle-off must not reopen
  // the listener asynchronously after revokeAgentGrant finished tearing it down.
  if (session.agentEnabled === false) throw new Error("agent access is disabled for this session");
  if (session.proxyClosingCount) throw new Error("proxy close in progress");
  if (session.proxy) return session.proxy;
  if (session.proxyOpening) return session.proxyOpening;
  const epoch = session.proxyEpoch || 0;
  const opening = new Promise((resolve, reject) => {
    session.client.forwardIn("127.0.0.1", 0, (error, port) => {
      if (error) return reject(error);
      if ((session.proxyEpoch || 0) !== epoch) {
        try { session.client.unforwardIn("127.0.0.1", port, () => {}); } catch {}
        return reject(new Error("proxy closed while opening"));
      }
      const onConnection = (details, accept, rejectConnection) => {
        if (!session.proxy || details.destPort !== session.proxy.port) return rejectConnection();
        const channel = accept();
        if (channel) {
          const proxy = session.proxy;
          proxy.channels.add(channel);
          channel.once("close", () => proxy.channels.delete(channel));
          handleSocksConnection(channel, (options) => net.connect(options));
        }
      };
      session.client.on("tcp connection", onConnection);
      session.proxy = { host: "127.0.0.1", port, onConnection, channels: new Set() };
      resolve(session.proxy);
    });
  });
  session.proxyOpening = opening;
  try { return await opening; }
  finally { if (session.proxyOpening === opening) session.proxyOpening = null; }
}
function proxyEnvironment(proxy) {
  const value = `socks5h://${proxy.host}:${proxy.port}`;
  return `export ALL_PROXY=${value} all_proxy=${value} HTTP_PROXY=${value} HTTPS_PROXY=${value} http_proxy=${value} https_proxy=${value} PIP_PROXY=${value};`;
}
function proxyInfo(session) {
  return { enabled: Boolean(session.proxy), proxy: session.proxy ? { host: session.proxy.host, port: session.proxy.port, scheme: "socks5h" } : null };
}
async function closeSession(session, endClient = true) {
  if (session.taskReconcileTimer) clearTimeout(session.taskReconcileTimer);
  sessions.delete(session.id);
  removeSessionRecovery(session);
  closeSftpPool(session);
  for (const job of session.jobs.values()) {
    job.cancel = true;
    if (job.timeoutTimer) { clearTimeout(job.timeoutTimer); job.timeoutTimer = null; }
    if (job.cancelGraceTimer) { clearTimeout(job.cancelGraceTimer); job.cancelGraceTimer = null; }
    try { job.stream?.close(); } catch {}
    if (!job.finishedAt) finishJob(job, "cancelled", { error: "session closed" });
  }
  await closeProxy(session);
  if (endClient) { try { session.client.end(); } catch {} }
  try { detachAgentGrant(session); } catch {}
}
function sessionInfo(session) { return { session: session.id, host: session.host, port: session.port, username: session.username, fingerprint: session.fingerprint, agent_enabled: session.agentEnabled, ...sessionConnectionPolicy() }; }
function getSession(idValue) { const session = sessions.get(idValue); if (!session) throw new Error("unknown or disconnected session"); return session; }
async function agentSession(scope, targetId) {
  const wanted = targetId ? String(targetId).replace(/^session-/, "") : null;
  const candidates = wanted ? [...sessions.values()].filter((session) => session.id === `session-${wanted}` || (wanted.length >= 4 && session.id.startsWith(`session-${wanted}`))) : [...sessions.values()].reverse();
  for (const session of candidates) {
    let authorization;
    try { authorization = await control.authorize(sessionBinding(session)); }
    catch { continue; }
    let grant = authorization.grant;
    if (!authorization.authorized && session.agentEnabled && session.controlGrantId) {
      try { grant = await control.renew(session.controlGrantId, sessionBinding(session), AGENT_GRANT_TTL_SECONDS); authorization = { authorized: true, grant }; }
      catch { stopAgentGrantRenewal(session); session.agentEnabled = false; session.controlGrantId = null; session.controlGrantExpiresAt = null; try { await closeProxy(session); } catch {} continue; }
    }
    const allowed = Boolean(authorization.authorized && grant?.scopes?.includes(scope));
    if (allowed) { applyAgentGrant(session, grant, false); return session; }
  }
  const error = new Error(targetId ? `no Agent-authorized SSH session matches ${targetId} for ${scope}` : `no Agent-authorized SSH session includes ${scope}`);
  error.status_code = 403;
  throw error;
}

function execOnce(client, command, timeoutMs = 5000) {
  // Status polls run every few seconds for every session; without a cap a noisy or
  // compromised remote could balloon the heap inside the timeout window and crash
  // the single-process bridge for all sessions.
  const MAX_OUTPUT_BYTES = 1024 * 1024;
  return new Promise((resolve, reject) => client.exec(command, (error, stream) => {
    if (error) return reject(error);
    let settled = false;
    let output = "";
    let outputBytes = 0;
    let overflow = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      // A bare close() does not signal the remote process (no PTY → no SIGHUP), leaving
      // stragglers like nvidia-smi alive; signal TERM first, then tear the channel down.
      try { stream.signal("TERM"); } catch {}
      try { stream.close(); } catch {}
      try { stream.destroy(); } catch {}
      finish(reject, new Error(`remote status command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    stream.on("data", (chunk) => {
      if (overflow) return;
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        overflow = true;
        try { stream.signal("TERM"); } catch {}
        try { stream.close(); } catch {}
        try { stream.destroy(); } catch {}
        return finish(reject, new Error(`remote status command output exceeded ${MAX_OUTPUT_BYTES} bytes`));
      }
      output += chunk.toString();
    });
    stream.stderr.on("data", () => {});
    stream.on("error", (streamError) => finish(reject, streamError));
    stream.on("close", (code) => { if (!overflow) code === 0 ? finish(resolve, output.trim()) : finish(reject, new Error(`remote status command exited with ${code}`)); });
  }));
}

async function collectStatus(session) {
  let hostname = session.host;
  let uptime = null;
  let loadAverage = null;
  let cpu = null;
  let memory = null;
  let rootDisk = null;
  let gpus = [];
  let gpuProcesses = [];
  const systemCommand = [
    "printf 'hostname='; hostname 2>/dev/null || true",
    "printf 'uptime='; awk '{print int($1)}' /proc/uptime 2>/dev/null || true",
    "printf 'load='; awk '{print $1\" \"$2\" \"$3}' /proc/loadavg 2>/dev/null || true",
    "printf 'cores='; (getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || true)",
    "printf 'cpu_before='; awk '/^cpu / {print $2+$3+$4+$6+$7+$8+$9+$10+$11, $5; exit}' /proc/stat 2>/dev/null || true",
    "sleep 0.2",
    "printf 'cpu_after='; awk '/^cpu / {print $2+$3+$4+$6+$7+$8+$9+$10+$11, $5; exit}' /proc/stat 2>/dev/null || true",
    "printf 'memory='; awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{if(t){u=t-a; printf \"%d %d %d %.1f\\n\", t,u,a,u*100/t}}' /proc/meminfo 2>/dev/null || true",
    "printf 'disk='; df -Pk \"$HOME\" 2>/dev/null | awk 'NR==2 {gsub(/%/,\"\",$5); print $2,$3,$4,$5}'",
  ].join("; ");
  // Newline-joined POSIX script: a shell function wraps timeout (no unquoted $T word
  // splitting, which breaks under zsh), and RC markers let the parser distinguish
  // "no GPU present" from "nvidia-smi failed". Never join("; ") strings that already
  // end in ";" — that produced `then;` / `;;` syntax errors.
  const gpuCommand = [
    "if command -v nvidia-smi >/dev/null 2>&1; then",
    '  _rcb_run() { if command -v timeout >/dev/null 2>&1; then timeout -k 2 10 "$@"; else "$@"; fi; }',
    "  _rcb_run nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null",
    "  RC1=$?",
    '  printf "\\n__RCB_GPU_RC__=%s\\n" "$RC1"',
    '  printf "__RCB_COMPUTE_APPS__\\n"',
    '  if [ "$RC1" -eq 0 ]; then',
    "    CA=$(_rcb_run nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null)",
    "    RC2=$?",
    '    printf "__RCB_APPS_RC__=%s\\n" "$RC2"',
    '    printf "%s\\n" "$CA"',
    '    printf "__RCB_PS__\\n"',
    '    if [ "$RC2" -eq 0 ]; then',
    "      PIDS=$(printf '%s\\n' \"$CA\" | awk -F', *' '{gsub(/ /,\"\",$2); if ($2 ~ /^[0-9]+$/) print $2}' | sort -u | paste -sd, -)",
    '      if [ -n "$PIDS" ]; then ps -o pid=,user=,etimes=,args= -p "$PIDS" 2>/dev/null; fi',
    "    fi",
    "  fi",
    "fi",
    "exit 0",
  ].join("\n");
  const [systemResult, gpuResult] = await Promise.allSettled([execOnce(session.client, systemCommand), execOnce(session.client, gpuCommand, 22000)]);
  if (systemResult.status === "fulfilled") {
    const fields = Object.fromEntries(systemResult.value.split(/\r?\n/).map((line) => line.split(/=(.*)/s).slice(0, 2)).filter((parts) => parts.length === 2));
    if (fields.hostname) hostname = fields.hostname.trim();
    uptime = Number(fields.uptime); if (!Number.isFinite(uptime)) uptime = null;
    loadAverage = fields.load?.trim() || null;
    const cores = Number(fields.cores);
    const before = String(fields.cpu_before || "").trim().split(/\s+/).map(Number);
    const after = String(fields.cpu_after || "").trim().split(/\s+/).map(Number);
    if (before.length >= 2 && after.length >= 2 && [...before, ...after].every(Number.isFinite)) {
      cpu = { cores: Number.isFinite(cores) ? cores : null, usage_percent: cpuUsageFromSamples(before, after) };
    }
    const memoryFields = String(fields.memory || "").trim().split(/\s+/).map(Number);
    if (memoryFields.length >= 4 && memoryFields.every(Number.isFinite)) memory = { total_kib: memoryFields[0], used_kib: memoryFields[1], available_kib: memoryFields[2], used_percent: memoryFields[3] };
    const diskFields = String(fields.disk || "").trim().split(/\s+/).map(Number);
    if (diskFields.length >= 4 && diskFields.every(Number.isFinite)) rootDisk = { total_kib: diskFields[0], used_kib: diskFields[1], available_kib: diskFields[2], used_percent: diskFields[3] };
  }
  const samplingErrors = [...(systemResult.status === "rejected" ? ["system"] : []), ...(gpuResult.status === "rejected" ? ["gpu"] : [])];
  if (gpuResult.status === "fulfilled") {
    // Line-based state machine: immune to trim()'d trailing newlines and to empty
    // sections (a bare split on the markers used to leave psText undefined and crash).
    let section = "gpu";
    let gpuRc = -1;
    let appsRc = -1;
    const computeLines = [];
    const processDetails = new Map();
    for (const rawLine of gpuResult.value.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith("__RCB_GPU_RC__=")) { gpuRc = Number(line.slice("__RCB_GPU_RC__=".length)) || 0; continue; }
      if (line === "__RCB_COMPUTE_APPS__") { section = "apps"; continue; }
      if (line.startsWith("__RCB_APPS_RC__=")) { appsRc = Number(line.slice("__RCB_APPS_RC__=".length)) || 0; continue; }
      if (line === "__RCB_PS__") { section = "ps"; continue; }
      if (section === "gpu") {
        const fields = line.split(/\s*,\s*/);
        if (fields.length < 7) continue;
        const number = (value) => { const result = Number(String(value).replace(/[^0-9.+-]/g, "")); return Number.isFinite(result) ? result : null; };
        const gpu = { index: number(fields[0]), uuid: fields[1] || null, name: fields[2], utilization_percent: number(fields[3]), memory_used_mib: number(fields[4]), memory_total_mib: number(fields[5]), temperature_c: number(fields[6]) };
        if (gpu.index != null) gpus.push(gpu);
      } else if (section === "apps") {
        computeLines.push(line);
      } else {
        const match = line.match(/^(\d+)\s+(\S+)\s+(-?\d+)\s+(.*)$/);
        if (match) {
          const etimes = Number(match[3]);
          processDetails.set(Number(match[1]), { user: match[2], elapsed_seconds: Number.isFinite(etimes) && etimes >= 0 ? etimes : null, args: match[4].trim() });
        }
      }
    }
    const gpuIndexByUuid = new Map(gpus.filter((gpu) => gpu.uuid).map((gpu) => [gpu.uuid, gpu.index]));
    for (const line of computeLines) {
      const fields = line.split(/\s*,\s*/);
      if (fields.length < 4) continue;
      const pid = Number(fields[1]);
      const usedMemory = Number(String(fields[3]).replace(/[^0-9.+-]/g, ""));
      const detail = Number.isFinite(pid) ? processDetails.get(pid) || {} : {};
      gpuProcesses.push({ gpu_uuid: fields[0], gpu_index: gpuIndexByUuid.get(fields[0]) ?? null, pid: Number.isFinite(pid) ? pid : null, user: detail.user ?? null, process_name: fields[2], used_memory_mib: Number.isFinite(usedMemory) ? usedMemory : null, elapsed_seconds: detail.elapsed_seconds ?? null, args: detail.args ?? null });
    }
    // RC -1 means the section never ran (no nvidia-smi on host, or an earlier stage
    // failed); only positive exit codes are genuine sampling failures.
    if (gpuRc > 0) samplingErrors.push("gpu");
    if (appsRc > 0) samplingErrors.push("gpu_processes");
  }
  return { host: session.host, port: session.port, username: session.username, hostname, uptime_seconds: uptime, workdir: "$HOME", load_average: loadAverage, cpu, memory, root_disk: rootDisk, gpus, gpu_processes: gpuProcesses, sample_status: samplingErrors.length ? "partial" : "complete", sampling_errors: samplingErrors, collected_at: Math.floor(Date.now() / 1000) };
}

async function collectStatusCached(session, { fresh = false } = {}) {
  const cached = session.statusCache;
  // GPU-timeout partial results get a longer TTL: on slow NVML hosts (heavily loaded multi-GPU boxes) the
  // default 1s partial TTL let concurrent callers re-strike nvidia-smi immediately
  // and deepen the contention that caused the timeout.
  let cacheTtl = 3000;
  if (cached) {
    const errors = Array.isArray(cached.data?.sampling_errors) ? cached.data.sampling_errors : [];
    cacheTtl = cached.data?.sample_status === "partial" ? (errors.includes("gpu") || errors.includes("gpu_processes") ? 5000 : 1000) : 3000;
  }
  if (!fresh && cached && Date.now() - cached.at < cacheTtl) return cached.data;
  if (session.statusInFlight) return session.statusInFlight;
  const flight = collectStatus(session);
  session.statusInFlight = flight;
  try {
    const data = await flight;
    session.statusCache = { data, at: Date.now() };
    return data;
  } finally { if (session.statusInFlight === flight) session.statusInFlight = null; }
}

function appendEvent(job, type, data) { job.events.push({ id: ++job.lastEvent, type, data }); if (job.events.length > 512) job.events.shift(); }
function startJob(session, data) {
  const command = parseCommandRequest(data);
  const terminal = ensureTerminal(session, command, () => id("term"));
  const job = { id: id("job"), sessionId: session.id, command: command.command, proxy: command.proxy, status: "queued", stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0, events: [], lastEvent: 0, startedAt: null, finishedAt: null, cancel: false, terminalId: terminal.terminal_id, timeoutSeconds: command.timeout_seconds };
  session.jobs.set(job.id, job);
  terminal.jobs.push(job);
  terminal.current_job_id = job.id;
  terminal.busy = true;
  appendEvent(job, "status", { status: "queued" });
  const launch = async () => {
    const proxy = command.proxy ? await ensureProxy(session) : null;
    const remoteCommand = proxy ? `${proxyEnvironment(proxy)} ${command.command}` : command.command;
    session.client.exec(remoteCommand, (error, stream) => {
    if (error) return finishJob(job, "failed", { error: error.message });
    if (job.cancel) { try { stream.close(); } catch {} return finishJob(job, "cancelled"); }
    job.status = "running"; job.startedAt = Date.now(); appendEvent(job, "status", { status: "running" });
    const appendOutput = (field, chunk, eventName) => {
      const sizeKey = `${field}Bytes`;
      const remaining = Math.max(0, MAX_OUTPUT_BYTES - (job[sizeKey] || 0));
      if (!remaining) { job.truncated = true; return; }
      const text = chunk.toString("utf8");
      const accepted = Buffer.from(text, "utf8").subarray(0, remaining).toString("utf8");
      job[sizeKey] = (job[sizeKey] || 0) + Buffer.byteLength(accepted, "utf8");
      job[field] += accepted;
      if (accepted.length < text.length) job.truncated = true;
      if (accepted) appendEvent(job, eventName, { chunk: accepted });
    };
    stream.on("data", (chunk) => appendOutput("stdout", chunk, "stdout"));
    stream.stderr.on("data", (chunk) => appendOutput("stderr", chunk, "stderr"));
    const timeout = command.timeout_seconds;
    if (timeout !== null) {
      job.timeoutTimer = setTimeout(() => { if (!job.finishedAt && !job.cancel) { job.cancel = true; job.timedOut = true; try { stream.signal("TERM"); } catch {} try { stream.close(); } catch {} finishJob(job, "timed_out", { error: `command timed out after ${timeout}s`, timed_out: true }); } }, timeout * 1000);
      job.timeoutTimer.unref?.();
    }
    stream.on("close", (code, signal) => finishJob(job, job.timedOut ? "timed_out" : job.cancel ? "cancelled" : code === 0 ? "completed" : "failed", { exit_status: code, signal, timed_out: Boolean(job.timedOut) }));
    stream.on("error", (streamError) => finishJob(job, "failed", { error: streamError?.message || "stream error" }));
    job.stream = stream;
    });
  };
  launch().catch((error) => finishJob(job, "failed", { error: error.message }));
  return { job_id: job.id, terminal_id: terminal.terminal_id, status: job.status };
}
function finishJob(job, status, result = {}) { if (job.finishedAt) return; if (job.timeoutTimer) { clearTimeout(job.timeoutTimer); job.timeoutTimer = null; } if (job.cancelGraceTimer) { clearTimeout(job.cancelGraceTimer); job.cancelGraceTimer = null; } job.stream = null; job.status = status; job.finishedAt = Date.now(); job.result = result; const owner = sessions.get(job.sessionId); const terminal = owner?.terminals.get(job.terminalId); if (terminal && terminal.current_job_id === job.id) { terminal.busy = false; terminal.current_job_id = null; } appendEvent(job, "status", { status }); appendEvent(job, "end", { status, ...result }); pruneCompletedJobs(); }
function pruneCompletedJobs() {
  for (const session of sessions.values()) {
    // job.events duplicate the captured stdout/stderr per chunk; once a job has been
    // finished for a while its SSE subscribers are gone, so shed the copies early.
    const now = Date.now();
    for (const job of session.jobs.values()) {
      if (job.finishedAt && job.events.length && now - job.finishedAt > 60_000) job.events.length = 0;
    }
    const finished = [...session.jobs.values()].filter((job) => job.finishedAt).sort((a, b) => a.finishedAt - b.finishedAt);
    const jobBytes = (job) => (job.stdoutBytes ?? Buffer.byteLength(job.stdout, "utf8")) + (job.stderrBytes ?? Buffer.byteLength(job.stderr, "utf8"));
    let total = 0;
    for (const job of finished) total += jobBytes(job);
    const evict = () => {
      const job = finished.shift();
      if (!job) return;
      total -= jobBytes(job);
      session.jobs.delete(job.id);
      const terminal = session.terminals.get(job.terminalId);
      if (terminal) { const index = terminal.jobs.indexOf(job); if (index >= 0) terminal.jobs.splice(index, 1); }
      job.stream = null;
      job.stdout = ""; job.stderr = ""; job.stdoutBytes = 0; job.stderrBytes = 0; job.events.length = 0;
    };
    while (finished.length > MAX_COMPLETED_JOBS) evict();
    while (finished.length > MIN_COMPLETED_JOBS_KEPT && total > MAX_COMPLETED_OUTPUT_BUDGET) evict();
  }
}
function jobInfo(job, { includeEvents = true } = {}) { return { job_id: job.id, command: job.command, proxy: Boolean(job.proxy), status: job.status, stdout: job.stdout, stderr: job.stderr, started_at: job.startedAt, finished_at: job.finishedAt, ...(includeEvents ? { events: job.events } : {}), exit_status: job.result?.exit_status ?? null, signal: job.result?.signal ?? null, error: job.result?.error ?? null, timed_out: Boolean(job.result?.timed_out), duration_ms: job.startedAt && job.finishedAt ? job.finishedAt - job.startedAt : null, timeout_seconds: job.timeoutSeconds, truncated: Boolean(job.truncated) }; }
function cancelJob(job) {
  if (job.finishedAt) return;
  job.cancel = true;
  const stream = job.stream;
  if (!stream) { if (!job.startedAt) finishJob(job, "cancelled"); return; }
  // Closing a non-PTY exec channel does not kill the remote process; signal TERM and
  // force-finish locally after a short grace so the terminal cannot stay busy forever.
  try { stream.signal("TERM"); } catch {}
  try { stream.close(); } catch {}
  const graceTimer = setTimeout(() => { if (!job.finishedAt) { try { stream.destroy(); } catch {} finishJob(job, "cancelled", { forced_local_close: true }); } }, 1500);
  graceTimer.unref?.();
  job.cancelGraceTimer = graceTimer;
}

function streamJobEvents(request, response, job) {
  const last = Number(request.headers["last-event-id"] || 0);
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-store",
    "connection": "keep-alive",
    "x-accel-buffering": "no",
  });
  let cursor = Number.isFinite(last) ? last : 0;
  let closed = false;
  let timer = null;
  const closeStream = () => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    try { response.end(); } catch {}
  };
  const send = (event) => {
    if (event.id <= cursor) return;
    try { response.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`); cursor = event.id; }
    catch { closeStream(); }
  };
  const pump = () => {
    for (const event of job.events) send(event);
    // pruned events mean there is nothing left to replay for a finished job;
    // without this a stale Last-Event-ID would spin the keep-alive loop forever.
    if (job.finishedAt && (cursor >= job.lastEvent || !job.events.length)) closeStream();
  };
  timer = setInterval(() => {
    if (closed) return;
    try { response.write(": keep-alive\n\n"); }
    catch { closeStream(); return; }
    pump();
  }, 1500);
  timer.unref?.();
  const onClose = () => { if (closed) return; closed = true; if (timer) clearInterval(timer); try { response.destroy(); } catch {} };
  request.once("close", onClose);
  response.once("error", onClose);
  pump();
  return () => { if (timer) clearInterval(timer); request.removeListener("close", onClose); response.removeListener("error", onClose); };
}

const sensitivePart = /(^|\/)(\.ssh|\.git|\.gnupg|\.kube|\.aws|\.env[^/]*|authorized_keys|id_(rsa|ed25519|ecdsa|dsa)|credentials(?:\.json)?|secrets(?:\.json)?)(\/|$)/i;
function safeRelative(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.includes("\0") || value.split("/").includes("..")) throw new Error("path must be a safe relative POSIX path");
  if (sensitivePart.test(value)) throw new Error("sensitive paths are not accessible");
  return value === "." ? "." : value.replace(/^\.\//, "");
}
function sftpCall(session, method, ...args) {
  return new Promise((resolve, reject) => session.client.sftp((error, sftp) => {
    if (error) return reject(error);
    sftp.on("error", () => {});
    sftp[method](...args, (callError, result) => { if (callError) { closeSftp(sftp); return reject(callError); } resolve({ sftp, result }); });
  }));
}
// Per-session pooled SFTP channels: batch transfers reuse up to SFTP_POOL_MAX
// channels instead of starting/stopping the sftp subsystem per file. Closed
// channels drop themselves from the pool via their own close/error events.
const SFTP_POOL_MAX = 4;
const SFTP_POOL_IDLE_MS = 30000;
function wakeOneSftpWaiter(pool) {
  const waiter = pool.waiters.shift();
  if (waiter) waiter.resolve(null);
}
function sftpPool(session) {
  if (!session.sftpPool) {
    const pool = { idle: [], live: new Set(), waiters: [], opening: 0, sweep: null };
    pool.ensureSweep = () => {
      if (pool.sweep) return;
      pool.sweep = setInterval(() => {
        const now = Date.now();
        for (const entry of pool.idle.splice(0)) {
          if (now - entry.idleAt < SFTP_POOL_IDLE_MS) { pool.idle.push(entry); continue; }
          pool.live.delete(entry.sftp);
          try { entry.sftp.end(); } catch {}
        }
        if (!pool.idle.length && !pool.waiters.length) { clearInterval(pool.sweep); pool.sweep = null; }
      }, 10000);
      pool.sweep.unref?.();
    };
    pool.ensureSweep();
    session.sftpPool = pool;
  }
  return session.sftpPool;
}
async function openSftp(session) {
  const pool = sftpPool(session);
  while (true) {
    const entry = pool.idle.pop();
    if (entry && pool.live.has(entry.sftp)) return entry.sftp;
    if (pool.live.size + pool.opening >= SFTP_POOL_MAX) {
      // A released channel is handed to us via resolve(sftp); a null resolve
      // means a channel died or an opener failed — retry the loop instead of
      // waiting forever for a closeSftp that already happened.
      const handed = await new Promise((resolve, reject) => pool.waiters.push({ resolve, reject }));
      if (handed && pool.live.has(handed)) return handed;
      continue;
    }
    pool.opening += 1;
    let sftp;
    try {
      sftp = await new Promise((resolve, reject) => {
        session.client.sftp((error, value) => {
          if (error) return reject(error);
          const drop = () => {
            pool.live.delete(value);
            const index = pool.idle.findIndex((item) => item.sftp === value);
            if (index >= 0) pool.idle.splice(index, 1);
            wakeOneSftpWaiter(pool);
          };
          value.on("error", drop);
          value.on("close", drop);
          value._rcbPool = pool;
          pool.live.add(value);
          resolve(value);
        });
      });
    } catch (error) {
      wakeOneSftpWaiter(pool);
      throw error;
    } finally {
      pool.opening = Math.max(0, pool.opening - 1);
    }
    return sftp;
  }
}
function closeSftp(sftp) {
  const pool = sftp?._rcbPool;
  if (!pool) { try { sftp?.end(); } catch {} return; }
  if (!pool.live.has(sftp)) return;
  const waiter = pool.waiters.shift();
  if (waiter) { waiter.resolve(sftp); return; }
  pool.idle.push({ sftp, idleAt: Date.now() });
  pool.ensureSweep();
}
// ssh2 can return `false` from sftp.close without ever invoking the callback once the
// channel is dead; awaiting the raw callback would hang the HTTP handler forever and
// keep the finally below it (stall-guard clearInterval, pool return) from ever running.
function closeSftpHandle(sftp, handle) {
  // Channel already dead: ssh2 would return false without ever calling the callback.
  const pool = sftp?._rcbPool;
  if (pool && !pool.live.has(sftp)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (settled) return; settled = true; clearTimeout(timer); sftp.removeListener("close", finish); resolve(); };
    const timer = setTimeout(finish, 2000);
    timer.unref?.();
    sftp.once("close", finish);
    try { sftp.close(handle, () => finish()); } catch { finish(); }
  });
}
function closeSftpPool(session) {
  const pool = session.sftpPool;
  if (!pool) return;
  if (pool.sweep) { clearInterval(pool.sweep); pool.sweep = null; }
  for (const sftp of pool.live) { try { sftp.end(); } catch {} }
  pool.live.clear();
  pool.idle.length = 0;
  for (const waiter of pool.waiters.splice(0)) waiter.reject(new Error("session closed"));
}
function sftpP(sftp, method, ...args) {
  return new Promise((resolve, reject) => sftp[method](...args, (error, result) => error ? reject(error) : resolve(result)));
}
function sftpStatP(sftp, target) { return sftpP(sftp, "stat", target); }
function sftpOpenP(sftp, target, flags) { return sftpP(sftp, "open", target, flags); }
function sftpUnlinkP(sftp, target) { return sftpP(sftp, "unlink", target); }
function sftpUtimesP(sftp, target, atime, mtime) { return sftpP(sftp, "utimes", target, atime, mtime); }
function posixDirname(target) { const index = target.lastIndexOf("/"); return index <= 0 ? "." : target.slice(0, index); }
async function sftpRenameAtomic(sftp, from, to) {
  // ext_openssh_rename is atomic; plain rename (rename exists) as fallback.
  try { await sftpP(sftp, "ext_openssh_rename", from, to); return; }
  catch { try { await sftpUnlinkP(sftp, to); } catch {} await sftpP(sftp, "rename", from, to); }
}
async function mkdirpRemote(sftp, dir) {
  if (!dir || dir === "." || dir === "/") return;
  const prefix = dir.startsWith("/") ? "/" : "";
  const segments = dir.split("/").filter(Boolean);
  const parts = [];
  for (const segment of segments) {
    parts.push(segment);
    const walked = prefix + parts.join("/");
    try { await sftpP(sftp, "mkdir", walked); } catch {}
  }
}
function taskService(session) {
  if (!persistentTasksEnabled) { const error = new Error("persistent tasks are disabled"); error.status_code = 404; throw error; }
  if (!session.taskService) session.taskService = new RemoteTaskService({ remote: createSftpTaskRemote({ session, openSftp, closeSftp }), index: localTaskIndex, ownerKey: taskOwnerKey(sessionBinding(session)), recordDeletionEnabled: remoteTaskDeletionEnabled });
  return session.taskService;
}
function scheduleTaskReconcile(session, delayMs = 1000) {
  if (!persistentTasksEnabled) return;
  if (session.taskReconcileTimer) clearTimeout(session.taskReconcileTimer);
  session.taskReconcileState = { status: "scheduled", scheduled_at: new Date().toISOString() };
  session.taskReconcileTimer = setTimeout(async () => {
    session.taskReconcileTimer = null;
    session.taskReconcileState = { status: "running", started_at: new Date().toISOString() };
    try { session.taskReconcileState = { status: "completed", completed_at: new Date().toISOString(), ...(await taskService(session).reconcile()) }; }
    catch (error) { session.taskReconcileState = { status: "failed", completed_at: new Date().toISOString(), error: error.message }; }
  }, delayMs);
  session.taskReconcileTimer.unref();
}
async function fileList(session, relative) {
  const safe = safeRelative(relative);
  const { sftp, result } = await sftpCall(session, "readdir", safe);
  const response = { path: safe, entries: result.map((entry) => ({ name: entry.filename, type: entry.attrs.isDirectory() ? "directory" : "file", size: entry.attrs.size, modified_at: entry.attrs.mtime * 1000, mode: entry.attrs.mode })) };
  closeSftp(sftp);
  return response;
}
async function filePreview(session, relative) {
  const safe = safeRelative(relative);
  if (isKnownBinaryPath(safe)) throw new Error("binary file types cannot be previewed; download the file instead");
  const { sftp, result: handle } = await sftpCall(session, "open", safe, "r");
  try {
    const stat = await new Promise((resolve, reject) => sftp.fstat(handle, (error, value) => error ? reject(error) : resolve(value)));
    if (stat.isDirectory()) throw new Error("directories cannot be previewed");
    const size = Number(stat.size || 0);
    const limit = Math.min(size, MAX_TEXT_PREVIEW_BYTES);
    const buffer = Buffer.alloc(limit);
    let bytes = 0;
    while (bytes < limit) {
      const count = await new Promise((resolve, reject) => sftp.read(handle, buffer, bytes, limit - bytes, bytes, (error, read) => error ? reject(error) : resolve(read)));
      if (!count) break;
      bytes += count;
    }
    const truncated = size > bytes;
    return { path: safe, size, truncated, content: decodeTextPreview(buffer.subarray(0, bytes), truncated) };
  } finally {
    await closeSftpHandle(sftp, handle);
    closeSftp(sftp);
  }
}
async function fileTail(session, relative, maxBytes = MAX_TEXT_PREVIEW_BYTES) {
  const safe = safeRelative(relative);
  if (isKnownBinaryPath(safe)) throw new Error("binary file types cannot be previewed; download the file instead");
  const { sftp, result: handle } = await sftpCall(session, "open", safe, "r");
  try {
    const stat = await new Promise((resolve, reject) => sftp.fstat(handle, (error, value) => error ? reject(error) : resolve(value)));
    if (stat.isDirectory()) throw new Error("directories cannot be previewed");
    const size = Number(stat.size || 0);
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    let bytes = 0;
    while (bytes < length) {
      const count = await new Promise((resolve, reject) => sftp.read(handle, buffer, bytes, length - bytes, start + bytes, (error, read) => error ? reject(error) : resolve(read)));
      if (!count) break;
      bytes += count;
    }
    return { path: safe, size, truncated: start > 0, content: bytes ? decodeTextPreview(buffer.subarray(0, bytes), start > 0) : "" };
  } finally {
    await closeSftpHandle(sftp, handle);
    closeSftp(sftp);
  }
}
async function fileWrite(session, relative, content) {
  const safe = safeRelative(relative);
  if (typeof content !== "string") throw new Error("text content must be a string");
  const { sftp, result: handle } = await sftpCall(session, "open", safe, "w");
  const buffer = Buffer.from(content, "utf8");
  try { if (buffer.length) await new Promise((resolve, reject) => sftp.write(handle, buffer, 0, buffer.length, 0, (error) => error ? reject(error) : resolve())); }
  finally { await closeSftpHandle(sftp, handle); closeSftp(sftp); }
  return { path: safe, written: true, bytes: Buffer.byteLength(content, "utf8") };
}
async function fileUpload(session, relative, request, query) {
  const safe = safeRelative(relative);
  const uploadId = /^[a-f0-9]{8,32}$/.test(String(query?.get("upload_id") || "")) ? query.get("upload_id") : null;
  const resumeOffset = Number(query?.get("offset") || 0);
  const totalSize = query?.get("total") != null && Number.isFinite(Number(query.get("total"))) ? Number(query.get("total")) : null;
  const keepPart = Boolean(uploadId);
  const headerMtime = Number(request.headers["x-rcb-mtime"]);
  // Random suffix for legacy uploads: two concurrent --no-resume uploads of the
  // same path must not share (and unlink each other's) part file.
  const partSuffix = uploadId || crypto.randomBytes(4).toString("hex");
  const partPath = `${safe}.rcb-part-${partSuffix}`;
  const sftp = await openSftp(session);
  let handle = null;
  let guard = null;
  let lastProgress = Date.now();
  try {
    await mkdirpRemote(sftp, posixDirname(safe));
    if (resumeOffset > 0) {
      let partSize = -1;
      try { partSize = Number((await sftpStatP(sftp, partPath)).size || 0); } catch {}
      if (partSize !== resumeOffset) { const error = new Error(`upload offset mismatch: part has ${partSize} bytes, client proposed ${resumeOffset}`); error.status_code = 409; throw error; }
      handle = await sftpOpenP(sftp, partPath, "r+");
    } else {
      try { await sftpUnlinkP(sftp, partPath); } catch {}
      handle = await sftpOpenP(sftp, partPath, "w");
    }
    guard = setInterval(() => { if (Date.now() - lastProgress > 60000) request.destroy(new Error("transfer stalled (no bytes for 60s)")); }, 15000);
    guard.unref?.();
    const received = await sftpWritePipelined(sftp, handle, request, { startOffset: resumeOffset, onProgress: () => { lastProgress = Date.now(); } });
    const finalSize = resumeOffset + received;
    if (totalSize != null && finalSize !== totalSize) throw new Error(`size mismatch: got ${finalSize}, expected ${totalSize}`);
    try { await closeSftpHandle(sftp, handle); } finally { handle = null; }
    if (Number.isFinite(headerMtime) && headerMtime > 0) { const date = new Date(headerMtime); try { await sftpUtimesP(sftp, partPath, date, date); } catch {} }
    await sftpRenameAtomic(sftp, partPath, safe);
    void sweepStaleParts(session, posixDirname(safe)).catch(() => {});
    return { path: safe, uploaded: true, bytes: received, resumed_from: resumeOffset || null };
  } catch (error) {
    if (guard) { clearInterval(guard); guard = null; }
    try { if (handle) await closeSftpHandle(sftp, handle); } catch {}
    handle = null;
    // Best-effort part cleanup: skip on a dead channel (the callback would never
    // fire); orphaned parts are swept by sweepStaleParts anyway.
    if (!keepPart && (!sftp._rcbPool || sftp._rcbPool.live.has(sftp))) { try { await sftpUnlinkP(sftp, partPath); } catch {} }
    throw error;
  } finally {
    if (guard) clearInterval(guard);
    if (handle) { try { await closeSftpHandle(sftp, handle); } catch {} }
    closeSftp(sftp);
  }
}
const sweepStalePartsLastSeen = new Map();
async function sweepStaleParts(session, dir) {
  // Rate-limited per session+directory: runs on its own pooled channel because
  // the caller's channel is already back in the pool by the time this fires.
  const key = `${session.id}:${dir}`;
  const last = sweepStalePartsLastSeen.get(key) || 0;
  if (Date.now() - last < 600000) return 0;
  sweepStalePartsLastSeen.set(key, Date.now());
  if (sweepStalePartsLastSeen.size > 512) {
    for (const [mapKey, seenAt] of sweepStalePartsLastSeen) {
      if (Date.now() - seenAt > 3600000) sweepStalePartsLastSeen.delete(mapKey);
    }
  }
  let sftp;
  try { sftp = await openSftp(session); } catch { return 0; }
  try {
    // Opportunistic hygiene: drop abandoned .rcb-part-* files older than 7 days.
    let entries;
    try { entries = await sftpP(sftp, "readdir", dir === "." ? "." : dir); } catch { return 0; }
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const entry of entries) {
      if (!entry.filename.includes(".rcb-part-")) continue;
      if (Number(entry.attrs?.mtime || 0) * 1000 > cutoff) continue;
      const target = dir === "." ? entry.filename : `${dir}/${entry.filename}`;
      try { await sftpUnlinkP(sftp, target); removed++; } catch {}
    }
    return removed;
  } finally { closeSftp(sftp); }
}
async function fileUploadStatus(session, relative, query) {
  const safe = safeRelative(relative);
  const uploadId = /^[a-f0-9]{8,32}$/.test(String(query?.get("upload_id") || "")) ? query.get("upload_id") : null;
  if (!uploadId) { const error = new Error("upload_id required"); error.status_code = 400; throw error; }
  const sftp = await openSftp(session);
  try {
    let offset = 0;
    let mtime_ms = null;
    try { const stat = await sftpStatP(sftp, `${safe}.rcb-part-${uploadId}`); offset = Number(stat.size || 0); mtime_ms = Math.round(Number(stat.mtime || 0) * 1000); } catch {}
    return { path: safe, upload_id: uploadId, offset, part_mtime_ms: mtime_ms };
  } finally { closeSftp(sftp); }
}
async function fileWalk(session, relative) {
  const root = safeRelative(relative || ".");
  const sftp = await openSftp(session);
  const files = [];
  let truncated = false;
  let rootMissing = false;
  let skippedNames = 0;
  const visit = async (absDir, relPrefix, depth) => {
    if (truncated || depth > 16 || files.length >= 20000) { if (files.length >= 20000) truncated = true; return; }
    let entries;
    try { entries = await sftpP(sftp, "readdir", absDir); }
    catch { if (depth === 0) rootMissing = true; return; }
    for (const entry of entries) {
      if (truncated || files.length >= 20000) { if (files.length >= 20000) truncated = true; return; }
      // Remote filenames are untrusted input on the download path: they become local
      // path segments client-side. A POSIX-legal name containing `\`, `/`, NUL, or a
      // Windows drive/ADS colon must never enter the transfer plan.
      if (!entry.filename || /[\\/\0:]/.test(entry.filename) || entry.filename === "." || entry.filename === "..") { skippedNames += 1; continue; }
      const rel = relPrefix ? `${relPrefix}/${entry.filename}` : entry.filename;
      if (sensitivePart.test(rel)) continue;
      if (entry.filename.includes(".rcb-part-") || entry.filename.endsWith(".rcbpart")) continue;
      const attrs = entry.attrs;
      if (attrs?.isSymbolicLink?.()) continue;
      if (attrs?.isDirectory?.()) { await visit(absDir === "." ? entry.filename : `${absDir}/${entry.filename}`, rel, depth + 1); }
      else if (attrs?.isFile?.()) files.push({ path: rel, size: Number(attrs.size || 0), mtime_ms: Math.round(Number(attrs.mtime || 0) * 1000) });
    }
  };
  try { await visit(root, "", 0); } finally { closeSftp(sftp); }
  return { root, files, truncated, exists: !rootMissing, skipped_names: skippedNames };
}
async function fileDownload(session, relative, request, response) {
  const safe = safeRelative(relative);
  const sftp = await openSftp(session);
  let guard = null;
  let lastProgress = Date.now();
  try {
    const stat = await sftpStatP(sftp, safe);
    if (stat.isDirectory()) throw new Error("directories cannot be downloaded");
    const size = Number(stat.size || 0);
    let start = 0;
    let partial = false;
    const rangeMatch = /^bytes=(\d+)-$/.exec(String(request.headers.range || ""));
    if (rangeMatch) {
      const requested = Number(rangeMatch[1]);
      start = Math.min(requested, size);
      // start === size (resume of a fully downloaded file): answering 206 with
      // an invalid "bytes N-(N-1)/N" range would be wrong; a plain 200 with
      // zero length sends the client into its restart-from-scratch path.
      partial = requested > 0 && start < size;
    }
    const length = size - start;
    const name = path.posix.basename(safe).replace(/[\r\n"]/g, "_") || "download";
    response.writeHead(partial ? 206 : 200, {
      "content-type": "application/octet-stream",
      "content-length": length,
      ...(partial ? { "content-range": `bytes ${start}-${size - 1}/${size}` } : {}),
      "x-rcb-size": size,
      "x-rcb-mtime": String(Math.round(Number(stat.mtime || 0) * 1000)),
      "accept-ranges": "bytes",
      "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    guard = setInterval(() => { if (Date.now() - lastProgress > 60000) response.destroy(new Error("transfer stalled (no bytes for 60s)")); }, 15000);
    guard.unref?.();
    const handle = await sftpOpenP(sftp, safe, "r");
    try {
      const written = await sftpReadPipelined(sftp, handle, response, { startOffset: start, length, onProgress: () => { lastProgress = Date.now(); } });
      if (written !== length) throw new Error("download truncated");
    } finally { try { await closeSftpHandle(sftp, handle); } catch {} }
    // The pipelined engine only writes; without an explicit end() the response
    // never completes (and a zero-length body never even flushes the headers).
    await new Promise((resolve) => { if (response.writableEnded) resolve(); else response.end(resolve); });
  } finally {
    if (guard) clearInterval(guard);
    closeSftp(sftp);
  }
}
async function fileMedia(session, relative, response) {
  const safe = safeRelative(relative);
  const contentType = mediaTypeForPath(safe);
  if (!contentType) throw new Error("file type is not supported for image preview");
  const sftp = await openSftp(session);
  try {
    const stat = await new Promise((resolve, reject) => sftp.stat(safe, (error, value) => error ? reject(error) : resolve(value)));
    if (stat.isDirectory()) throw new Error("directories cannot be previewed");
    const size = Number(stat.size || 0);
    if (size > MAX_IMAGE_PREVIEW_BYTES) throw new Error("image preview must be at most 16 MiB");
    response.writeHead(200, {
      "content-type": contentType,
      "content-length": size,
      "content-disposition": "inline",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    await pipeline(sftp.createReadStream(safe), response);
  } finally { closeSftp(sftp); }
}
async function fileDelete(session, relative) {
  const safe = safeRelative(relative);
  if (safe === ".") throw new Error("the file tree root cannot be deleted");
  const { sftp: statSftp, result: stat } = await sftpCall(session, "lstat", safe);
  closeSftp(statSftp);
  const method = stat.isDirectory() ? "rmdir" : "unlink";
  const { sftp } = await sftpCall(session, method, safe);
  closeSftp(sftp);
  return { path: safe, type: stat.isDirectory() ? "directory" : "file", deleted: true };
}

let transferStore = null;
let tusServer = null;
if (tusEnabled) {
  transferStore = new SftpTusStore({ metadataDir: path.join(dataDir, "transfers"), getSession, safeRelative, openSftp, closeSftp });
  tusServer = new TusServer({
  // The public path the browser talks to; @tus/server builds Location from this, so it
  // must be reachable WITHOUT the internal session key (the merge dropped the old
  // bridge-api Location rewrite that used to paper over this).
  path: "/api/v1/transfers",
  datastore: transferStore,
  relativeLocation: true,
  allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`],
  allowedHeaders: ["X-RCB-Session"],
  exposedHeaders: ["Location", "Tus-Resumable", "Tus-Version", "Tus-Extension", "Upload-Offset", "Upload-Length", "Upload-Metadata"],
  disableTerminationForFinishedUploads: true,
  postReceiveInterval: 1000,
  onIncomingRequest: (request, uploadId) => authorizeTusRequest(request, uploadId, {
    getSession,
    transferStore,
    // @tus/server hands us a Web Request (srvx wrapper), not the Node IncomingMessage:
    // _rcbViaPublicApi and request.headers.cookie do not exist there. tus is mounted
    // exclusively on the public entry, so check the recovery cookie directly.
    authorizeBrowser: (session, webRequest) => recoverSessions(sessions, String(webRequest.headers.get?.("cookie") || "")).some((candidate) => candidate.id === session.id),
  }),
  onUploadCreate: async (request, upload) => {
    if (!Number.isFinite(Number(upload.size)) || Number(upload.size) < 0) throw { status_code: 400, body: "Upload-Length is required" };
    if (!upload.metadata?.session || !upload.metadata?.path) throw { status_code: 400, body: "session and path metadata are required" };
    // Client-supplied metadata must name the session that authenticated this request,
    // or a listed session id could redirect bytes onto another host.
    if (upload.metadata.session !== request.headers.get("x-rcb-session")) throw { status_code: 403, body: "upload metadata session does not match the authenticated session" };
    return {};
  },
});
}
function publicSessionMutationAllowed(session, request) {
  // Session-scoped mutations arriving over the key-free public /api/v1 entry must
  // present the browser recovery cookie that maps to THIS session; key-authed
  // internal calls skip this. Otherwise any local process could flip the Agent
  // toggle (or close a session) on a host the user never authorized it for.
  if (!request._rcbViaPublicApi) return true;
  return recoverSessions(sessions, request.headers.cookie).some((candidate) => candidate.id === session.id);
}

const server = http.createServer(async (request, response) => {
  const serverPort = server.address()?.port || port;
  const authority = `127.0.0.1:${serverPort}`;
  const loopbackAuthorities = new Set([authority, `localhost:${serverPort}`]);
  let url;
  try { url = new URL(request.url, `http://${authority}`); }
  catch { return json(response, 400, { error: "bad request target" }); }
  try {
    const staticNames = { "/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/app.css": "app.css" };
    if (request.method === "GET" && staticNames[url.pathname]) {
      if (!loopbackAuthorities.has(String(request.headers.host || "").toLowerCase())) return json(response, 421, { error: "loopback host required" });
      try {
        const staticFile = staticNames[url.pathname];
        const filePath = path.isAbsolute(staticFile) ? staticFile : path.join(root, "..", "assets", staticFile);
        const content = await fs.readFile(filePath);
        const type = staticFile.endsWith(".css") ? "text/css; charset=utf-8" : staticFile.endsWith(".js") ? "application/javascript; charset=utf-8" : "text/html; charset=utf-8";
        response.writeHead(200, { "content-type": type, "content-length": content.length, "cache-control": "no-store" });
        return response.end(content);
      } catch (error) { return json(response, 500, { error: `static file error: ${error.message}` }); }
    }
    if (url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/")) {
      const origin = request.headers.origin;
      if (origin) {
        let originHost = "";
        try { const originUrl = new URL(origin); originHost = originUrl.protocol === "http:" ? originUrl.host.toLowerCase() : ""; } catch {}
        if (!loopbackAuthorities.has(originHost)) return json(response, 403, { error: "cross-origin request rejected" });
      }
      const fetchSite = String(request.headers["sec-fetch-site"] || "").toLowerCase();
      if (fetchSite && !["same-origin", "none"].includes(fetchSite)) return json(response, 403, { error: "cross-site request rejected" });
      if (!loopbackAuthorities.has(String(request.headers.host || "").toLowerCase())) return json(response, 421, { error: "loopback host required" });
      // Saved-password flows are browser-only: reconnecting from a stored secret
      // must come from a real cockpit page. Browsers send Origin on same-origin
      // POST/DELETE but not on GET, so Origin is only required for mutating calls;
      // Sec-Fetch-Site must be same-origin whenever the header exists.
      const credentialSensitive = request.method === "POST" && url.pathname === "/api/v1/sessions"
        || url.pathname.startsWith("/api/v1/credentials")
        || url.pathname === "/api/v1/host-keys/trust";
      const pairingRoute = url.pathname === "/api/v1/cockpit/pair/start"
        || url.pathname === "/api/v1/cockpit/pair/status"
        || url.pathname === "/api/v1/cockpit/pair/cancel";
      const needsOrigin = request.method !== "GET" && request.method !== "HEAD";
      if ((credentialSensitive || pairingRoute) && ((needsOrigin && !origin) || fetchSite !== "same-origin")) return json(response, 403, { error: "browser session required for credential operations" });
      // Origin/Sec-Fetch-Site are forgeable by non-browser clients, so the
      // credential/session-creation routes additionally require the cockpit token
      // (node-data/cockpit.token, profile-protected): other local processes and
      // other Windows users cannot present it, while the bootstrap URL carries it
      // to the browser exactly once.
      if (credentialSensitive && !(await cockpitTokenValid(request, url))) {
        return json(response, 401, { error: "cockpit token required — bind this browser with `Token open`, or paste node-data/cockpit.token into the cockpit prompt", code: "cockpit_token_required" });
      }
      // Marker for the per-session mutation handlers: this request arrived over
      // the key-free public entry, so session-scoped mutations must additionally
      // present the browser recovery cookie that maps to the target session.
      request._rcbViaPublicApi = true;
      if (request.method === "GET" && url.pathname === "/api/v1/health") return json(response, 200, { ok: true, mode: "remote-control-bridge", sessions: sessions.size, persistent_tasks_enabled: persistentTasksEnabled, remote_task_deletion_enabled: remoteTaskDeletionEnabled, ssh_key_auth_enabled: sshKeyAuthEnabled, credential_vault_enabled: credentialVault.enabled, credential_vault_cipher: credentialVault.cipher, cockpit_bound: await cockpitTokenValid(request, url), native_approval_available: cockpitPairing.nativeDialogAvailable });
      // tus must see the ORIGINAL request.url (its path matches the public route now).
      if (url.pathname === "/api/v1/transfers" || url.pathname.startsWith("/api/v1/transfers/")) {
        if (!tusEnabled) return json(response, 404, { error: "transfers are disabled" });
        return await tusServer.handle(request, response);
      }
      const hasBody = !["GET", "HEAD"].includes(request.method) && (Number(request.headers["content-length"] || 0) > 0 || Boolean(request.headers["transfer-encoding"]));
      const isStreamRoute = url.pathname.endsWith("/files/upload");
      if (hasBody && !isStreamRoute && !String(request.headers["content-type"] || "").toLowerCase().includes("application/json")) return json(response, 415, { error: "application/json content type required" });
      url = new URL(`/internal${url.pathname.slice("/api".length)}${url.search}`, `http://${authority}`);
      // Public rewrite whitelist: the cockpit UI and bridge-client only need session
      // create/recover/trust, the agent routes (per-session authorized in agentSession),
      // and per-session status/agent/DELETE. The remaining per-session routes
      // (commands/files/logs/proxy/terminals/jobs) stay key-auth-only, otherwise any
      // local process could drive an Agent-unauthorized host by its listed session id.
      const allowed = request.method === "POST" && url.pathname === "/internal/v1/sessions"
        || url.pathname === "/internal/v1/sessions/recover" || url.pathname === "/internal/v1/host-keys/trust"
        || request.method === "POST" && url.pathname === "/internal/v1/cockpit/pair/start"
        || request.method === "GET" && url.pathname === "/internal/v1/cockpit/pair/status"
        || request.method === "POST" && url.pathname === "/internal/v1/cockpit/pair/cancel"
        || request.method === "GET" && url.pathname === "/internal/v1/credentials"
        || request.method === "DELETE" && /^\/internal\/v1\/credentials\/[^/]+$/.test(url.pathname)
        || url.pathname.startsWith("/internal/v1/agent/")
        || request.method === "GET" && /^\/internal\/v1\/sessions\/[^/]+\/status$/.test(url.pathname)
        || request.method === "POST" && /^\/internal\/v1\/sessions\/[^/]+\/agent$/.test(url.pathname)
        || request.method === "DELETE" && /^\/internal\/v1\/sessions\/[^/]+$/.test(url.pathname);
      if (!allowed) return json(response, 404, { error: "not found" });
    } else if (!authorized(request, serviceKey, authority)) {
      return json(response, 403, { error: "session-daemon authorization required" });
    }
  } catch (error) {
    try { process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), event: "handler_error", path: url.pathname, message: error?.message || String(error) })}\n`); } catch {}
    if (response.headersSent) { try { response.destroy(); } catch {} return; }
    return json(response, Number(error?.status_code) || 400, { error: error instanceof Error ? error.message : "session-daemon error", ...(error?.code ? { code: error.code } : {}) });
  }
  try {
    if (request.method === "GET" && url.pathname === "/internal/v1/health") return json(response, 200, { ok: true, mode: "ssh-session-daemon", sessions: sessions.size, persistent_tasks_enabled: persistentTasksEnabled, remote_task_deletion_enabled: remoteTaskDeletionEnabled, ssh_key_auth_enabled: sshKeyAuthEnabled, credential_vault_enabled: credentialVault.enabled, credential_vault_cipher: credentialVault.cipher, native_approval_available: cockpitPairing.nativeDialogAvailable });
    if (request.method === "GET" && url.pathname === "/internal/v1/sessions") return json(response, 200, { sessions: [...sessions.values()].map((session) => sessionInfo(session)) });
    if (request.method === "POST" && url.pathname === "/internal/v1/cockpit/pair/start") { const body = await readBody(request); return json(response, 201, cockpitPairing.start({ method: body?.method === "code" ? "code" : "native" })); }
    if (request.method === "GET" && url.pathname === "/internal/v1/cockpit/pair/status") { await refreshCockpitToken(); return json(response, 200, cockpitPairing.poll(url.searchParams.get("id") || "", () => cockpitToken)); }
    if (request.method === "POST" && url.pathname === "/internal/v1/cockpit/pair/cancel") { const body = await readBody(request); return json(response, 200, cockpitPairing.cancel(body?.request_id || "")); }
    if (request.method === "GET" && url.pathname === "/internal/v1/cockpit/pair/pending") return json(response, 200, { pending: cockpitPairing.getPendingSummary() });
    if (request.method === "POST" && url.pathname === "/internal/v1/cockpit/pair/approve") { const body = await readBody(request); return json(response, 200, cockpitPairing.approveByCode(body?.code)); }
    if (request.method === "POST" && url.pathname === "/internal/v1/cockpit/pair/deny") { const body = await readBody(request); return json(response, 200, cockpitPairing.denyByCode(body?.code)); }
    // Saved-credential metadata only: blobs never leave the vault file.
    if (request.method === "GET" && url.pathname === "/internal/v1/credentials") return json(response, 200, { available: credentialVault.enabled, credentials: await credentialVault.list() });
    const credentialDeleteMatch = url.pathname.match(/^\/internal\/v1\/credentials\/(.+)$/);
    if (credentialDeleteMatch && request.method === "DELETE") { const key = decodeURIComponent(credentialDeleteMatch[1]); return json(response, 200, { deleted: await credentialVault.delete(key), key }); }
    if (request.method === "POST" && url.pathname === "/internal/v1/host-keys/trust") return json(response, 200, await trustPending((await readBody(request)).token));
    if (request.method === "GET" && url.pathname === "/internal/v1/sessions/recover") {
      const recovered = recoverSessions(sessions, request.headers.cookie);
      if (!recovered.length) return json(response, 404, { error: "no recoverable SSH session" }, { "set-cookie": clearRecoveryCookie() });
      // Deliberately no collectStatus here: recovery must not block on remote sampling;
      // the frontend refreshes each restored session on its own.
      return json(response, 200, { sessions: recovered.map((session) => sessionInfo(session)) });
    }
    if (url.pathname.startsWith("/internal/v1/agent")) {
      const suffix = url.pathname.slice("/internal/v1/agent".length).replace(/^\//, "");
      const taskEndpoint = suffix === "tasks" || suffix.startsWith("tasks/");
      if (taskEndpoint && !persistentTasksEnabled) return json(response, 404, { error: "persistent tasks are disabled" });
      if (/^tasks\/task-[a-z0-9-]+\/delete-record$/i.test(suffix) && !remoteTaskDeletionEnabled) return json(response, 404, { error: "remote task record deletion is disabled" });
      const scope = agentScopeForRequest(request.method, suffix);
      if (!scope) return json(response, 404, { error: "unknown Agent endpoint" });
      const session = await agentSession(scope, url.searchParams.get("session"));
      if (request.method === "GET" && suffix === "sessions") {
        const list = [];
        for (const candidate of sessions.values()) {
          let agentAuthorized = false;
          try { const authorization = await control.authorize(sessionBinding(candidate)); agentAuthorized = Boolean(authorization.authorized && authorization.grant?.scopes?.includes(scope)); } catch {}
          // Hide agent-disabled hosts: key-free callers must not be able to
          // enumerate session ids they are not authorized to act on anyway.
          if (!agentAuthorized) continue;
          list.push({ session: candidate.id, host: candidate.host, port: candidate.port, username: candidate.username, agent_enabled: true });
        }
        return json(response, 200, { sessions: list, routed: session.id });
      }
      if (request.method === "GET" && suffix === "session") return json(response, 200, { session: session.id, host: session.host, port: session.port, username: session.username, enabled: true, ...sessionConnectionPolicy() });
      if (request.method === "GET" && suffix === "status") return json(response, 200, { ...(await collectStatusCached(session, { fresh: url.searchParams.get("fresh") === "1" })), session: session.id });
      if (request.method === "GET" && suffix === "terminals") return json(response, 200, { session: session.id, terminals: [...session.terminals.values()].map((terminal) => ({ ...terminal, jobs: terminal.jobs.map((job) => jobInfo(job, { includeEvents: !job.finishedAt })) })) });
      if (request.method === "GET" && suffix === "proxy") return json(response, 200, { ...proxyInfo(session), session: session.id });
      if (request.method === "POST" && suffix === "proxy") { const proxy = await ensureProxy(session); return json(response, 201, { ...proxyInfo(session), proxy: { host: proxy.host, port: proxy.port, scheme: "socks5h" }, session: session.id }); }
      if (request.method === "DELETE" && suffix === "proxy") { await closeProxy(session); return json(response, 200, { ...proxyInfo(session), session: session.id }); }
      if (request.method === "POST" && suffix === "commands") return json(response, 202, startJob(session, await readBody(request)));
      const jobMatch = suffix.match(/^jobs\/([^/]+)$/);
      if (jobMatch && request.method === "GET") { const job = session.jobs.get(jobMatch[1]); if (!job) return json(response, 404, { error: "unknown job" }); return json(response, 200, jobInfo(job)); }
      if (jobMatch && request.method === "DELETE") { const job = session.jobs.get(jobMatch[1]); if (!job) return json(response, 404, { error: "unknown job" }); cancelJob(job); return json(response, 202, { cancelled: true, job_id: job.id }); }
      const eventsMatch = suffix.match(/^jobs\/([^/]+)\/events$/);
      if (eventsMatch && request.method === "GET") { const job = session.jobs.get(eventsMatch[1]); if (!job) return json(response, 404, { error: "unknown job" }); return streamJobEvents(request, response, job); }
      if (request.method === "GET" && suffix === "files") return json(response, 200, { ...(await fileList(session, url.searchParams.get("path") || ".")), session: session.id });
      if (request.method === "GET" && suffix === "files/preview") return json(response, 200, { ...(await filePreview(session, url.searchParams.get("path") || "")), session: session.id });
      if (request.method === "GET" && suffix === "files/media") return await fileMedia(session, url.searchParams.get("path") || "", response);
      if (request.method === "GET" && suffix === "files/download") return await fileDownload(session, url.searchParams.get("path") || "", request, response);
      if (request.method === "GET" && suffix === "files/walk") return json(response, 200, { ...(await fileWalk(session, url.searchParams.get("path") || ".")), session: session.id });
      if (request.method === "GET" && suffix === "files/upload-status") return json(response, 200, { ...(await fileUploadStatus(session, url.searchParams.get("path") || "", url.searchParams)), session: session.id });
      if (request.method === "PUT" && suffix === "files/content") { const data = await readBody(request, 2 * 1024 * 1024); return json(response, 200, await fileWrite(session, data.path, data.content)); }
      if (request.method === "PUT" && suffix === "files/upload") return json(response, 201, await fileUpload(session, url.searchParams.get("path") || "", request, url.searchParams));
      if (request.method === "POST" && suffix === "files/mkdir") { const data = await readBody(request); const safe = safeRelative(data.path); const { sftp } = await sftpCall(session, "mkdir", safe); closeSftp(sftp); return json(response, 201, { path: safe, created: true }); }
      if (request.method === "POST" && suffix === "files/rename") { const data = await readBody(request); const from = safeRelative(data.from); const to = safeRelative(data.to); const { sftp } = await sftpCall(session, "rename", from, to); closeSftp(sftp); return json(response, 200, { from, to, renamed: true }); }
      if (request.method === "DELETE" && suffix === "files") return json(response, 200, await fileDelete(session, url.searchParams.get("path") || ""));
      if (request.method === "POST" && suffix === "logs") {
        const data = await readBody(request); const safe = safeRelative(data.path || ""); const tail = await fileTail(session, safe); return json(response, 200, { path: safe, content: tailTextLines(tail.content, data.lines), truncated: tail.truncated, session: session.id });
      }
      if (request.method === "GET" && suffix === "tasks/capabilities") return json(response, 200, { ...(await taskService(session).capabilities({ refresh: url.searchParams.get("refresh") === "true" })), local_index_error: localTaskIndexError, reconciliation: session.taskReconcileState || null, session: session.id });
      if (request.method === "GET" && suffix === "tasks") return json(response, 200, { ...(await taskService(session).listActive()), session: session.id });
      if (request.method === "GET" && suffix === "tasks/history") return json(response, 200, { ...(taskService(session).history({ status: url.searchParams.get("status") || null, limit: Number(url.searchParams.get("limit") || 50), cursor: url.searchParams.get("cursor") || null })), session: session.id });
      if (request.method === "GET" && suffix === "tasks/storage") return json(response, 200, { ...(await taskService(session).storage({ refresh: url.searchParams.get("refresh") === "true" })), session: session.id });
      if (request.method === "GET" && suffix === "tasks/cleanup-preview") return json(response, 200, { ...(await taskService(session).cleanupPreview({ refresh: url.searchParams.get("refresh") === "true", retentionDays: Number(url.searchParams.get("retention_days") || 30), quotaBytes: Number(url.searchParams.get("quota_bytes") || 2 * 1024 * 1024 * 1024), limit: Number(url.searchParams.get("limit") || 100) })), session: session.id });
      if (request.method === "POST" && suffix === "tasks") return json(response, 202, { ...(await taskService(session).create(await readBody(request))), session: session.id });
      if (request.method === "POST" && suffix === "tasks/maintenance") return json(response, 200, { ...(taskService(session).maintenance()), session: session.id });
      if (request.method === "POST" && suffix === "tasks/reconcile") {
        session.taskReconcileState = { status: "running", started_at: new Date().toISOString() };
        try { const result = await taskService(session).reconcile(); session.taskReconcileState = { status: "completed", completed_at: new Date().toISOString(), ...result }; return json(response, 200, { ...result, session: session.id }); }
        catch (error) { session.taskReconcileState = { status: "failed", completed_at: new Date().toISOString(), error: error.message }; throw error; }
      }
      const taskLogsMatch = suffix.match(/^tasks\/(task-[a-z0-9-]+)\/logs$/i);
      if (taskLogsMatch && request.method === "GET") return json(response, 200, { ...(await taskService(session).readLogs(taskLogsMatch[1], { stream: url.searchParams.get("stream") || "stdout", offset: Number(url.searchParams.get("offset") || 0), maxBytes: Number(url.searchParams.get("max_bytes") || 65536) })), session: session.id });
      const taskMatch = suffix.match(/^tasks\/(task-[a-z0-9-]+)$/i);
      if (taskMatch && request.method === "GET") return json(response, 200, { ...(await taskService(session).get(taskMatch[1])), session: session.id });
      const taskCancelMatch = suffix.match(/^tasks\/(task-[a-z0-9-]+)\/cancel$/i);
      if (taskCancelMatch && request.method === "POST") return json(response, 202, { ...(await taskService(session).cancel(taskCancelMatch[1])), session: session.id });
      const taskPinMatch = suffix.match(/^tasks\/(task-[a-z0-9-]+)\/(pin|unpin)$/i);
      if (taskPinMatch && request.method === "POST") return json(response, 200, { ...(await taskService(session)[taskPinMatch[2].toLowerCase()](taskPinMatch[1])), session: session.id });
      const taskDeleteMatch = suffix.match(/^tasks\/(task-[a-z0-9-]+)\/delete-record$/i);
      if (taskDeleteMatch && request.method === "POST") return json(response, 200, { ...(await taskService(session).deleteRecord(taskDeleteMatch[1], await readBody(request))), session: session.id });
    }
    if (request.method === "POST" && url.pathname === "/internal/v1/sessions") {
      const data = await readBody(request);
      data.host = String(data.host || "").trim();
      data.username = String(data.username || "").trim();
      data.port = Number(data.port || 22);
      const useSaved = data.use_saved_password === true;
      const remember = data.remember_password === true;
      if (useSaved && typeof data.password === "string" && data.password.length > 0) return json(response, 400, { error: "either type the password or use the saved one, not both" });
      if ((useSaved || remember) && (data.auth_method || "password") !== "password") return json(response, 400, { error: "saved passwords apply to password authentication only" });
      const targetKey = bindingKey(data.host, data.port, data.username);
      if (useSaved && connectingKeys.has(targetKey)) return json(response, 409, { error: "a connection to this host is already in progress", code: "connect_in_progress" });
      if (useSaved) {
        const duplicateLive = [...sessions.values()].find((existing) => existing.host === data.host && existing.port === data.port && existing.username === data.username);
        if (duplicateLive) return json(response, 409, { error: "this host already has a live session", code: "session_exists" });
      }
      let password = typeof data.password === "string" ? data.password : "";
      let connection;
      if (useSaved) connectingKeys.add(targetKey);
      try {
        if (useSaved) {
          try { password = await credentialVault.getPassword(targetKey); }
          catch (error) { return json(response, Number(error?.status_code) || 422, { error: error.message, code: error?.code || "credential_error", key: targetKey }); }
          connection = await connectSsh({ ...data, password });
        } else {
          connection = await connectSsh({ ...data, password });
        }
        if (useSaved) { try { await credentialVault.touchLastUsed(targetKey); } catch {} }
        try {
          if (remember && password) await credentialVault.put({ host: data.host, port: data.port, username: data.username, authMethod: "password", password, fingerprint: connection.fingerprint });
        } catch (vaultError) {
          process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), event: "credential_save_failed", key: targetKey, message: vaultError?.message || String(vaultError) })}\n`);
        }
        const firstTerminalId = id("term");
        const session = { id: id("session"), client: connection.client, host: data.host, port: Number(data.port || 22), username: data.username, fingerprint: connection.fingerprint, jobs: new Map(), terminals: new Map([[firstTerminalId, { terminal_id: firstTerminalId, index: 1, busy: false, current_job_id: null, jobs: [] }]]), agentEnabled: false, controlGrantId: null, controlGrantExpiresAt: null, agentRenewTimer: null, proxyEpoch: 0, proxyClosingCount: 0 };
        const authorization = await control.authorize(sessionBinding(session));
        session.agentEnabled = Boolean(authorization.authorized && agentGrantScopes.every((scope) => authorization.grant?.scopes?.includes(scope)));
        session.controlGrantId = session.agentEnabled ? authorization.grant.grant_id : null;
        session.controlGrantExpiresAt = session.agentEnabled ? authorization.grant.exp : null;
        sessions.set(session.id, session);
        startAgentGrantRenewal(session);
        scheduleTaskReconcile(session);
        session.client.once("close", () => {
          if (sessions.has(session.id)) closeSession(session, false).catch(() => {});
        });
        const recoveryToken = issueSessionRecovery(session, request.headers.cookie);
        return json(response, 201, { ...sessionInfo(session), status: await collectStatusCached(session) }, { "set-cookie": recoveryCookie(recoveryToken) });
      } catch (error) {
        try { connection.client.end(); } catch {}
        throw error;
      } finally { if (useSaved) connectingKeys.delete(targetKey); }
    }
    const match = url.pathname.match(/^\/internal\/v1\/sessions\/([^/]+)(?:\/(.*))?$/);
    if (match) {
      if (request.method === "DELETE" && !match[2]) {
        const existing = sessions.get(match[1]);
        if (existing && !publicSessionMutationAllowed(existing, request)) return json(response, 403, { error: "browser recovery cookie required for this session" });
        if (existing) await closeSession(existing);
        // Keep the browser recovery cookie while any other session from the same
        // browser token is still alive; only clear it when none remain.
        const remaining = recoverSessions(sessions, request.headers.cookie);
        return json(response, 200, { closed: Boolean(existing) }, ...(remaining.length ? [] : [{ "set-cookie": clearRecoveryCookie() }]));
      }
      const session = getSession(match[1]); const suffix = match[2] || "";
      if (request.method === "GET" && suffix === "status") return json(response, 200, { ...(await collectStatusCached(session, { fresh: url.searchParams.get("fresh") === "1" })) });
      if (request.method === "GET" && suffix === "terminals") return json(response, 200, { terminals: [...session.terminals.values()].map((terminal) => ({ ...terminal, jobs: terminal.jobs.map((job) => jobInfo(job, { includeEvents: !job.finishedAt })) })) });
      if (request.method === "GET" && suffix === "proxy") return json(response, 200, proxyInfo(session));
      if (request.method === "POST" && suffix === "proxy") { const proxy = await ensureProxy(session); return json(response, 201, { ...proxyInfo(session), proxy: { host: proxy.host, port: proxy.port, scheme: "socks5h" } }); }
      if (request.method === "DELETE" && suffix === "proxy") { await closeProxy(session); return json(response, 200, proxyInfo(session)); }
      if (request.method === "GET" && suffix === "transfers") return json(response, 200, { transfers: transferStore ? await transferStore.listForSession(session) : [] });
      const transferMatch = suffix.match(/^transfers\/([^/]+)$/);
      if (transferMatch && request.method === "DELETE") return json(response, 200, transferStore ? await transferStore.discardForSession(transferMatch[1], session) : { discarded: true });
      if (request.method === "POST" && suffix === "terminals") return json(response, 201, createTerminal(session, () => id("term")));
      if (request.method === "GET" && suffix === "files") return json(response, 200, await fileList(session, url.searchParams.get("path") || "."));
      if (request.method === "GET" && suffix === "files/preview") return json(response, 200, await filePreview(session, url.searchParams.get("path") || ""));
      if (request.method === "GET" && suffix === "files/media") return await fileMedia(session, url.searchParams.get("path") || "", response);
      if (request.method === "GET" && suffix === "files/download") return await fileDownload(session, url.searchParams.get("path") || "", request, response);
      if (request.method === "GET" && suffix.startsWith("jobs/") && suffix.endsWith("/events")) {
        const job = session.jobs.get(suffix.split("/")[1]); if (!job) throw new Error("unknown job"); return streamJobEvents(request, response, job);
      }
      if (request.method === "GET" && suffix.startsWith("jobs/")) { const job = session.jobs.get(suffix.split("/")[1]); if (!job) throw new Error("unknown job"); return json(response, 200, jobInfo(job)); }
      if (request.method === "POST" && suffix === "commands") { const data = await readBody(request); const result = startJob(session, data); return json(response, 202, result); }
      if (request.method === "POST" && suffix === "agent") {
        if (!publicSessionMutationAllowed(session, request)) return json(response, 403, { error: "browser recovery cookie required for this session" });
        const data = await readBody(request);
        if (typeof data.enabled !== "boolean") throw new Error("agent enabled must be a boolean");
        if (data.enabled) {
          const existing = await control.authorize(sessionBinding(session));
          let grant = existing.authorized && agentGrantScopes.every((scope) => existing.grant?.scopes?.includes(scope)) ? existing.grant : null;
          if (!grant && session.controlGrantId) { try { grant = await control.renew(session.controlGrantId, sessionBinding(session), AGENT_GRANT_TTL_SECONDS); } catch {} }
          if (!grant || !agentGrantScopes.every((scope) => grant.scopes?.includes(scope))) grant = await control.grant(sessionBinding(session), agentGrantScopes, AGENT_GRANT_TTL_SECONDS);
          applyAgentGrant(session, grant);
        } else {
          await revokeAgentGrant(session, { force: true });
        }
        return json(response, 200, { enabled: session.agentEnabled, session: session.id });
      }
      if (request.method === "POST" && suffix === "logs") {
        const data = await readBody(request); const safe = safeRelative(data.path || ""); const tail = await fileTail(session, safe); return json(response, 200, { path: safe, content: tailTextLines(tail.content, data.lines), truncated: tail.truncated });
      }
      if (request.method === "PUT" && suffix === "files/content") { const data = await readBody(request, 2 * 1024 * 1024); return json(response, 200, await fileWrite(session, data.path, data.content)); }
      if (request.method === "PUT" && suffix === "files/upload") return json(response, 201, await fileUpload(session, url.searchParams.get("path") || "", request, url.searchParams));
      if (request.method === "POST" && suffix === "files/mkdir") { const data = await readBody(request); const safe = safeRelative(data.path); const { sftp } = await sftpCall(session, "mkdir", safe); closeSftp(sftp); return json(response, 201, { path: safe, created: true }); }
      if (request.method === "POST" && suffix === "files/rename") { const data = await readBody(request); const from = safeRelative(data.from); const to = safeRelative(data.to); const { sftp } = await sftpCall(session, "rename", from, to); closeSftp(sftp); return json(response, 200, { from, to, renamed: true }); }
      if (request.method === "DELETE" && suffix === "files") return json(response, 200, await fileDelete(session, url.searchParams.get("path") || ""));
      if (request.method === "DELETE" && suffix.startsWith("jobs/")) { const job = session.jobs.get(suffix.split("/")[1]); if (!job) throw new Error("unknown job"); cancelJob(job); return json(response, 202, { cancelled: true, job_id: job.id }); }
    }
    return json(response, 404, { error: "not found" });
  } catch (error) {
    if (response.headersSent) { response.destroy(); return; }
    if (error.trustRequired) return json(response, 409, { error: error.message, trust_required: true, ...error.trustRequired });
    return json(response, Number(error?.status_code) || 400, { error: error instanceof Error ? error.message : "session-daemon error", ...(error?.code ? { code: error.code } : {}) });
  }
});

// Transfers stream for hours: kill Node's default 5-minute requestTimeout and
// rely on the per-transfer 60s no-progress stall guards instead.
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.listen(port, "127.0.0.1", () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  process.stdout.write(`${JSON.stringify({ ok: true, mode: "ssh-session-daemon", url: base })}\n`);
  // Bootstrap URL: carries the cockpit token once; the browser stores it and keeps
  // working across restarts (the token file persists). One human-readable line.
  const bootstrapUrl = `${base}/?token=${cockpitToken}`;
  process.stdout.write(`cockpit bootstrap (open once per browser): ${bootstrapUrl}\n`);
  // Interactive console = a human at the keyboard: open the bootstrap URL for them so
  // first-run needs no copy/paste at all. Piped starts (WMI, agent sandboxes) stay
  // silent — an agent restart must never pop a browser window.
  const openCockpit = options["open-cockpit"] !== undefined
    ? !["0", "false", "no"].includes(String(options["open-cockpit"]).toLowerCase())
    : Boolean(process.stdout.isTTY);
  if (openCockpit) {
    try {
      const opener = process.platform === "win32" ? [path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe"), bootstrapUrl]
        : process.platform === "darwin" ? ["open", bootstrapUrl]
        : ["xdg-open", bootstrapUrl];
      const child = spawn(opener[0], opener.slice(1), { stdio: "ignore", detached: true });
      // A missing opener binary surfaces as an async "error" event, not a sync throw;
      // without this handler first-run on a headless box would crash the bridge.
      child.on("error", () => {});
      child.unref();
    } catch {}
  }
});
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.all([...sessions.values()].map((session) => closeSession(session)));
  server.close(() => { try { localTaskIndex?.close(); } catch {} process.exit(0); });
  server.closeAllConnections?.();
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
