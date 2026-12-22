#!/usr/bin/env node
/**
 * Human-only interactive Terminal Cockpit for Remote Control Bridge.
 *
 * Designed for headless / SSH / mobile-terminal workflows when no desktop
 * browser is available to open http://127.0.0.1:8877.
 *
 * Security invariants:
 * - Strictly requires an interactive human TTY (stdin.isTTY && stdout.isTTY)
 *   for every API operation. Non-TTY callers (AI agent sandboxes, scripts,
 *   pipes) are rejected before reading any key or contacting the bridge.
 * - Never accepts passwords via CLI flags or environment variables; secrets
 *   are read only via hidden raw-mode TTY input and never printed.
 * - Uses the existing internal loopback API (/internal/v1/*) authenticated by
 *   node-data/sessiond.key without weakening any public /api/v1/* guard.
 */

import fs from "node:fs/promises";
import fsSync from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const scriptRealPath = fsSync.realpathSync(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(path.dirname(scriptRealPath), "..");

const BOOLEAN_FLAGS = new Set(["help", "remember", "saved", "no-agent", "agent", "yes"]);
const FORBIDDEN_FLAGS = new Set(["password", "pass", "passwd", "p"]);

export function formatCipherLabel(cipher) {
  if (cipher === "windows-dpapi-current-user") return "Windows DPAPI";
  if (cipher === "linux-aes256gcm-local-key") return "Linux AES-256-GCM";
  if (cipher === "macos-aes256gcm-local-key") return "macOS AES-256-GCM";
  return cipher ? String(cipher) : "未启用";
}

export function formatUptime(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) return "未知";
  const d = Math.floor(n / 86400);
  const h = Math.floor((n % 86400) / 3600);
  const m = Math.floor((n % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function formatGiB(kib) {
  const n = Number(kib);
  if (!Number.isFinite(n)) return "?";
  return `${(n / (1024 * 1024)).toFixed(1)} GiB`;
}

export function parseTarget(spec) {
  const raw = String(spec || "").trim();
  if (!raw) return null;
  const at = raw.lastIndexOf("@");
  if (at <= 0 || at === raw.length - 1) return null;
  const username = raw.slice(0, at).trim();
  const hostPort = raw.slice(at + 1).trim();
  let host = hostPort;
  let port = 22;
  const colon = hostPort.lastIndexOf(":");
  if (colon > 0 && hostPort.indexOf(":") === colon) {
    host = hostPort.slice(0, colon).trim();
    const parsedPort = Number(hostPort.slice(colon + 1).trim());
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
    port = parsedPort;
  }
  if (!username || !host) return null;
  return { username, host, port };
}

export function credentialKey(host, port, username) {
  return `${String(host).trim()}|${Number(port || 22)}|${String(username).trim()}`;
}

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") { flags.help = true; continue; }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq > 0 ? token.slice(2, eq) : token.slice(2);
      if (FORBIDDEN_FLAGS.has(name)) {
        const err = new Error("为了安全，密码不能通过命令行参数传入，请去掉该参数并在交互终端中隐蔽输入。");
        err.code = "forbidden_password_arg";
        throw err;
      }
      if (eq > 0) {
        flags[name] = token.slice(eq + 1);
      } else if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          const err = new Error(`参数 --${name} 缺少取值`);
          err.code = "usage";
          throw err;
        }
        flags[name] = next;
        i += 1;
      }
      continue;
    }
    if (token === "-p") {
      const err = new Error("为了安全，密码不能通过命令行参数传入；如需指定端口请用 user@host:port。");
      err.code = "forbidden_password_arg";
      throw err;
    }
    positionals.push(token);
  }
  return { command: (positionals[0] || "menu").toLowerCase(), args: positionals.slice(1), flags };
}

export function resolveSessionQuery(sessions, query) {
  const q = String(query || "").trim();
  if (!q) return { error: "请指定会话编号、前缀或主机地址" };
  if (/^\d+$/.test(q)) {
    const idx = Number(q) - 1;
    if (idx >= 0 && idx < sessions.length) return { item: sessions[idx] };
    return { error: `会话编号超出范围：${q}` };
  }
  const exact = sessions.filter((s) =>
    s.session === q
    || s.host === q
    || `${s.username}@${s.host}` === q
    || `${s.username}@${s.host}:${s.port}` === q
  );
  if (exact.length === 1) return { item: exact[0] };
  if (exact.length > 1) return { error: `匹配到多个会话（${q}），请改用编号或更具体的 user@host / session 前缀` };
  const prefixed = sessions.filter((s) =>
    s.session.startsWith(q)
    || s.session.replace(/^session-/, "").startsWith(q)
  );
  if (prefixed.length === 1) return { item: prefixed[0] };
  if (prefixed.length > 1) return { error: `会话前缀不唯一：${q}` };
  return { error: `未找到匹配的活跃会话：${q}` };
}

export function resolveCredentialQuery(creds, query) {
  const q = String(query || "").trim();
  if (!q) return { error: "请指定已保存主机编号或 user@host" };
  if (/^\d+$/.test(q)) {
    const idx = Number(q) - 1;
    if (idx >= 0 && idx < creds.length) return { item: creds[idx] };
    return { error: `编号超出范围：${q}` };
  }
  const matches = creds.filter((c) =>
    c.key === q
    || c.host === q
    || `${c.username}@${c.host}` === q
    || `${c.username}@${c.host}:${c.port}` === q
  );
  if (matches.length === 1) return { item: matches[0] };
  if (matches.length > 1) return { error: `匹配到多个已保存主机（${q}），请用完整 user@host:port 或编号` };
  return { error: `未找到已保存的主机凭据：${q}` };
}

function usageText() {
  return `Remote Control Bridge · 终端驾驶舱（仅限人类交互终端使用）

用法:
  rcb                                   进入交互式终端菜单（推荐）
  rcb ls | list                         列出活跃会话与已保存主机
  rcb connect [user@host[:port]]        连接主机（交互隐蔽输入密码，支持 TOFU 指纹确认）
              [--saved]                 直接使用已保存加密密码连接
              [--remember]              连接成功后保存加密密码
              [--no-agent]              连接后不自动启用 Agent 授权
  rcb reconnect [target|all]            一键重连已保存的离线主机（默认重连全部）
                [--no-agent]            重连后不自动启用 Agent 授权
  rcb agent <target> on|off             开启或关闭指定会话的 Agent 授权
  rcb status [target]                   查看远端主机 CPU / 内存 / 磁盘 / GPU 状态
  rcb disconnect <target|all>           断开指定会话或全部会话
  rcb forget <target>                   删除已保存的加密密码
  rcb approve [6位核对码]               批准浏览器的本机授权绑定请求
  rcb deny                              拒绝当前等待中的浏览器绑定请求

全局选项:
  --port <n>                            远程桥端口（默认 8877）
  --data-dir <dir>                      数据目录（默认 <skill-root>/node-data）
  -h, --help                            显示帮助

安全说明:
  本工具强制要求真实交互终端 (TTY)，严禁 AI Agent 或非交互脚本调用；
  不支持 --password 参数，密码仅通过无回显终端输入。`;
}

function requireInteractiveTty() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("Error: cockpit-cli requires an interactive human terminal (TTY). Agents and non-interactive scripts must never invoke this tool.");
    process.exit(2);
  }
}

async function promptLine(label, { defaultValue = "" } = {}) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let aborted = false;
  const onSigint = () => { aborted = true; rl.close(); };
  rl.once("SIGINT", onSigint);
  try {
    const suffix = defaultValue ? ` [${defaultValue}]` : "";
    const answer = await rl.question(`${label}${suffix}: `);
    const trimmed = answer.trim();
    return trimmed === "" ? defaultValue : trimmed;
  } catch (error) {
    if (aborted || error?.code === "ABORT_ERR") {
      const err = new Error("已取消");
      err.code = "user_cancelled";
      throw err;
    }
    throw error;
  } finally {
    rl.removeListener("SIGINT", onSigint);
    rl.close();
  }
}

async function promptYesNo(label, defaultYes = false) {
  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  const answer = (await promptLine(`${label} ${hint}`)).toLowerCase();
  if (!answer) return defaultYes;
  return answer === "y" || answer === "yes";
}

function promptSecret(label) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(`${label}: `);
    const chars = [];
    let escapeSeq = false;
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    const cleanup = () => {
      stdin.removeListener("data", onData);
      try { stdin.setRawMode(wasRaw); } catch {}
      stdin.pause();
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        if (escapeSeq) {
          if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "~") escapeSeq = false;
          continue;
        }
        if (ch === "\x1b") { escapeSeq = true; continue; }
        if (ch === "\x03") {
          cleanup();
          stdout.write("^C\n");
          const err = new Error("已取消");
          err.code = "user_cancelled";
          return reject(err);
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          stdout.write("\n");
          return resolve(chars.join(""));
        }
        if (ch === "\x04") {
          cleanup();
          stdout.write("\n");
          if (chars.length > 0) return resolve(chars.join(""));
          const err = new Error("已取消");
          err.code = "user_cancelled";
          return reject(err);
        }
        if (ch === "\x7f" || ch === "\x08") {
          if (chars.length > 0) {
            chars.pop();
            stdout.write("\b \b");
          }
          continue;
        }
        if (ch < " ") continue;
        chars.push(ch);
        stdout.write("*");
      }
    };

    stdin.on("data", onData);
  });
}

function createInternalClient({ port, dataDir }) {
  const authority = `127.0.0.1:${port}`;
  let cachedKeyHex = null;

  async function loadKeyHex() {
    if (cachedKeyHex) return cachedKeyHex;
    const keyPath = path.join(dataDir, "sessiond.key");
    let raw;
    try { raw = await fs.readFile(keyPath); }
    catch (error) {
      if (error?.code === "ENOENT") {
        throw new Error(`未找到服务密钥文件（请确认本地远程桥服务已启动，且 --data-dir 正确：${dataDir}）`);
      }
      throw new Error(`无法读取服务密钥：${error?.message || error}`);
    }
    if (raw.length !== 32) throw new Error("服务密钥长度无效（期望 32 字节）");
    cachedKeyHex = raw.toString("hex");
    return cachedKeyHex;
  }

  async function request(method, pathname, body = undefined, { timeoutMs = 100000 } = {}) {
    const keyHex = await loadKeyHex();
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        method,
        path: pathname,
        family: 4,
        timeout: timeoutMs,
        headers: {
          host: authority,
          "x-session-key": keyHex,
          ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
        },
      }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
          const status = res.statusCode || 0;
          if (status >= 200 && status < 300) return resolve({ status, data: parsed });
          const err = new Error(parsed?.error || `HTTP ${status}`);
          err.status = status;
          err.payload = parsed;
          reject(err);
        });
      });
      req.on("timeout", () => { req.destroy(new Error("请求本地远程桥超时")); });
      req.on("error", (error) => {
        if (error?.code === "ECONNREFUSED") {
          return reject(new Error(`无法连接本地远程桥 127.0.0.1:${port}，请先确认服务已启动`));
        }
        reject(error);
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function fetchState() {
    const [{ data: health }, { data: credRes }] = await Promise.all([
      request("GET", "/internal/v1/health", undefined, { timeoutMs: 8000 }),
      request("GET", "/internal/v1/credentials", undefined, { timeoutMs: 8000 }),
    ]);
    let sessions = [];
    let partialSessions = false;
    try {
      const { data } = await request("GET", "/internal/v1/sessions", undefined, { timeoutMs: 8000 });
      sessions = Array.isArray(data?.sessions) ? data.sessions : [];
    } catch (error) {
      if (error?.status === 404) {
        // Graceful fallback when running against a pre-restart sessiond process.
        partialSessions = true;
        try {
          const { data } = await request("GET", "/internal/v1/agent/sessions", undefined, { timeoutMs: 8000 });
          sessions = Array.isArray(data?.sessions) ? data.sessions : [];
        } catch (agentErr) {
          if (agentErr?.status !== 403) throw agentErr;
          sessions = [];
        }
      } else {
        throw error;
      }
    }
    let pendingPair = null;
    try {
      const { data } = await request("GET", "/internal/v1/cockpit/pair/pending", undefined, { timeoutMs: 5000 });
      pendingPair = data?.pending || null;
    } catch {}
    const credentials = Array.isArray(credRes?.credentials) ? credRes.credentials : [];
    const liveKeys = new Set(sessions.map((s) => credentialKey(s.host, s.port, s.username)));
    const offlineCredentials = credentials.filter((c) => !liveKeys.has(c.key));
    return { health, sessions, credentials, offlineCredentials, partialSessions, pendingPair };
  }

  return { request, fetchState };
}

function formatLocalTime(iso) {
  if (!iso) return "从未";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function printSummary(state, port) {
  const h = state.health || {};
  console.log("");
  console.log("============================================================");
  console.log(` Remote Control Bridge · 终端驾驶舱 (127.0.0.1:${port})`);
  console.log(` 服务: 在线 | 会话数: ${h.sessions ?? state.sessions.length} | 凭据库: ${h.credential_vault_enabled ? formatCipherLabel(h.credential_vault_cipher) : "未启用"}`);
  console.log("============================================================");
  console.log("");
  console.log("[活跃会话]");
  if (!state.sessions.length) {
    console.log("  (当前无活跃会话)");
  } else {
    state.sessions.forEach((s, i) => {
      const agentTag = s.agent_enabled ? "Agent: 开启" : "Agent: 关闭";
      const shortId = String(s.session || "").slice(0, 16);
      console.log(`  ${i + 1}) ${s.username}@${s.host}:${s.port}  [${agentTag}]  (${shortId})`);
    });
  }
  if (state.partialSessions && Number(h.sessions || 0) > state.sessions.length) {
    console.log(`  (注: 另有 ${Number(h.sessions) - state.sessions.length} 个未开启 Agent 的会话，服务下次重启后将完整显示)`);
  }
  console.log("");
  console.log("[已保存密码（离线，可一键重连）]");
  if (!state.offlineCredentials.length) {
    console.log(state.credentials.length ? "  (已保存主机均已在线)" : "  (暂无已保存的主机密码)");
  } else {
    state.offlineCredentials.forEach((c, i) => {
      console.log(`  ${i + 1}) ${c.username}@${c.host}:${c.port}  (上次使用: ${formatLocalTime(c.last_used_at)})`);
    });
  }
  if (state.pendingPair) {
    console.log(`! 有待批准的浏览器授权请求：核对码 ${state.pendingPair.code}（按 [p] 或运行 rcb approve 立即批准）`);
    console.log("");
  }
}

function printHostStatus(data) {
  if (!data) return;
  const cpu = data.cpu || {};
  const mem = data.memory || {};
  const disk = data.root_disk || {};
  const gpus = Array.isArray(data.gpus) ? data.gpus : [];
  const procs = Array.isArray(data.gpu_processes) ? data.gpu_processes : [];
  console.log(`--- 主机状态: ${data.username || ""}@${data.host || ""}:${data.port || 22} (${data.hostname || "未知"}) ---`);
  console.log(`  在线时间: ${formatUptime(data.uptime_seconds)} | 负载: ${data.load_average || "未知"} | 主目录: ${data.workdir || "?"}`);
  console.log(`  CPU: ${cpu.usage_percent ?? "?"}% (${cpu.cores ?? "?"} 核) | 内存: ${mem.used_percent ?? "?"}% (${formatGiB(mem.used_kib)} / ${formatGiB(mem.total_kib)}) | 根分区: ${disk.used_percent ?? "?"}%`);
  if (!gpus.length) {
    console.log("  GPU: 未检测到 NVIDIA GPU");
    return;
  }
  console.log(`  GPU (${gpus.length} 张):`);
  for (const gpu of gpus) {
    const gpuProcs = procs.filter((p) => Number(p.gpu_index) === Number(gpu.index));
    console.log(`    GPU ${gpu.index}  ${gpu.name} | ${gpu.temperature_c ?? "?"}°C | Util ${gpu.utilization_percent ?? "?"}% | Mem ${gpu.memory_used_mib ?? "?"}/${gpu.memory_total_mib ?? "?"} MiB | ${gpuProcs.length} 进程`);
    for (const proc of gpuProcs.slice(0, 3)) {
      const cmd = String(proc.args || proc.process_name || "").slice(0, 64);
      console.log(`      └─ ${proc.user || "?"} PID ${proc.pid ?? "?"} (${proc.used_memory_mib ?? "?"} MiB): ${cmd}`);
    }
  }
}

async function openSessionWithTofu(client, payload, { enableAgent = true } = {}) {
  const submit = async () => {
    try {
      return await client.request("POST", "/internal/v1/sessions", payload, { timeoutMs: 100000 });
    } catch (error) {
      const trust = error?.payload;
      if (error?.status === 409 && trust?.trust_required) {
        console.log("");
        console.log("! 首次连接，必须核验服务器主机指纹：");
        console.log(`  主机: ${trust.host}:${trust.port}`);
        console.log(`  算法: ${trust.keyType || trust.key_type || "unknown"}`);
        console.log(`  指纹: ${trust.fingerprint}`);
        const ok = await promptYesNo("确认信任该主机指纹并继续连接？", false);
        if (!ok) throw new Error("已取消主机指纹信任，未建立连接。");
        await client.request("POST", "/internal/v1/host-keys/trust", { token: trust.token }, { timeoutMs: 15000 });
        console.log("已信任主机指纹，正在重新建立连接…");
        return await client.request("POST", "/internal/v1/sessions", payload, { timeoutMs: 100000 });
      }
      throw error;
    }
  };

  const { data } = await submit();
  let agentEnabled = Boolean(data?.agent_enabled);
  if (enableAgent !== agentEnabled && data?.session) {
    try {
      const { data: agentRes } = await client.request("POST", `/internal/v1/sessions/${encodeURIComponent(data.session)}/agent`, { enabled: enableAgent }, { timeoutMs: 15000 });
      agentEnabled = Boolean(agentRes?.enabled);
    } catch (agentErr) {
      console.error(`! SSH 已连接，但同步 Agent 授权状态失败：${agentErr.message}`);
    }
  }
  return { ...data, agent_enabled: agentEnabled };
}

async function actionConnect(client, state, { targetArg = null, useSavedFlag = false, rememberFlag = false, enableAgent = true } = {}) {
  let host; let port = 22; let username;
  if (targetArg) {
    const parsed = parseTarget(targetArg);
    if (!parsed) throw new Error(`主机格式无效：${targetArg}（应为 user@host 或 user@host:port）`);
    ({ host, port, username } = parsed);
  } else {
    host = await promptLine("主机地址 (IP/域名)");
    if (!host) throw new Error("主机地址不能为空");
    const portStr = await promptLine("端口", { defaultValue: "22" });
    port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`端口无效：${portStr}`);
    username = await promptLine("用户名");
    if (!username) throw new Error("用户名不能为空");
  }

  const key = credentialKey(host, port, username);
  const existingLive = state.sessions.find((s) => credentialKey(s.host, s.port, s.username) === key);
  if (existingLive) {
    console.log(`该主机已有活跃会话：${existingLive.username}@${existingLive.host}:${existingLive.port} (${existingLive.session})`);
    return;
  }

  const hasSaved = state.credentials.some((c) => c.key === key);
  let useSaved = false;
  if (useSavedFlag) {
    if (!hasSaved) throw new Error(`尚未保存 ${username}@${host}:${port} 的加密密码，请去掉 --saved 手动输入`);
    useSaved = true;
  } else if (hasSaved) {
    useSaved = await promptYesNo(`检测到 ${username}@${host}:${port} 已保存加密密码，直接使用？`, true);
  }

  const payload = { protocol: "ssh", host, port, username, auth_method: "password" };
  if (useSaved) {
    payload.use_saved_password = true;
    payload.remember_password = false;
  } else {
    const password = await promptSecret(`密码 (${username}@${host}:${port}，输入显示为 *)`);
    if (!password) throw new Error("密码不能为空");
    payload.password = password;
    if (state.health?.credential_vault_enabled) {
      payload.remember_password = rememberFlag || await promptYesNo(`记住密码（${formatCipherLabel(state.health.credential_vault_cipher)} 本机加密）？`, false);
    } else {
      payload.remember_password = false;
    }
  }

  const shouldEnableAgent = targetArg ? enableAgent : await promptYesNo("连接后立即开启 Agent 授权？", true);
  console.log(`正在连接 ${username}@${host}:${port}…`);
  const result = await openSessionWithTofu(client, payload, { enableAgent: shouldEnableAgent });
  console.log(`✓ 已连接 ${result.username}@${result.host}:${result.port}  [${result.agent_enabled ? "Agent: 开启" : "Agent: 关闭"}]  (${result.session})`);
  if (payload.remember_password) console.log("✓ 密码已加密保存到本机凭据库。");
  if (result.status) printHostStatus(result.status);
}

async function actionReconnect(client, state, { query = null, all = false, enableAgent = true } = {}) {
  const offline = state.offlineCredentials;
  if (!offline.length) {
    console.log(state.credentials.length ? "所有已保存密码的主机均已在线，无需重连。" : "当前没有已保存的主机密码，请先用 connect 连接并勾选记住密码。");
    return;
  }

  let targets = [];
  if (all || String(query || "").toLowerCase() === "all") {
    targets = offline;
  } else if (query) {
    const resolved = resolveCredentialQuery(offline, query);
    if (resolved.error) throw new Error(resolved.error);
    targets = [resolved.item];
  } else if (offline.length === 1) {
    targets = [offline[0]];
  } else {
    const pick = await promptLine("输入要重连的离线主机编号、user@host 或 all", { defaultValue: "all" });
    if (pick.toLowerCase() === "all") targets = offline;
    else {
      const resolved = resolveCredentialQuery(offline, pick);
      if (resolved.error) throw new Error(resolved.error);
      targets = [resolved.item];
    }
  }

  let okCount = 0;
  for (const cred of targets) {
    console.log(`正在重连 ${cred.username}@${cred.host}:${cred.port}…`);
    try {
      const result = await openSessionWithTofu(client, {
        protocol: "ssh",
        host: cred.host,
        port: Number(cred.port || 22),
        username: cred.username,
        auth_method: "password",
        use_saved_password: true,
        remember_password: false,
      }, { enableAgent });
      okCount += 1;
      console.log(`✓ 已重连 ${result.username}@${result.host}:${result.port}  [${result.agent_enabled ? "Agent: 开启" : "Agent: 关闭"}]  (${result.session})`);
    } catch (error) {
      console.error(`✗ 重连失败 ${cred.username}@${cred.host}:${cred.port}：${error.message}`);
    }
  }
  console.log(`重连完成：成功 ${okCount}/${targets.length} 台。`);
}

async function actionToggleAgent(client, state, query, modeArg = null) {
  if (!state.sessions.length) { console.log("当前没有活跃会话。"); return; }
  const q = query || (state.sessions.length === 1 ? "1" : await promptLine("选择要切换 Agent 授权的会话编号/主机"));
  const resolved = resolveSessionQuery(state.sessions, q);
  if (resolved.error) throw new Error(resolved.error);
  const target = resolved.item;
  let nextEnabled;
  if (modeArg === "on" || modeArg === "enable" || modeArg === "true") nextEnabled = true;
  else if (modeArg === "off" || modeArg === "disable" || modeArg === "false") nextEnabled = false;
  else nextEnabled = !target.agent_enabled;
  const { data } = await client.request("POST", `/internal/v1/sessions/${encodeURIComponent(target.session)}/agent`, { enabled: nextEnabled }, { timeoutMs: 15000 });
  console.log(`✓ ${target.username}@${target.host}:${target.port} Agent 授权已${data.enabled ? "开启" : "关闭"}。`);
}

async function actionStatus(client, state, query = null) {
  if (!state.sessions.length) { console.log("当前没有活跃会话。"); return; }
  const q = query || (state.sessions.length === 1 ? "1" : await promptLine("选择要查看状态的会话编号/主机", { defaultValue: "1" }));
  const resolved = resolveSessionQuery(state.sessions, q);
  if (resolved.error) throw new Error(resolved.error);
  const target = resolved.item;
  console.log(`正在读取 ${target.username}@${target.host}:${target.port} 实时状态…`);
  const { data } = await client.request("GET", `/internal/v1/sessions/${encodeURIComponent(target.session)}/status?fresh=1`, undefined, { timeoutMs: 25000 });
  printHostStatus(data);
}

async function actionDisconnect(client, state, query = null) {
  if (!state.sessions.length) { console.log("当前没有活跃会话。"); return; }
  const q = query || await promptLine("输入要断开的会话编号、主机或 all");
  if (!q) return;
  const targets = q.toLowerCase() === "all"
    ? state.sessions
    : (() => {
        const resolved = resolveSessionQuery(state.sessions, q);
        if (resolved.error) throw new Error(resolved.error);
        return [resolved.item];
      })();
  for (const s of targets) {
    await client.request("DELETE", `/internal/v1/sessions/${encodeURIComponent(s.session)}`, undefined, { timeoutMs: 15000 });
    console.log(`✓ 已断开 ${s.username}@${s.host}:${s.port} (${s.session})`);
  }
}

async function actionForget(client, state, query = null) {
  if (!state.credentials.length) { console.log("当前没有已保存的主机密码。"); return; }
  if (!query) {
    console.log("[所有已保存密码]");
    state.credentials.forEach((c, i) => console.log(`  ${i + 1}) ${c.username}@${c.host}:${c.port}`));
  }
  const q = query || await promptLine("输入要删除已保存密码的编号或 user@host");
  if (!q) return;
  const resolved = resolveCredentialQuery(state.credentials, q);
  if (resolved.error) throw new Error(resolved.error);
  const cred = resolved.item;
  const ok = await promptYesNo(`确认删除 ${cred.username}@${cred.host}:${cred.port} 的加密密码？`, false);
  if (!ok) { console.log("已取消。"); return; }
  await client.request("DELETE", `/internal/v1/credentials/${encodeURIComponent(cred.key)}`, undefined, { timeoutMs: 10000 });
  console.log(`✓ 已删除 ${cred.username}@${cred.host}:${cred.port} 的加密密码。`);
}

async function actionApprovePair(client, state, codeArg = null) {
  let code = codeArg;
  if (!code) {
    const pending = state.pendingPair;
    if (!pending) {
      console.log("当前没有等待批准的浏览器授权请求（请先在浏览器点击「一键授权」或「获取配对码」）。");
      return;
    }
    const ok = await promptYesNo(`检测到浏览器授权请求，核对码为 [${pending.code}]，确认批准？`, false);
    if (!ok) {
      await client.request("POST", "/internal/v1/cockpit/pair/deny", { code: pending.code }, { timeoutMs: 8000 });
      console.log(`✓ 已拒绝浏览器授权请求（${pending.code}）。`);
      return;
    }
    code = pending.code;
  }
  const { data } = await client.request("POST", "/internal/v1/cockpit/pair/approve", { code }, { timeoutMs: 8000 });
  console.log(`✓ 已批准浏览器授权请求（${data.code}），浏览器页面将自动完成绑定。`);
}

async function actionDenyPair(client) {
  const { data } = await client.request("POST", "/internal/v1/cockpit/pair/deny", {}, { timeoutMs: 8000 });
  console.log(`✓ 已拒绝浏览器授权请求（${data.code}）。`);
}

async function runInteractiveMenu(client, port) {
  while (true) {
    const state = await client.fetchState();
    printSummary(state, port);
    console.log("操作菜单:");
    console.log("  [c] 连接新主机          [r] 重连已保存主机     [R] 一键重连全部离线主机");
    console.log("  [a] 切换 Agent 授权     [s] 查看主机 GPU/状态  [d] 断开会话");
    console.log("  [f] 忘记已保存密码      [p] 批准浏览器授权     [l] 刷新列表    [q] 退出");
    let choice;
    try {
      choice = await promptLine("\n请输入操作字母");
    } catch (error) {
      if (error?.code === "user_cancelled") { console.log("\n已退出终端驾驶舱（后台会话保持运行）。"); return; }
      throw error;
    }
    if (!choice || choice === "l" || choice === "L") continue;
    if (choice === "q" || choice === "Q" || choice === "exit") {
      console.log("已退出终端驾驶舱（后台会话保持运行）。");
      return;
    }
    try {
      if (choice === "c" || choice === "C") await actionConnect(client, state);
      else if (choice === "r") await actionReconnect(client, state, { all: false, enableAgent: true });
      else if (choice === "R") await actionReconnect(client, state, { all: true, enableAgent: true });
      else if (choice === "a" || choice === "A") await actionToggleAgent(client, state, null, null);
      else if (choice === "s" || choice === "S") await actionStatus(client, state, null);
      else if (choice === "d" || choice === "D") await actionDisconnect(client, state, null);
      else if (choice === "f" || choice === "F") await actionForget(client, state, null);
      else if (choice === "p" || choice === "P") await actionApprovePair(client, state, null);
      else console.log(`未知操作：${choice}`);
    } catch (error) {
      if (error?.code === "user_cancelled") console.log("已取消当前操作。");
      else console.error(`操作失败：${error.message}`);
    }
  }
}

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(2);
  }
  const { command, args, flags } = parsed;
  if (flags.help || command === "help") {
    console.log(usageText());
    return;
  }

  requireInteractiveTty();

  const port = Number(flags.port || 8877);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    console.error("Error: --port 必须是 1024–65535 之间的整数");
    process.exit(2);
  }
  const dataDir = path.resolve(flags["data-dir"] || path.join(repoRoot, "node-data"));
  const client = createInternalClient({ port, dataDir });
  const enableAgent = flags["no-agent"] ? false : true;

  if (command === "menu") {
    await runInteractiveMenu(client, port);
    return;
  }

  const state = await client.fetchState();
  if (command === "ls" || command === "list") {
    printSummary(state, port);
    return;
  }
  if (command === "connect") {
    await actionConnect(client, state, {
      targetArg: args[0] || null,
      useSavedFlag: Boolean(flags.saved),
      rememberFlag: Boolean(flags.remember),
      enableAgent,
    });
    return;
  }
  if (command === "reconnect") {
    const target = args[0] || "all";
    await actionReconnect(client, state, {
      query: target === "all" ? null : target,
      all: target.toLowerCase() === "all",
      enableAgent,
    });
    return;
  }
  if (command === "agent") {
    if (!args[0] || !["on", "off", "enable", "disable"].includes(String(args[1] || "").toLowerCase())) {
      console.error("用法: rcb agent <会话编号|前缀|主机> on|off");
      process.exit(2);
    }
    await actionToggleAgent(client, state, args[0], String(args[1]).toLowerCase());
    return;
  }
  if (command === "status") {
    await actionStatus(client, state, args[0] || null);
    return;
  }
  if (command === "disconnect" || command === "close") {
    if (!args[0]) { console.error("用法: rcb disconnect <会话编号|前缀|主机|all>"); process.exit(2); }
    await actionDisconnect(client, state, args[0]);
    return;
  }
  if (command === "forget") {
    if (!args[0]) { console.error("用法: rcb forget <user@host[:port]>"); process.exit(2); }
    await actionForget(client, state, args[0]);
    return;
  }
  if (command === "approve") {
    await actionApprovePair(client, state, args[0] || null);
    return;
  }
  if (command === "deny") {
    await actionDenyPair(client);
    return;
  }

  console.error(`未知命令：${command}\n`);
  console.error(usageText());
  process.exit(2);
}

const invokedPath = process.argv[1] ? (() => { try { return fsSync.realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })() : "";
if (invokedPath === scriptRealPath) {
  main().catch((error) => {
    if (error?.code === "user_cancelled") { console.log("已取消。"); process.exit(130); }
    console.error(`Error: ${error.message}`);
    process.exit(1);
  });
}
