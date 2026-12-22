const state = { session: null, activeSessionId: null, sessions: new Map(), switchEpoch: 0, hostStatus: null, monitorTimer: null, monitoringPaused: false, creds: [], vaultEnabled: false, cockpitBound: false, nativeApprovalAvailable: false };
const $ = (selector) => document.querySelector(selector);
const PROFILE_STORAGE_KEY = "remote-control-bridge.connection-profiles.v1";
const ACTIVE_SESSION_STORAGE_KEY = "remote-control-bridge.active-session.v1";
const COCKPIT_TOKEN_STORAGE_KEY = "remote-control-bridge.cockpit-token.v1";

// Bootstrap: the startup URL carries the cockpit token once (?token=…); store it and
// strip it from the address bar so it does not linger in history or screen shares.
let memoryCockpitToken = "";
(function bootstrapCockpitToken() {
  const params = new URLSearchParams(location.search);
  const supplied = params.get("token");
  if (supplied && /^[A-Za-z0-9_-]{32,128}$/.test(supplied)) {
    memoryCockpitToken = supplied;
    try { localStorage.setItem(COCKPIT_TOKEN_STORAGE_KEY, supplied); } catch {}
    params.delete("token");
    const rest = params.toString();
    try { history.replaceState(null, "", location.pathname + (rest ? `?${rest}` : "") + location.hash); } catch {}
    return;
  }
  try { memoryCockpitToken = localStorage.getItem(COCKPIT_TOKEN_STORAGE_KEY) || ""; } catch {}
})();

function cockpitToken() {
  // localStorage first: after a rotate + `Token open`, an old tab that has not been
  // reloaded must not keep preferring its stale in-memory copy.
  try {
    const stored = localStorage.getItem(COCKPIT_TOKEN_STORAGE_KEY);
    if (stored) return stored;
  } catch {}
  return memoryCockpitToken;
}

function updateBindBanner() {
  const banner = $("#bindBanner");
  if (!banner) return;
  banner.hidden = state.cockpitBound;
  const btn = $("#bindBannerBtn");
  if (btn) btn.textContent = state.nativeApprovalAvailable ? "一键授权本机浏览器" : "获取 6 位配对码授权";
}

// One pending prompt at a time; supports one-click OS native approval, 6-digit
// terminal pairing (`rcb approve`), and collapsed manual token fallback.
let cockpitTokenPrompt = null;
let activePairRequestId = null;
let pairPollTimer = null;

function stopPairPolling({ cancelRemote = false } = {}) {
  if (pairPollTimer) { clearTimeout(pairPollTimer); pairPollTimer = null; }
  const pendingId = activePairRequestId;
  activePairRequestId = null;
  if (cancelRemote && pendingId) {
    fetch("/api/v1/cockpit/pair/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: pendingId }),
    }).catch(() => {});
  }
}

function resetPairUi() {
  $("#pairCodeBox").hidden = true;
  $("#pairCodeValue").textContent = "--- ---";
  $("#pairCodeStatus").textContent = "正在等待确认…";
  $("#pairStartNative").hidden = !state.nativeApprovalAvailable;
  $("#pairStartNative").disabled = false;
  $("#pairStartCode").disabled = false;
  $("#pairStartCode").className = state.nativeApprovalAvailable ? "btn secondary" : "btn primary";
  $("#pairStartCode").textContent = state.nativeApprovalAvailable ? "仅用终端配对码" : "获取 6 位配对码";
  const details = $("#manualTokenDetails");
  if (details) details.open = false;
}

function adoptCockpitToken(token, noticeText = "✓ 本机浏览器授权完成（永久有效）") {
  memoryCockpitToken = token;
  try { localStorage.setItem(COCKPIT_TOKEN_STORAGE_KEY, token); } catch {}
  state.cockpitBound = true;
  updateBindBanner();
  const pending = cockpitTokenPrompt;
  if (pending) cockpitTokenFinished({ cancelRemote: false })?.resolve(token);
  showNotice(noticeText);
  void loadCredentials();
}

async function startBrowserPairing(method) {
  stopPairPolling({ cancelRemote: true });
  const effectiveMethod = method === "native" && state.nativeApprovalAvailable ? "native" : "code";
  $("#pairStartNative").disabled = true;
  $("#pairStartCode").disabled = true;
  $("#pairCodeBox").hidden = false;
  $("#pairCodeValue").textContent = "……";
  $("#pairCodeStatus").textContent = effectiveMethod === "native" ? "正在呼出本机系统确认窗口…" : "正在生成配对码…";
  try {
    const res = await fetch("/api/v1/cockpit/pair/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: effectiveMethod }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || `授权启动失败 (${res.status})`);
    activePairRequestId = data.request_id;
    const compactCode = String(data.code || "").replace(/-/g, "");
    $("#pairCodeValue").textContent = data.code || "--- ---";
    if (data.dialog_state === "shown") {
      $("#pairCodeStatus").textContent = `请在弹出的系统窗口中核对上方验证码并点「允许绑定」…（也可在终端运行 rcb approve ${compactCode}）`;
    } else {
      $("#pairCodeStatus").textContent = `请在 SSH 终端运行：rcb approve ${compactCode}（或打开 rcb 菜单按 p 批准）`;
    }
    const pollOnce = async () => {
      const currentId = activePairRequestId;
      if (!currentId) return;
      try {
        const pollRes = await fetch(`/api/v1/cockpit/pair/status?id=${encodeURIComponent(currentId)}`);
        const pollData = await pollRes.json();
        if (activePairRequestId !== currentId) return;
        if (pollData.status === "approved" && pollData.token) {
          stopPairPolling({ cancelRemote: false });
          adoptCockpitToken(pollData.token);
          return;
        }
        if (pollData.status === "denied") {
          stopPairPolling({ cancelRemote: false });
          $("#pairCodeStatus").textContent = "已拒绝本次授权请求，如需重试请稍候再点。";
          $("#pairStartNative").disabled = false;
          $("#pairStartCode").disabled = false;
          return;
        }
        if (pollData.status === "expired") {
          stopPairPolling({ cancelRemote: false });
          $("#pairCodeStatus").textContent = "本次授权请求已超时，请点击按钮重新发起。";
          $("#pairStartNative").disabled = false;
          $("#pairStartCode").disabled = false;
          return;
        }
        if (pollData.dialog_state === "unavailable") {
          $("#pairCodeStatus").textContent = `未检测到本机桌面弹窗，请在终端运行：rcb approve ${compactCode}`;
        }
      } catch {}
      if (activePairRequestId === currentId) {
        pairPollTimer = setTimeout(pollOnce, 700);
      }
    };
    pairPollTimer = setTimeout(pollOnce, 600);
  } catch (error) {
    $("#pairCodeStatus").textContent = error.message || "无法发起授权请求";
    $("#pairStartNative").disabled = false;
    $("#pairStartCode").disabled = false;
  }
}

function promptForCockpitToken({ autoStart = false } = {}) {
  if (cockpitTokenPrompt) return cockpitTokenPrompt.promise;
  resetPairUi();
  $("#cockpitTokenHint").textContent = state.nativeApprovalAvailable
    ? "点击下方按钮，在弹出的系统确认窗口中点「允许绑定」即可自动完成授权（只需一次，之后重启服务或电脑都无需再做）。"
    : "当前服务运行在无桌面环境：点击获取 6 位配对码后，在 SSH 终端运行 rcb approve 即可完成授权（只需一次，永久有效）。";
  $("#cockpitTokenPrompt").hidden = false;
  let resolveFn = null;
  const promise = new Promise((resolve) => { resolveFn = resolve; });
  cockpitTokenPrompt = { promise, resolve: resolveFn };
  if (autoStart) void startBrowserPairing(state.nativeApprovalAvailable ? "native" : "code");
  return promise;
}
function cockpitTokenFinished({ cancelRemote = true } = {}) {
  stopPairPolling({ cancelRemote });
  const pending = cockpitTokenPrompt;
  cockpitTokenPrompt = null;
  $("#cockpitTokenPrompt").hidden = true;
  $("#cockpitTokenInput").value = "";
  return pending;
}

// Cross-tab binding: the auto-open tab (or a newly authorized tab) writes localStorage;
// every other tab of the same browser hears the storage event, adopts the token, and
// dissolves a pending prompt automatically — the user never sees it.
window.addEventListener("storage", (event) => {
  if (event.key !== COCKPIT_TOKEN_STORAGE_KEY || !event.newValue || !/^[A-Za-z0-9_-]{32,128}$/.test(event.newValue)) return;
  memoryCockpitToken = event.newValue;
  state.cockpitBound = true;
  updateBindBanner();
  const pending = cockpitTokenPrompt;
  if (pending) { cockpitTokenFinished({ cancelRemote: true })?.resolve(event.newValue); showNotice("本机绑定已完成，正在继续…"); }
  void loadCredentials();
});

async function request(path, options, { tokenRetried = false } = {}) {
  // Snapshot what this attempt sends: the retry decision must compare against the
  // token that was actually rejected, not whatever is in storage right now —
  // otherwise a stale/rotated token burns the one-shot retry on itself and the
  // binding modal never opens.
  const sentToken = cockpitToken();
  const attempt = async () => {
    const headers = new Headers(options?.headers || {});
    if (sentToken) headers.set("x-rcb-cockpit-token", sentToken);
    return fetch(path, { ...options, headers });
  };
  let response;
  try { response = await attempt(); }
  catch (cause) {
    const error = new Error("无法连接本地 Bridge。请确认页面来自 http://127.0.0.1:8877/，且 Bridge 服务仍在运行。");
    error.cause = cause; throw error;
  }
  let body;
  try { body = await response.json(); }
  catch (cause) { const error = new Error("本地 Bridge 返回了无效响应。"); error.cause = cause; throw error; }
  if (!response.ok) {
    // Credential/session-creation routes are gated by the cockpit token. Give a
    // concurrently-binding tab a brief window to land the token before surfacing
    // anything; then prompt once and transparently retry with the saved token
    // (retry only once so a wrong token or disabled storage cannot loop forever).
    if (body.code === "cockpit_token_required" && !tokenRetried) {
      if (!sentToken) await new Promise((resolve) => setTimeout(resolve, 600));
      const current = cockpitToken();
      if (current && current !== sentToken) return request(path, options, { tokenRetried: true });
      state.cockpitBound = false;
      updateBindBanner();
      const saved = await promptForCockpitToken({ autoStart: state.nativeApprovalAvailable });
      if (saved) return request(path, options, { tokenRetried: true });
    }
    const error = new Error(body.error || `Request failed (${response.status})`); error.payload = body; error.status = response.status; throw error;
  }
  return body;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function showNotice(message, { mirrorDrawer = true } = {}) {
  $("#notice").textContent = message;
  if (mirrorDrawer && (!document.body.classList.contains("is-connected") || document.body.classList.contains("is-drawer-open"))) $("#connectNotice").textContent = message;
}
function formatUptime(seconds) {
  if (!Number.isFinite(Number(seconds))) return "未知";
  const days = Math.floor(seconds / 86400); const hours = Math.floor((seconds % 86400) / 3600); const minutes = Math.floor((seconds % 3600) / 60);
  return days ? `${days} 天 ${hours} 小时` : `${hours} 小时 ${minutes} 分`;
}
function formatGiB(kib) { return Number.isFinite(Number(kib)) ? `${(Number(kib) / 1048576).toFixed(1)} GiB` : "未知"; }
function percent(value) { const number = Number(String(value ?? "0").replace("%", "")); return Math.max(0, Math.min(100, Number.isFinite(number) ? number : 0)); }
function readActiveSession() { try { return JSON.parse(sessionStorage.getItem(ACTIVE_SESSION_STORAGE_KEY) || "null"); } catch { return null; } }
function saveActiveSession(agentEnabled = $("#agentEnabled")?.checked || false) { try { if (state.session) sessionStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, JSON.stringify({ session: state.session, agentEnabled: Boolean(agentEnabled) })); } catch {} }
function forgetActiveSession() { try { sessionStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY); } catch {} }
const STATUS_SNAPSHOT_STORAGE_KEY = "remote-control-bridge.status-snapshots.v1";
const STATUS_SNAPSHOT_MAX_AGE_MS = 15 * 60 * 1000;
function readStatusSnapshots() { try { const value = JSON.parse(sessionStorage.getItem(STATUS_SNAPSHOT_STORAGE_KEY) || "{}"); return value && typeof value === "object" ? value : {}; } catch { return {}; } }
function saveStatusSnapshot(sessionId, status) {
  if (!sessionId || !status) return;
  try {
    const all = readStatusSnapshots();
    all[sessionId] = { status, savedAt: Date.now() };
    const entries = Object.entries(all).sort((a, b) => (b[1]?.savedAt || 0) - (a[1]?.savedAt || 0)).slice(0, 12);
    sessionStorage.setItem(STATUS_SNAPSHOT_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {}
}

function setDrawerOpen(open) {
  document.body.classList.toggle("is-drawer-open", open);
  if (!open) $("#connectNotice").textContent = "";
}
function connected(enabled) {
  document.body.classList.toggle("is-connected", enabled);
  if (!enabled) setDrawerOpen(false);
  for (const id of ["refresh", "disconnect", "refreshInterval", "pauseMonitoring", "agentEnabled"]) $("#" + id).disabled = !enabled;
  if (!enabled) { $("#pauseMonitoring").textContent = "暂停监控"; $("#lastRefresh").textContent = "尚未采集"; }
}

function clearSessionState() {
  clearTimeout(state.monitorTimer); state.monitorTimer = null;
  state.switchEpoch++;
  state.session = null; state.activeSessionId = null; state.sessions.clear(); state.hostStatus = null;
  forgetActiveSession();
  connected(false); $("#agentEnabled").checked = true;
}

const SESSION_STATE_KEYS = ["hostStatus", "monitoringPaused"];
function createSessionContext(meta) {
  return { id: meta.session, host: String(meta.host), port: Number(meta.port || 22), username: String(meta.username), agentEnabled: Boolean(meta.agentEnabled), createdAt: Date.now(), lastRefreshAt: null, hostStatus: null, monitoringPaused: false };
}
function activeContext() { return state.sessions.get(state.activeSessionId) || null; }
function captureSessionInto(ctx) {
  if (!ctx) return;
  for (const key of SESSION_STATE_KEYS) ctx[key] = state[key];
}
function stopSessionMachinery() {
  clearTimeout(state.monitorTimer); state.monitorTimer = null;
}
function renderSessionList() {
  const list = $("#sessionList");
  if (!list) return;
  const entries = [...state.sessions.values()].sort((a, b) => a.createdAt - b.createdAt);
  list.innerHTML = entries.map((ctx) => {
    const active = ctx.id === state.activeSessionId;
    const degraded = ctx.hostStatus?.sample_status === "partial";
    const hostLabel = ctx.hostStatus?.hostname ? ` · ${escapeHtml(ctx.hostStatus.hostname)}` : "";
    return `<div class="session-capsule${active ? " active" : ""}" data-session-switch="${escapeHtml(ctx.id)}" role="button" tabindex="0" title="切换到 ${escapeHtml(ctx.username)}@${escapeHtml(ctx.host)}${hostLabel}"><span class="dot${degraded ? " warn" : ""}" title="${degraded ? "部分采样失败" : "监控中"}"></span><span class="capsule-name">${escapeHtml(ctx.username)}@${escapeHtml(ctx.host)}</span>${ctx.agentEnabled ? `<span class="agent-badge" title="本地 Agent 已授权">Agent</span>` : ""}<button class="capsule-close" data-session-disconnect="${escapeHtml(ctx.id)}" type="button" title="断开此会话">×</button></div>`;
  }).join("");
  renderSavedHosts();
}
async function switchSession(id) {
  if (!id || id === state.activeSessionId) return;
  const next = state.sessions.get(id);
  if (!next) return;
  captureSessionInto(activeContext());
  activateContext(next);
  showNotice(`已切换到 ${next.username}@${next.host}`);
}
function activateContext(ctx, { autoRefresh = true } = {}) {
  stopSessionMachinery();
  state.switchEpoch++;
  state.activeSessionId = ctx.id; state.session = ctx.id;
  for (const key of SESSION_STATE_KEYS) state[key] = ctx[key];
  connected(true);
  $("#agentEnabled").checked = Boolean(ctx.agentEnabled);
  saveActiveSession(ctx.agentEnabled);
  $("#pauseMonitoring").textContent = state.monitoringPaused ? "恢复监控" : "暂停监控";
  renderSessionList();
  if (state.hostStatus) { const refreshedAt = ctx.lastRefreshAt; renderStatus(state.hostStatus, { fromCache: true }); $("#lastRefresh").textContent = refreshedAt ? `更新于 ${new Date(refreshedAt).toLocaleTimeString()}` : "尚未采集"; }
  else { $("#hostTitle").textContent = `${ctx.username}@${ctx.host}`; $("#hostMeta").textContent = `SSH · ${ctx.host}:${ctx.port}`; $("#dashboard").innerHTML = ""; $("#lastRefresh").textContent = "尚未采集"; }
  scheduleMonitoring();
  if (autoRefresh) void refresh({ silent: true });
}
function isSessionGoneError(error) { return error.status === 404 || (error.status === 400 && /unknown or disconnected session/i.test(String(error.message || ""))); }
function credentialKey(host, port, username) { return `${String(host).trim()}|${Number(port)}|${String(username).trim()}`; }
function savedCredentialFor(host, port, username) { const key = credentialKey(host, port, username); return state.creds.find((item) => item.key === key) || null; }
function liveSessionFor(host, port, username) { return [...state.sessions.values()].find((ctx) => ctx.host === String(host) && Number(ctx.port) === Number(port) && ctx.username === String(username)); }
async function loadCredentials() {
  if (!state.vaultEnabled) { state.creds = []; renderSavedHosts(); updateSavedPasswordUi(); return; }
  try { const doc = await request("/api/v1/credentials"); state.creds = doc.available ? (doc.credentials || []) : []; }
  catch { state.creds = []; }
  renderSavedHosts();
  updateSavedPasswordUi();
}
function renderSavedHosts() {
  const strip = $("#savedHosts");
  if (!strip) return;
  const offline = state.creds.filter((cred) => !liveSessionFor(cred.host, cred.port, cred.username));
  if (!offline.length) { strip.innerHTML = ""; return; }
  const chips = offline.map((cred) => {
    const busy = reconnectingCreds.has(cred.key);
    const label = busy ? `↻ 重连中 ${escapeHtml(cred.username)}@${escapeHtml(cred.host)}…` : `↻ ${escapeHtml(cred.username)}@${escapeHtml(cred.host)}`;
    return `<span class="saved-host-chip"><button class="chip-reconnect" data-reconnect-cred="${escapeHtml(cred.key)}"${busy ? " disabled" : ""} type="button" title="使用已保存密码重连 ${escapeHtml(cred.username)}@${escapeHtml(cred.host)}">${label}</button><button class="chip-forget" data-forget-cred="${escapeHtml(cred.key)}" type="button" title="忘记已保存密码">×</button></span>`;
  }).join("");
  const anyBusy = offline.some((cred) => reconnectingCreds.has(cred.key));
  const reconnectAll = offline.length >= 2 ? `<button id="reconnectAll" class="chip-reconnect chip-all"${anyBusy ? " disabled" : ""} type="button" title="用已保存密码依次重连所有离线主机">全部重连（${offline.length}）</button>` : "";
  strip.innerHTML = chips + reconnectAll;
}
const reconnectingCreds = new Set();
async function reconnectSaved(cred) {
  if (!cred || reconnectingCreds.has(cred.key) || liveSessionFor(cred.host, cred.port, cred.username)) return;
  reconnectingCreds.add(cred.key);
  renderSavedHosts();
  showNotice(`正在重连 ${cred.username}@${cred.host}…`);
  try { await openSession({ protocol: "ssh", host: cred.host, port: Number(cred.port), username: cred.username, auth_method: "password", use_saved_password: true, remember_password: false }); }
  finally { reconnectingCreds.delete(cred.key); renderSavedHosts(); }
}
async function forgetCredential(key, { quiet = false } = {}) {
  try { await request(`/api/v1/credentials/${encodeURIComponent(key)}`, { method: "DELETE" }); }
  catch (error) { showNotice(`删除已保存密码失败：${error.message}`); return false; }
  await loadCredentials();
  if (!quiet) showNotice("已删除该主机的加密密码。");
  return true;
}
function updateSavedPasswordUi() {
  const passwordMode = $("#authMethod").value === "password";
  const host = $("#host").value.trim(); const port = Number($("#port").value || 22); const username = $("#username").value.trim();
  const saved = passwordMode && host && username ? savedCredentialFor(host, port, username) : null;
  const ui = $("#savedPasswordUi");
  if (ui) ui.hidden = !saved;
  const rememberField = $("#rememberPasswordField");
  if (rememberField) rememberField.hidden = !(state.vaultEnabled && passwordMode);
  if (!passwordMode && $("#rememberPassword").checked) $("#rememberPassword").checked = false;
  $("#password").placeholder = saved ? "留空则使用已保存密码，或输入新密码覆盖" : "";
  $("#password").required = passwordMode && !saved;
}

async function handleSessionGone(sessionId) {
  if (!state.sessions.has(sessionId)) return;
  const ctx = state.sessions.get(sessionId);
  state.sessions.delete(sessionId);
  const remaining = [...state.sessions.values()].sort((a, b) => b.createdAt - a.createdAt);
  const chipHint = (target) => savedCredentialFor(target.host, target.port, target.username) ? `顶部「↻ ${target.username}@${target.host}」可一键重连。` : "";
  if (sessionId === state.activeSessionId) {
    if (remaining.length) { activateContext(remaining[0]); showNotice(`SSH 会话已失效，已切换到其他会话。${chipHint(ctx)}`); }
    else {
      clearSessionState();
      $("#hostTitle").textContent = "尚未连接"; $("#hostMeta").textContent = ""; $("#dashboard").innerHTML = ""; renderSessionList();
      showNotice(savedCredentialFor(ctx.host, ctx.port, ctx.username) ? `${ctx.username}@${ctx.host} 已断开 — 点击顶部「↻ ${ctx.username}@${ctx.host}」可一键重连。` : "SSH 会话已失效，请重新连接一次。");
    }
  } else { renderSessionList(); showNotice(`后台会话 ${ctx ? `${ctx.username}@${ctx.host}` : sessionId} 已断开。${ctx ? chipHint(ctx) : ""}`); }
}

function gpuProcessRows(gpuIndex, processes) {
  const list = Array.isArray(processes) ? processes : (Array.isArray(state.hostStatus?.gpu_processes) ? state.hostStatus.gpu_processes : []);
  return list.filter((proc) => proc && Number(proc.gpu_index) === Number(gpuIndex));
}
function formatProcessElapsed(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return "时长未知";
  if (value < 60) return `${Math.round(value)} 秒`;
  if (value < 3600) return `${Math.floor(value / 60)} 分`;
  if (value < 86400) return `${(value / 3600).toFixed(1)} 小时`;
  return `${(value / 86400).toFixed(1)} 天`;
}
function gpuProcessListHtml(gpuIndex, processes) {
  const rows = gpuProcessRows(gpuIndex, processes);
  if (!rows.length) return `<div class="gpu-process-list"><div class="gpu-process-empty">无计算进程</div></div>`;
  const rowsHtml = rows.map((proc) => {
    const pid = Number.isFinite(Number(proc.pid)) ? Number(proc.pid) : "?";
    const memory = Number.isFinite(Number(proc.used_memory_mib)) ? `${Number(proc.used_memory_mib)} MiB` : "显存未知";
    const user = proc.user || "用户未知";
    const args = typeof proc.args === "string" && proc.args ? proc.args : (proc.process_name || "命令行未知");
    const truncated = args.length > 80 ? `${args.slice(0, 80)}…` : args;
    return `<div class="gpu-process-row" title="${escapeHtml(args)}"><span class="gpu-process-user">${escapeHtml(user)} · PID ${escapeHtml(pid)} · ${escapeHtml(formatProcessElapsed(proc.elapsed_seconds))} · ${escapeHtml(memory)}</span><code class="gpu-process-args">${escapeHtml(truncated)}</code></div>`;
  }).join("");
  return `<div class="gpu-process-list">${rowsHtml}</div>`;
}
function renderStatus(data, { fromCache = false } = {}) {
  state.hostStatus = data;
  if (!fromCache) saveStatusSnapshot(state.activeSessionId, data);
  const activeCtx = activeContext();
  if (activeCtx) { activeCtx.hostStatus = data; if (!fromCache) activeCtx.lastRefreshAt = Date.now(); }
  $("#hostTitle").textContent = `${data.username}@${data.host}`;
  $("#hostMeta").textContent = `SSH · ${data.host}:${data.port} · ${data.workdir}`;
  const disk = data.root_disk && typeof data.root_disk === "object" ? data.root_disk : {};
  const cpu = data.cpu && typeof data.cpu === "object" ? data.cpu : {};
  const memory = data.memory && typeof data.memory === "object" ? data.memory : {};
  const numeric = (value) => value != null && value !== "" && Number.isFinite(Number(value));
  const displayPercent = (value) => numeric(value) ? `${percent(value)}%` : "未采样";
  const gaugePercent = (value) => numeric(value) ? percent(value) : 0;
  const diskPercent = gaugePercent(disk.used_percent);
  const cpuPercent = gaugePercent(cpu.usage_percent);
  const memoryPercent = gaugePercent(memory.used_percent);
  const gpus = Array.isArray(data.gpus) ? data.gpus : [];
  const gpuProcesses = Array.isArray(data.gpu_processes) ? data.gpu_processes : [];
  const gpuSamplingFailed = Array.isArray(data.sampling_errors) && data.sampling_errors.includes("gpu");
  const memoryDetail = numeric(memory.used_kib) && numeric(memory.total_kib) ? `${formatGiB(memory.used_kib)} 已用 · ${formatGiB(memory.available_kib)} 可用` : "等待数据";
  const diskDetail = numeric(disk.used_kib) && numeric(disk.total_kib) ? `${formatGiB(disk.used_kib)} / ${formatGiB(disk.total_kib)}` : "等待数据";
  const gpuUsed = gpus.reduce((sum, gpu) => sum + (Number(gpu.memory_used_mib) || 0), 0);
  const gpuTotal = gpus.reduce((sum, gpu) => sum + (Number(gpu.memory_total_mib) || 0), 0);
  const gpuUserCount = new Set(gpuProcesses.map((proc) => proc.user).filter(Boolean)).size;
  const gpuCaption = gpus.length ? `${gpus.length} 张设备 · ${gpuUsed} / ${gpuTotal} MiB 显存 · ${gpuProcesses.length} 个进程${gpuUserCount ? ` · ${gpuUserCount} 位用户` : ""}` : gpuSamplingFailed ? "GPU 采样失败" : "未检测到设备";
  const gauge = (label, value, rawValue, detail, ringColor) => `<article class="gauge-card"><div class="dial" style="--value:${value};--ring:${ringColor}"><div class="dial-inner"><strong>${displayPercent(rawValue)}</strong><span>实时</span></div></div><div class="gauge-copy"><span>${label}</span><strong>${escapeHtml(detail)}</strong></div></article>`;
  const gpuHtml = gpus.length ? gpus.map((gpu) => {
    const utilization = gaugePercent(gpu.utilization_percent);
    const utilizationLabel = displayPercent(gpu.utilization_percent);
    const memoryTotal = Number(gpu.memory_total_mib);
    const memoryUsed = Number(gpu.memory_used_mib);
    const gpuMemory = Number.isFinite(memoryTotal) && memoryTotal > 0 && Number.isFinite(memoryUsed) ? percent(memoryUsed * 100 / memoryTotal) : 0;
    const memoryLabel = Number.isFinite(memoryUsed) && Number.isFinite(memoryTotal) ? `${memoryUsed} / ${memoryTotal} MiB` : "未采样";
    const temperature = Number(gpu.temperature_c);
    const hot = Number.isFinite(temperature) && temperature >= 80;
    const temperatureLabel = numeric(gpu.temperature_c) ? `${gpu.temperature_c} °C` : "未采样";
    return `<article class="gpu-panel"><div class="gpu-heading"><strong>GPU ${escapeHtml(gpu.index)}</strong><span>${escapeHtml(gpu.name)}</span></div><div class="gpu-temp${hot ? " hot" : ""}">${escapeHtml(temperatureLabel)}</div><div class="gauge-row"><span>利用率</span><div class="bar"><i style="width:${utilization}%"></i></div><b>${utilizationLabel}</b></div><div class="gauge-row"><span>显存</span><div class="bar memory"><i style="width:${gpuMemory}%"></i></div><b>${escapeHtml(memoryLabel)}</b></div>${gpuProcessListHtml(gpu.index, gpuProcesses)}</article>`;
  }).join("") : `<div class="empty-state${gpuSamplingFailed ? " warn" : ""}">${gpuSamplingFailed ? "GPU 采样失败，将在下次刷新重试" : "未检测到 NVIDIA GPU"}</div>`;
  const loads = String(data.load_average || "0 0 0").split(/\s+/).slice(0, 3).map(Number).map((value) => Number.isFinite(value) ? value : 0);
  const loadMax = Math.max(1, ...loads);
  const loadHtml = loads.map((value, index) => `<div class="load-meter"><span>${index === 0 ? "1 分钟" : index === 1 ? "5 分钟" : "15 分钟"}</span><div class="bar"><i style="width:${Math.min(100, value * 100 / loadMax)}%"></i></div><b>${value.toFixed(2)}</b></div>`).join("");
  const sampleState = data.sample_status === "complete" ? "采样完整" : data.sample_status === "partial" ? `部分采样：${(data.sampling_errors || []).join("、")}` : "采样状态未知";
  const processSamplingFailed = Array.isArray(data.sampling_errors) && data.sampling_errors.includes("gpu_processes");
  const gpuBadges = `${gpuSamplingFailed ? `<span class="badge warn">GPU 采样失败</span>` : ""}${processSamplingFailed ? `<span class="badge warn">进程采样失败</span>` : ""}`;
  $("#dashboard").innerHTML = `<div class="band band-summary"><div class="summary-item"><span>主机名</span><strong>${escapeHtml(data.hostname)}</strong></div><div class="summary-item"><span>在线时间</span><strong>${escapeHtml(formatUptime(data.uptime_seconds))}</strong></div><div class="summary-item"><span>处理器</span><strong>${cpu.cores ? `${escapeHtml(cpu.cores)} 核` : "未知"}</strong></div><div class="summary-item"><span>内存总量</span><strong>${numeric(memory.total_kib) ? formatGiB(memory.total_kib) : "未知"}</strong></div><div class="summary-item"><span>系统负载</span><strong>${escapeHtml(data.load_average || "未知")}</strong></div><div class="summary-item"><span>主目录</span><strong>${escapeHtml(data.workdir)}</strong></div></div><div class="band band-system">${gauge("CPU 使用率", cpuPercent, cpu.usage_percent, cpu.cores ? `${cpu.cores} 核处理器` : "等待数据", "var(--teal)")}${gauge("内存使用率", memoryPercent, memory.used_percent, memoryDetail, "var(--blue)")}${gauge("根分区使用率", diskPercent, disk.used_percent, diskDetail, "var(--amber)")}<article class="load-card"><div class="load-title"><strong>系统负载</strong><span>${escapeHtml(sampleState)}</span></div>${loadHtml}</article></div><section class="band-gpu"><div class="band-heading"><h2>GPU 资源</h2><span class="band-caption">${escapeHtml(gpuCaption)}</span>${gpuBadges}</div><div class="gpu-grid">${gpuHtml}</div></section>`;
  renderSessionList();
  showNotice(`状态更新于 ${new Date().toLocaleTimeString()}`, { mirrorDrawer: false });
}

function scheduleMonitoring() {
  clearTimeout(state.monitorTimer);
  if (!state.session || state.monitoringPaused || document.hidden) return;
  const epoch = state.switchEpoch;
  const seconds = Number($("#refreshInterval").value || 0);
  if (!seconds) return;
  state.monitorTimer = setTimeout(async () => { try { await refresh({ silent: true }); } finally { if (epoch === state.switchEpoch) scheduleMonitoring(); } }, seconds * 1000);
}
function toggleMonitoringPause() {
  state.monitoringPaused = !state.monitoringPaused;
  $("#pauseMonitoring").textContent = state.monitoringPaused ? "恢复监控" : "暂停监控";
  if (state.monitoringPaused) clearTimeout(state.monitorTimer); else { void refresh({ silent: true }); scheduleMonitoring(); }
}
function updateRefreshSchedule() { state.monitoringPaused = false; $("#pauseMonitoring").textContent = "暂停监控"; void refresh({ silent: true }); scheduleMonitoring(); }
// A hidden tab needs no live sampling: stop the poll timer while backgrounded and
// refresh immediately on return. An explicit user pause always wins.
document.addEventListener("visibilitychange", () => {
  if (!state.session || state.monitoringPaused || !Number($("#refreshInterval").value || 0)) return;
  if (document.hidden) { clearTimeout(state.monitorTimer); state.monitorTimer = null; }
  else { void refresh({ silent: true }); scheduleMonitoring(); }
});

async function openSession(payload) {
  try {
    const duplicate = [...state.sessions.values()].find((ctx) => ctx.host === payload.host && Number(ctx.port) === Number(payload.port) && ctx.username === payload.username);
    if (duplicate) {
      $("#connect").disabled = false;
      if (duplicate.id !== state.activeSessionId) switchSession(duplicate.id);
      else showNotice("该主机已有活跃会话，已保持在当前会话。");
      setDrawerOpen(false);
      return false;
    }
    const result = await request("/api/v1/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    captureSessionInto(activeContext());
    const ctx = createSessionContext({ session: result.session, host: payload.host, port: payload.port, username: payload.username, agentEnabled: $("#connectAgentEnabled").checked });
    state.sessions.set(ctx.id, ctx);
    activateContext(ctx, { autoRefresh: false });
    $("#password").value = "";
    $("#rememberPassword").checked = false;
    setDrawerOpen(false);
    await syncAgentPreference(ctx.agentEnabled, ctx);
    void loadCredentials();
    if (state.activeSessionId !== ctx.id) return true;
    renderStatus(result.status); $("#lastRefresh").textContent = `更新于 ${new Date().toLocaleTimeString()}`;
    renderSessionList();
    return true;
  } catch (error) {
    const trust = error.payload;
    if (trust?.trust_required) {
      const accepted = window.confirm(`首次连接必须核验服务器指纹。\n\n主机：${trust.host}:${trust.port}\n算法：${trust.key_type}\n指纹：${trust.fingerprint}\n\n请通过可信渠道核对后再确认。`);
      if (accepted) {
        try { await request("/api/v1/host-keys/trust", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: trust.token }) }); }
        catch (trustError) { showNotice(`主机密钥信任失败：${trustError.message}`); return false; }
        return openSession(payload);
      }
      showNotice("已取消主机密钥信任；未建立连接。"); return false;
    }
    const code = error.payload?.code;
    // A pending cockpit-token gate is not a credential problem: reopening the drawer
    // here would fire loadCredentials → another 401 → re-prompt the user who just
    // cancelled. Let the notice path handle it.
    const credentialProblem = code !== "cockpit_token_required" && (payload.use_saved_password && ![409].includes(error.status) || ["credential_unreadable", "credential_missing", "credential_crypto_timeout", "credential_crypto_unavailable"].includes(code));
    if (credentialProblem) {
      setDrawerOpen(true);
      $("#host").value = payload.host; $("#port").value = payload.port; $("#username").value = payload.username;
      $("#password").value = "";
      $("#authMethod").value = "password";
      updateAuthMethod();
      await loadCredentials();
      $("#password").focus();
      showNotice(code === "auth_failed" ? `已保存的密码被远程拒绝（可能已更改）：${error.message}` : error.message);
      return false;
    }
    if (error.status === 409) { showNotice(error.message); return false; }
    showNotice(`连接失败：${error.message}`);
  }
}

async function syncAgentPreference(enabled, ctx = activeContext()) {
  if (!ctx || !state.session) return;
  const epoch = state.switchEpoch; const sessionId = ctx.id;
  try {
    await request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/agent`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }) });
    ctx.agentEnabled = enabled;
    if (epoch !== state.switchEpoch) return;
    saveActiveSession(enabled);
  } catch (error) {
    ctx.agentEnabled = false;
    if (epoch !== state.switchEpoch) return;
    $("#agentEnabled").checked = false; saveActiveSession(false); showNotice(`SSH 已连接，但 Agent 授权失败：${error.message}`);
  }
}

async function connect(event) {
  event.preventDefault(); const form = new FormData($("#connectForm"));
  $("#connect").disabled = true; showNotice("正在建立 SSH 会话…");
  const payload = { protocol: form.get("protocol"), host: String(form.get("host") || "").trim(), port: Number(form.get("port")), username: String(form.get("username") || "").trim(), auth_method: form.get("auth_method"), password: form.get("password") };
  const passwordMode = payload.auth_method === "password";
  const typed = String(payload.password || "");
  const remember = passwordMode && state.vaultEnabled && $("#rememberPassword").checked;
  const saved = savedCredentialFor(payload.host, payload.port, payload.username);
  if (passwordMode && !typed && saved) { delete payload.password; payload.use_saved_password = true; payload.remember_password = false; }
  else { payload.remember_password = passwordMode && remember; }
  try {
    const connectedSuccessfully = await openSession(payload);
    if (connectedSuccessfully && $("#saveProfile").checked) saveProfile(payload);
  } finally { $("#connect").disabled = false; }
}

function updateAuthMethod() {
  const passwordMode = $("#authMethod").value === "password";
  $("#passwordField").hidden = !passwordMode;
  $("#password").required = passwordMode && !savedCredentialFor($("#host").value.trim(), Number($("#port").value || 22), $("#username").value.trim());
  if (!passwordMode) $("#password").value = "";
  updateSavedPasswordUi();
}

function readProfiles() {
  try { const value = JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) || "[]"); return Array.isArray(value) ? value : []; } catch { return []; }
}
function renderProfiles() {
  const profiles = readProfiles();
  $("#savedProfile").innerHTML = "<option value=\"\">选择连接配置</option>" + profiles.map((profile) => "<option value=\"" + escapeHtml(profile.id) + "\">" + escapeHtml(profile.label) + "</option>").join("");
  $("#deleteProfile").disabled = !profiles.length;
}
function applyProfile() {
  const profile = readProfiles().find((item) => item.id === $("#savedProfile").value);
  if (!profile) return;
  $("#protocol").value = profile.protocol || "ssh";
  $("#host").value = profile.host || "";
  $("#port").value = profile.port || 22;
  $("#username").value = profile.username || "";
  $("#authMethod").value = profile.auth_method || "password";
  updateAuthMethod();
  $("#password").value = "";
  showNotice(savedCredentialFor(profile.host, profile.port, profile.username) ? "已填充连接配置；该主机已有加密保存的密码，可直接连接。" : "已填充连接配置，请输入密码后连接。");
}
function saveProfile(payload) {
  const profile = { label: payload.username + "@" + payload.host + ":" + payload.port, protocol: payload.protocol || "ssh", host: payload.host, port: payload.port, username: payload.username, auth_method: payload.auth_method || "password", updated_at: new Date().toISOString() };
  const profiles = readProfiles();
  const existing = profiles.find((item) => item.host === profile.host && Number(item.port) === Number(profile.port) && item.username === profile.username && (item.protocol || "ssh") === profile.protocol && (item.auth_method || "password") === profile.auth_method);
  if (existing) Object.assign(existing, profile);
  else profiles.unshift({ id: "profile-" + Date.now().toString(36), ...profile });
  localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profiles.slice(0, 20)));
  renderProfiles();
}
async function deleteProfile() {
  const id = $("#savedProfile").value;
  if (!id) return;
  const profile = readProfiles().find((item) => item.id === id);
  localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(readProfiles().filter((item) => item.id !== id)));
  renderProfiles();
  if (profile && savedCredentialFor(profile.host, profile.port, profile.username)) {
    if (window.confirm("该主机还有加密保存的密码，是否一并删除？")) await forgetCredential(credentialKey(profile.host, profile.port, profile.username), { quiet: true });
  }
  showNotice("连接配置已删除。");
}

async function refreshNow({ silent = false, manual = false } = {}) {
  if (!state.session) return false; $("#refresh").disabled = true; if (!silent) showNotice("正在读取远程状态…");
  const epoch = state.switchEpoch; const sessionId = state.session;
  try { const status = await request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/status${manual ? "?fresh=1" : ""}`); if (epoch !== state.switchEpoch || sessionId !== state.activeSessionId) return false; renderStatus(status); $("#lastRefresh").textContent = `更新于 ${new Date().toLocaleTimeString()}`; }
  catch (error) {
    if (epoch !== state.switchEpoch) return false;
    if (isSessionGoneError(error)) { await handleSessionGone(sessionId); return false; }
    if (!silent) showNotice(`状态读取失败：${error.message}`); return false;
  }
  finally { if (epoch === state.switchEpoch) $("#refresh").disabled = !state.session; }
}

let monitorInFlightEpoch = null;
async function refresh(options = {}) {
  if (!state.session) return false;
  if (monitorInFlightEpoch === state.switchEpoch) { if (options && options.manual) showNotice("正在刷新，请稍候…"); return false; }
  const myEpoch = state.switchEpoch;
  monitorInFlightEpoch = myEpoch;
  try { return await refreshNow(options); }
  finally { if (monitorInFlightEpoch === myEpoch) monitorInFlightEpoch = null; }
}

async function toggleAgent() {
  if (!state.session) return; const enabled = $("#agentEnabled").checked; $("#agentEnabled").disabled = true;
  const epoch = state.switchEpoch; const sessionId = state.session; const ctx = activeContext();
  try { await request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/agent`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }) });
    if (ctx) ctx.agentEnabled = enabled;
    if (epoch !== state.switchEpoch) return;
    saveActiveSession(enabled); renderSessionList(); showNotice(enabled ? "已允许本地 Agent 使用当前 SSH 会话" : "已撤销本地 Agent 权限"); }
  catch (error) { if (ctx) ctx.agentEnabled = !enabled; if (epoch !== state.switchEpoch) return; $("#agentEnabled").checked = !enabled; showNotice(`Agent 授权失败：${error.message}`); }
  finally { if (epoch === state.switchEpoch) $("#agentEnabled").disabled = false; }
}

const disconnecting = new Set();
async function disconnect(targetId = state.activeSessionId) {
  const ctx = state.sessions.get(targetId);
  if (!ctx || disconnecting.has(targetId)) return;
  if (ctx.agentEnabled && !window.confirm("该会话已对本地 Agent 授权，断开后 Agent 将无法继续使用此主机。确定断开？")) return;
  disconnecting.add(targetId);
  if (targetId === state.activeSessionId) stopSessionMachinery();
  let closed = true;
  try {
    await request(`/api/v1/sessions/${encodeURIComponent(targetId)}`, { method: "DELETE" });
  } catch (error) {
    // Only treat the session as gone on success or a definitive server-side "gone";
    // a 403 (missing recovery cookie, e.g. localhost vs 127.0.0.1) must NOT drop the
    // row — the SSH session and its Agent grant are still alive server-side.
    closed = isSessionGoneError(error);
    if (!closed) {
      disconnecting.delete(targetId);
      if (targetId === state.activeSessionId) scheduleMonitoring();
      showNotice(`断开失败：${error?.message || "服务器拒绝"}（会话仍在运行）`);
      return;
    }
  }
  disconnecting.delete(targetId);
  state.sessions.delete(targetId);
  const remaining = [...state.sessions.values()].sort((a, b) => b.createdAt - a.createdAt);
  if (targetId === state.activeSessionId) {
    if (remaining.length) { activateContext(remaining[0]); showNotice(`会话已断开，已切换到 ${remaining[0].username}@${remaining[0].host}`); }
    else {
      clearSessionState();
      $("#hostTitle").textContent = "尚未连接"; $("#hostMeta").textContent = ""; $("#dashboard").innerHTML = ""; renderSessionList();
      showNotice("会话已断开");
    }
  } else { renderSessionList(); showNotice(`已断开 ${ctx.username}@${ctx.host} 的会话`); }
}

async function activateRestoredSession(sessionId, status, { agentEnabled = true, message = "已恢复 SSH 会话" } = {}) {
  captureSessionInto(activeContext());
  const ctx = createSessionContext({ session: sessionId, host: status.host, port: status.port, username: status.username, agentEnabled });
  state.sessions.set(ctx.id, ctx);
  activateContext(ctx, { autoRefresh: false });
  state.monitoringPaused = false;
  connected(true); $("#agentEnabled").checked = agentEnabled; saveActiveSession(agentEnabled); renderStatus(status); $("#lastRefresh").textContent = `恢复于 ${new Date().toLocaleTimeString()}`;
  setDrawerOpen(false);
  renderSessionList();
  showNotice(message); return true;
}

async function restoreAgentSession() {
  try {
    const agent = await request("/api/v1/agent/session");
    const status = await request(`/api/v1/sessions/${encodeURIComponent(agent.session)}/status`);
    return await activateRestoredSession(agent.session, status, { agentEnabled: true, message: "已恢复本机 Agent 授权的 SSH 会话" });
  } catch { return false; }
}

async function restoreBrowserSession() {
  try {
    const recovered = await request("/api/v1/sessions/recover");
    const list = recovered.sessions || [];
    if (!list.length) return false;
    // One recovery cookie now maps to every session the browser created: restore them
    // all, and focus the one the page had active before the reload (if it survived).
    const snapshots = readStatusSnapshots();
    for (const info of list) {
      const ctx = createSessionContext({ session: info.session, host: info.host, port: info.port, username: info.username, agentEnabled: info.agent_enabled === true });
      const snapshot = snapshots[info.session];
      if (snapshot?.status && Date.now() - (snapshot.savedAt || 0) < STATUS_SNAPSHOT_MAX_AGE_MS) { ctx.hostStatus = snapshot.status; ctx.lastRefreshAt = snapshot.savedAt; }
      state.sessions.set(ctx.id, ctx);
    }
    const saved = readActiveSession();
    const target = saved?.session && state.sessions.has(saved.session) ? state.sessions.get(saved.session) : [...state.sessions.values()][0];
    captureSessionInto(activeContext());
    activateContext(target, { autoRefresh: false });
    connected(true);
    if (!target.hostStatus) $("#lastRefresh").textContent = "正在恢复会话…";
    setDrawerOpen(false);
    renderSessionList();
    void refresh({ silent: true });
    showNotice(`已恢复 ${list.length} 个 SSH 会话`);
    return true;
  } catch { return false; }
}

async function restoreActiveSession() {
  if (await restoreBrowserSession()) return true;
  const saved = readActiveSession();
  if (!saved?.session) return restoreAgentSession();
  try {
    const status = await request(`/api/v1/sessions/${encodeURIComponent(saved.session)}/status`);
    return await activateRestoredSession(saved.session, status, { agentEnabled: saved.agentEnabled !== false, message: "已恢复刷新前的 SSH 会话" });
  } catch (error) {
    if (isSessionGoneError(error)) forgetActiveSession();
    if (await restoreAgentSession()) return true;
    showNotice(isSessionGoneError(error) ? "原 SSH 会话已失效，请重新连接" : `SSH 会话恢复失败：${error.message}`); return false;
  }
}

async function init() {
  try {
    const health = await request("/api/v1/health");
    // Key-based connect is off unless the service was started with the flag;
    // hide the option so the drawer cannot produce a doomed request.
    if (!health?.ssh_key_auth_enabled) {
      const keyOption = document.querySelector('#authMethod option[value="key"]');
      if (keyOption) { keyOption.disabled = true; keyOption.hidden = true; }
      if ($("#authMethod").value === "key") { $("#authMethod").value = "password"; updateAuthMethod(); }
    }
    state.vaultEnabled = Boolean(health?.credential_vault_enabled);
    state.cockpitBound = Boolean(health?.cockpit_bound);
    state.nativeApprovalAvailable = Boolean(health?.native_approval_available);
    updateBindBanner();
    const rememberLabel = $("#rememberPasswordLabel");
    if (rememberLabel) {
      if (health?.credential_vault_cipher === "windows-dpapi-current-user") rememberLabel.textContent = "记住密码（Windows DPAPI 本机加密，仅驾驶舱可重连）";
      else if (health?.credential_vault_cipher === "linux-aes256gcm-local-key") rememberLabel.textContent = "记住密码（Linux AES-256-GCM 本机密钥加密，仅驾驶舱可重连）";
      else if (health?.credential_vault_cipher === "macos-aes256gcm-local-key") rememberLabel.textContent = "记住密码（macOS AES-256-GCM 本机密钥加密，仅驾驶舱可重连）";
      else rememberLabel.textContent = "记住密码（本机加密存储，仅驾驶舱可重连）";
    }
    $("#rememberPasswordField").hidden = !state.vaultEnabled;
    if (state.cockpitBound) await loadCredentials();
    $("#health").textContent = "本地服务在线";
  }
  catch (error) { $("#health").textContent = `服务不可用：${error.message}`; }
  $("#hostTitle").textContent = "正在恢复会话…";
  if (!(await restoreActiveSession())) { $("#hostTitle").textContent = "尚未连接"; }
}

$("#connectForm").addEventListener("submit", connect); $("#authMethod").addEventListener("change", updateAuthMethod); $("#refresh").addEventListener("click", () => refresh({ manual: true })); $("#refreshInterval").addEventListener("change", updateRefreshSchedule); $("#pauseMonitoring").addEventListener("click", toggleMonitoringPause); $("#agentEnabled").addEventListener("change", toggleAgent); $("#disconnect").addEventListener("click", () => disconnect()); $("#addHost").addEventListener("click", () => setDrawerOpen(true)); $("#closeDrawer").addEventListener("click", () => setDrawerOpen(false)); $("#drawerMask").addEventListener("click", () => setDrawerOpen(false)); document.addEventListener("keydown", (event) => { if (event.key !== "Escape") return; if (cockpitTokenPrompt) { cockpitTokenFinished()?.resolve(null); } else setDrawerOpen(false); }); $("#sessionList").addEventListener("click", (event) => { const disconnectButton = event.target.closest("[data-session-disconnect]"); if (disconnectButton) { disconnect(disconnectButton.dataset.sessionDisconnect); return; } const item = event.target.closest("[data-session-switch]"); if (item) switchSession(item.dataset.sessionSwitch); }); $("#sessionList").addEventListener("keydown", (event) => { if (!["Enter", " "].includes(event.key)) return; if (event.target.closest("[data-session-disconnect]")) return; const item = event.target.closest("[data-session-switch]"); if (item) { event.preventDefault(); switchSession(item.dataset.sessionSwitch); } }); $("#savedProfile").addEventListener("change", applyProfile); $("#deleteProfile").addEventListener("click", deleteProfile);
for (const field of ["host", "port", "username"]) $("#" + field).addEventListener("input", updateSavedPasswordUi);
$("#forgetSavedPassword").addEventListener("click", () => { const key = credentialKey($("#host").value.trim(), Number($("#port").value || 22), $("#username").value.trim()); if (key && window.confirm("删除该主机已保存的加密密码？删除后需重新输入密码。")) void forgetCredential(key); });
$("#bindBannerBtn").addEventListener("click", () => { void promptForCockpitToken({ autoStart: true }); });
$("#pairStartNative").addEventListener("click", () => { void startBrowserPairing("native"); });
$("#pairStartCode").addEventListener("click", () => { void startBrowserPairing("code"); });
$("#cockpitTokenSave").addEventListener("click", () => {
  const value = $("#cockpitTokenInput").value.trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(value)) { $("#cockpitTokenHint").textContent = "手动令牌格式不正确：请粘贴 node-data/cockpit.token 的完整内容，或直接使用上方的一键授权按钮。"; return; }
  adoptCockpitToken(value, "驾驶舱令牌已保存");
});
$("#cockpitTokenCancel").addEventListener("click", () => { cockpitTokenFinished({ cancelRemote: true })?.resolve(null); });
$("#cockpitTokenInput").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); $("#cockpitTokenSave").click(); } });
$("#savedHosts").addEventListener("click", (event) => {
  const forget = event.target.closest("[data-forget-cred]");
  if (forget) { if (window.confirm("删除该主机已保存的加密密码？")) void forgetCredential(forget.dataset.forgetCred); return; }
  const chip = event.target.closest("[data-reconnect-cred]");
  if (chip) void reconnectSaved(state.creds.find((cred) => cred.key === chip.dataset.reconnectCred));
  if (event.target.closest("#reconnectAll")) {
    const offline = state.creds.filter((cred) => !liveSessionFor(cred.host, cred.port, cred.username));
    void (async () => { for (const cred of offline) await reconnectSaved(cred); })();
  }
});
connected(false); renderProfiles(); updateAuthMethod(); renderSessionList(); init();
