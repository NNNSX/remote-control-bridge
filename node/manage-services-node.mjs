#!/usr/bin/env node
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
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
const config = { Server: { script: "sessiond.mjs", port: Number(values["port"] || 8877), extra: ["--data-dir", dataDir, ...persistentTaskArgs, ...remoteTaskDeletionArgs, ...sshKeyAuthArgs] } };
await fs.mkdir(dataDir, { recursive: true });
const services = selectedRaw.toLowerCase() === "all" ? ["Server"] : Object.keys(config).filter((name) => name.toLowerCase() === selectedRaw.toLowerCase());
if (!services.length) { console.error(`unknown service: ${selectedRaw} (known: ${Object.keys(config).join(", ")}, All)`); process.exit(2); }
const file = (name) => path.join(dataDir, `node-${name.toLowerCase()}.pid.json`);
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
  child.stdout.on("data", (chunk) => fs.appendFile(path.join(dataDir, `node-${name.toLowerCase()}.stdout.log`), chunk).catch(() => {}));
  child.stderr.on("data", (chunk) => fs.appendFile(path.join(dataDir, `node-${name.toLowerCase()}.stderr.log`), chunk).catch(() => {}));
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
