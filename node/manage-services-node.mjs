#!/usr/bin/env node
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeDir = path.join(root, "node");
const args = process.argv.slice(2);
const action = args[0] || "Status";
const selectedRaw = String(args[1] || "All");
const values = Object.fromEntries(args.slice(2).reduce((all, item, index, source) => item.startsWith("--") ? all.concat([[item.slice(2), source[index + 1]]]) : all, []));
const dataDir = path.resolve(values["data-dir"] || path.join(root, "node-data"));
const persistentTaskArgs = values["persistent-tasks"] ? ["--persistent-tasks", String(values["persistent-tasks"])] : [];
const remoteTaskDeletionArgs = values["remote-task-deletion"] ? ["--remote-task-deletion", String(values["remote-task-deletion"])] : [];
const sshKeyAuthArgs = values["enable-ssh-key-auth"] !== undefined ? ["--enable-ssh-key-auth", ...(String(values["enable-ssh-key-auth"]).startsWith("--") ? [] : [String(values["enable-ssh-key-auth"])])] : args.includes("--enable-ssh-key-auth") ? ["--enable-ssh-key-auth"] : [];
// sessiond's stdio is always piped here, so it cannot sense a human console itself:
// when THIS manage process is interactive (start-services.cmd, manual cmd runs) pass
// --open-cockpit explicitly so first-run bootstrap opens the browser. WMI/headless
// starts have no TTY and stay silent. Override: --open-cockpit 0|1.
const openCockpitArgs = values["open-cockpit"] !== undefined ? ["--open-cockpit", String(values["open-cockpit"])] : process.stdout.isTTY ? ["--open-cockpit", "1"] : [];
const config = { Server: { script: "sessiond.mjs", port: Number(values["port"] || 8877), extra: ["--data-dir", dataDir, ...persistentTaskArgs, ...remoteTaskDeletionArgs, ...sshKeyAuthArgs, ...openCockpitArgs] } };
// Unknown actions must error, not fall into the restart branch: a typo like
// `manage bogus-service` (service arg defaulting to All) used to silently stop+start
// the live service. Guard runs before any side effects (no mkdir on typos).
const knownActions = ["status", "start", "stop", "restart", "token"];
if (!knownActions.includes(action.toLowerCase())) { console.error(`unknown action: ${action} (known: ${knownActions.join(", ")})`); process.exit(2); }
// Like --browser, an --open-cockpit value must be a plain literal: a missing-value
// flag before another option swallows that option's name as its value (e.g.
// `--open-cockpit --data-dir X`), and sessiond then parses BOTH words as boolean
// flags — enabling headless auto-open and overwriting data-dir with "true".
if (args.includes("--open-cockpit") && values["open-cockpit"] !== undefined && !/^(0|1|true|false|yes|no)$/i.test(String(values["open-cockpit"]))) {
  console.error("--open-cockpit expects an explicit 0 or 1 (e.g. --open-cockpit 1)");
  process.exit(2);
}
await fs.mkdir(dataDir, { recursive: true });
// `Token rotate|open|status` manages node-data/cockpit.token (the cockpit bootstrap
// secret). The value is never printed — sessiond picks up a rotation via the file's
// mtime, so no restart is needed.
if (action.toLowerCase() === "token") {
  const tokenPath = path.join(dataDir, "cockpit.token");
  const subcommand = (args[1] && !args[1].startsWith("--") ? args[1] : "status").toLowerCase();
  if (subcommand === "rotate") {
    const tokenTmp = `${tokenPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(tokenTmp, crypto.randomBytes(32).toString("base64url"), { encoding: "utf8", mode: 0o600 });
    await fs.rename(tokenTmp, tokenPath).catch(async (error) => { try { await fs.unlink(tokenTmp); } catch {} throw error; });
    console.log("cockpit token rotated (value never printed).");
    console.log("browsers must re-bootstrap: run `Token open`, or paste the new node-data/cockpit.token contents in the cockpit prompt");
    console.log(`token file: ${tokenPath}`);
  } else if (subcommand === "open") {
    // `--browser chrome|msedge|firefox|...` pops the tab in a SPECIFIC browser (via
    // cmd start's registered-app resolution) — the default browser is not always the
    // one the user actually uses, and binding is per-browser. The name goes through
    // cmd.exe /c, so it must be a strict app name: any shell metacharacter or
    // flag-shaped value (e.g. a swallowed "--data-dir") is rejected before spawn.
    // Validated first, before any file reads — fail fast on bad arguments.
    const rawBrowser = values["browser"];
    if (args.includes("--browser") && (!rawBrowser || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(rawBrowser)))) {
      console.error("--browser must be a simple app name (e.g. chrome, msedge, firefox)");
      process.exit(2);
    }
    let value;
    try { value = (await fs.readFile(tokenPath, "utf8")).trim(); }
    catch { console.error("cockpit token missing; start the service first"); process.exit(1); }
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(value)) { console.error("cockpit token file invalid; run `Token rotate` or restart the service"); process.exit(1); }
    const port = Number(values["port"] || 8877);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) { console.error("--port must be an integer between 1024 and 65535"); process.exit(2); }
    const base = `http://127.0.0.1:${port}`;
    const url = `${base}/?token=${value}`;
    const browserName = rawBrowser ? String(rawBrowser) : null;
    const opener = browserName
      ? (process.platform === "win32"
          ? [path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"), "/c", "start", "", browserName, url]
          : process.platform === "darwin" ? ["open", "-a", browserName, url]
          : [browserName, url])
      : process.platform === "win32" ? [path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe"), url]
      : process.platform === "darwin" ? ["open", url]
      : ["xdg-open", url];
    const child = spawn(opener[0], opener.slice(1), { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    console.log(browserName ? `cockpit opened in ${browserName} (bootstrap URL not printed)` : "cockpit opened in your default browser (bootstrap URL not printed)");
  } else if (subcommand === "status") {
    try { const stat = await fs.stat(tokenPath); console.log(`cockpit token: present (updated ${stat.mtime.toISOString()})`); }
    catch { console.log("cockpit token: missing (sessiond generates one at next start)"); }
  } else { console.error("unknown token subcommand (known: rotate, open, status)"); process.exit(2); }
  process.exit(0);
}
const services = selectedRaw.toLowerCase() === "all" ? ["Server"] : Object.keys(config).filter((name) => name.toLowerCase() === selectedRaw.toLowerCase());
if (!services.length) { console.error(`unknown service: ${selectedRaw} (known: ${Object.keys(config).join(", ")}, All)`); process.exit(2); }
const file = (name) => path.join(dataDir, `node-${name.toLowerCase()}.pid.json`);
// Serialized size-capped log writer: rotates to `.1` at maxBytes so each stream stays <=16 MiB forever.
function createRotatingLogger(logPath, maxBytes = 8 * 1024 * 1024) {
  let size = 0;
  try { size = fsSync.statSync(logPath).size; } catch {}
  let chain = Promise.resolve();
  return (chunk) => {
    // `.catch` (not a .then rejection slot): a failed write must neither become an
    // unhandled rejection in this console anchor (which would take sessiond down)
    // nor skip the next queued chunk.
    chain = chain.then(async () => {
      if (size + chunk.length > maxBytes) {
        try { await fs.rename(logPath, `${logPath}.1`); size = 0; }
        catch (error) {
          if (error?.code === "ENOENT") size = 0;
          // `.1` or the log is locked (AV scanner, open editor): truncate the active
          // log instead so the disk bound holds even while rename keeps failing.
          else { try { await fs.truncate(logPath, 0); size = 0; } catch {} }
        }
      }
      await fs.appendFile(logPath, chunk);
      size += chunk.length;
    }).catch(() => {});
  };
}
async function read(name) { try { return JSON.parse(await fs.readFile(file(name), "utf8")); } catch { return null; } }
function alive(pid) { if (!pid) return false; try { process.kill(Number(pid), 0); return true; } catch { return false; } }
function healthRequest(name) {
  const item = config[name];
  const keyPath = path.join(dataDir, "sessiond.key");
  let key;
  try { key = fsSync.readFileSync(keyPath).toString("hex"); } catch { return null; }
  return { url: `http://127.0.0.1:${item.port}/internal/v1/health`, headers: { "x-session-key": key } };
}
async function healthy(name) {
  const request = healthRequest(name);
  if (!request) return false;
  try {
    const response = await fetch(request.url, { headers: request.headers, signal: AbortSignal.timeout(1200) });
    return response.ok;
  } catch { return false; }
}
async function waitReady(name, child, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let exited = false;
  const onExit = () => { exited = true; };
  child.once("exit", onExit);
  while (Date.now() < deadline) {
    if (exited) break;
    if (await healthy(name)) {
      // An orphan instance holding the port answers the probe while the new
      // child dies with EADDRINUSE; give the child a moment and re-check.
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (exited) break;
      child.off("exit", onExit); return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  child.off("exit", onExit);
  return false;
}
async function status(name) {
  const record = await read(name);
  if (!record || !alive(record.pid)) { await fs.rm(file(name), { force: true }); return null; }
  if (!(await healthy(name))) return { ...record, stale: true };
  return record;
}
async function start(name) {
  const existing = await status(name);
  if (existing) { console.log(`${name}: already running (PID ${existing.pid})`); return; }
  const item = config[name];
  // Roll oversized logs before attaching streams: stderr grows across runs and
  // would otherwise grow unbounded over months of service restarts.
  for (const streamName of ["stdout", "stderr"]) {
    const logPath = path.join(dataDir, `node-${name.toLowerCase()}.${streamName}.log`);
    try { const stat = await fs.stat(logPath); if (stat.size > 8 * 1024 * 1024) await fs.rename(logPath, `${logPath}.1`); } catch {}
  }
  // Keep piped stdio: the manage process must stay alive as the service's
  // console anchor — a fast-exiting parent takes the spawned child down with it.
  const child = spawn(process.execPath, [path.join(nodeDir, item.script), "--port", String(item.port), ...item.extra], { stdio: ["ignore", "pipe", "pipe"], detached: false });
  const writeStdout = createRotatingLogger(path.join(dataDir, `node-${name.toLowerCase()}.stdout.log`));
  const writeStderr = createRotatingLogger(path.join(dataDir, `node-${name.toLowerCase()}.stderr.log`));
  child.stdout.on("data", writeStdout);
  child.stderr.on("data", writeStderr);
  if (!(await waitReady(name, child))) {
    if (child.exitCode === null) { try { process.kill(child.pid); } catch {} }
    throw new Error(`${name} failed to become ready; see ${path.join(dataDir, `node-${name.toLowerCase()}.stderr.log`)}. If an untracked orphan holds the port, it may have answered the probe while the new child exited (EADDRINUSE); re-run start to hit the port pre-check.`);
  }
  const record = { service: name, pid: child.pid, script_path: item.script, started_at: new Date().toISOString() };
  child.unref();
  await fs.writeFile(file(name), JSON.stringify(record));
  console.log(`${name}: started (PID ${child.pid})`);
}
async function stop(name) {
  const record = await status(name);
  if (!record) { console.log(`${name}: stopped`); return; }
  if (record.stale) throw new Error(`${name} has a stale PID record (PID ${record.pid}); verify the process identity and stop it explicitly`);
  try { process.kill(Number(record.pid)); } catch {}
  const deadline = Date.now() + 5000;
  let exited = false;
  while (Date.now() < deadline) {
    try { process.kill(Number(record.pid), 0); } catch { exited = true; break; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await fs.rm(file(name), { force: true });
  console.log(`${name}: stopped${exited ? "" : " (still shutting down)"}`);
}
if (action.toLowerCase() === "status") for (const name of services) { const record = await status(name); console.log(`${name}: ${!record ? "stopped" : record.stale ? `stale (PID ${record.pid})` : `running (PID ${record.pid})`}`); }
else if (action.toLowerCase() === "start") for (const name of services) await start(name);
else if (action.toLowerCase() === "stop") for (const name of ["Server"].filter((name) => services.includes(name))) await stop(name);
else { for (const name of ["Server"].filter((name) => services.includes(name))) await stop(name); for (const name of services) await start(name); }
