import crypto from "node:crypto";
import { spawn } from "node:child_process";

const DEFAULT_TTL_MS = 90_000;
const DENY_COOLDOWN_MS = 10_000;
const DIALOG_TIMEOUT_SEC = 85;

// Static PowerShell script for Windows native confirmation dialog. Pure ASCII +
// Unicode escapes prevent CP936 mojibake on zh-CN Windows; verification code
// arrives via stdin JSON, never interpolated into command text.
const WIN_DIALOG_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Windows.Forms",
  "$req = [Console]::In.ReadToEnd() | ConvertFrom-Json",
  "$code = [string]$req.code",
  "$msg = \"Remote Control Bridge`n`nBrowser is requesting cockpit binding.`nVerification code: \" + $code + \"`n`nAllow this browser?\"",
  "$form = New-Object System.Windows.Forms.Form",
  "$form.TopMost = $true",
  "$form.ShowInTaskbar = $false",
  "$form.StartPosition = 'CenterScreen'",
  "$form.Opacity = 0",
  "$form.Size = New-Object System.Drawing.Size(1, 1)",
  "$form.Show()",
  "$res = [System.Windows.Forms.MessageBox]::Show($form, $msg, 'Remote Control Bridge', [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Question, [System.Windows.Forms.MessageBoxDefaultButton]::Button2)",
  "$form.Close()",
  "$form.Dispose()",
  "if ($res -eq [System.Windows.Forms.DialogResult]::Yes) { [Console]::Out.Write('ALLOW') } else { [Console]::Out.Write('DENY') }",
].join("; ");

export function normalizePairCode(value) {
  const digits = String(value ?? "").replace(/[\s-]+/g, "");
  if (!/^\d{6}$/.test(digits)) return null;
  return `${digits.slice(0, 3)}-${digits.slice(3)}`;
}

function generatePairCode() {
  const raw = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  return `${raw.slice(0, 3)}-${raw.slice(3)}`;
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export function detectNativeDialogAvailable(platform = process.platform, env = process.env) {
  if (platform === "win32") return true;
  if (platform === "darwin") return true;
  if (platform === "linux") return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  return false;
}

function defaultSpawnNativeDialog(code, { platform = process.platform, env = process.env, timeoutSec = DIALOG_TIMEOUT_SEC } = {}) {
  const safeCode = normalizePairCode(code);
  if (!safeCode) return { child: null, promise: Promise.resolve("unavailable") };

  let currentChild = null;
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    try { if (currentChild && currentChild.exitCode === null) currentChild.kill(); } catch {}
  };

  if (platform === "win32") {
    const promise = new Promise((resolve) => {
      let child;
      try {
        child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-Command", WIN_DIALOG_SCRIPT], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      } catch { return resolve("unavailable"); }
      currentChild = child;
      let out = "";
      let settled = false;
      const finish = (outcome) => { if (settled) return; settled = true; clearTimeout(timer); resolve(outcome); };
      const timer = setTimeout(() => { try { child.kill(); } catch {} finish("timeout"); }, timeoutSec * 1000);
      timer.unref?.();
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.on("error", () => finish("unavailable"));
      child.on("close", (exitCode) => {
        if (cancelled) return finish("cancelled");
        const trimmed = out.trim();
        if (exitCode === 0 && trimmed === "ALLOW") return finish("approved");
        if (exitCode === 0 && trimmed === "DENY") return finish("denied");
        finish("unavailable");
      });
      child.stdin.on("error", () => {});
      child.stdin.end(`${JSON.stringify({ code: safeCode })}\n`);
    });
    return { cancel, promise };
  }

  if (platform === "darwin") {
    const promise = new Promise((resolve) => {
      const script = `display dialog "Browser is requesting to bind Remote Control Bridge cockpit.\n\nVerification code: ${safeCode}\n\nAllow this browser?" with title "Remote Control Bridge" buttons {"Deny", "Allow"} default button "Deny" cancel button "Deny" giving up after ${timeoutSec}`;
      let child;
      try {
        child = spawn("/usr/bin/osascript", ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
      } catch { return resolve("unavailable"); }
      currentChild = child;
      let out = "";
      let stderr = "";
      let settled = false;
      const finish = (outcome) => { if (settled) return; settled = true; clearTimeout(timer); resolve(outcome); };
      const timer = setTimeout(() => { try { child.kill(); } catch {} finish("timeout"); }, (timeoutSec + 5) * 1000);
      timer.unref?.();
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", () => finish("unavailable"));
      child.on("close", (exitCode) => {
        if (cancelled) return finish("cancelled");
        if (/gave up:\s*true/i.test(out)) return finish("timeout");
        if (exitCode === 0 && /button returned:\s*Allow/i.test(out)) return finish("approved");
        if (exitCode === 1 && /User canceled|-128/i.test(stderr)) return finish("denied");
        finish("unavailable");
      });
    });
    return { cancel, promise };
  }

  if (platform === "linux") {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
      return { cancel, promise: Promise.resolve("unavailable") };
    }
    const text = `本机浏览器正在请求绑定 Remote Control Bridge 驾驶舱。\n\n请核对浏览器页面上的验证码：${safeCode}\n\n确认是您本人操作吗？`;
    const runTool = (bin, args) => new Promise((resolve) => {
      let child;
      try {
        child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"], env });
      } catch { return resolve({ outcome: "missing" }); }
      currentChild = child;
      let stderr = "";
      let settled = false;
      const finish = (result) => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
      const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ outcome: "timeout" }); }, (timeoutSec + 5) * 1000);
      timer.unref?.();
      child.stderr.on("data", (chunk) => { if (stderr.length < 2048) stderr += chunk; });
      child.on("error", (err) => finish({ outcome: err?.code === "ENOENT" ? "missing" : "unavailable" }));
      child.on("close", (exitCode) => {
        if (cancelled) return finish({ outcome: "cancelled" });
        if (exitCode === 0) return finish({ outcome: "approved" });
        if (exitCode === 5) return finish({ outcome: "timeout" });
        if (exitCode === 1 && !/cannot open display|failed to open display|could not connect/i.test(stderr)) {
          return finish({ outcome: "denied" });
        }
        finish({ outcome: "unavailable" });
      });
    });

    const promise = (async () => {
      const z = await runTool("zenity", [
        "--question",
        "--title=Remote Control Bridge 授权确认",
        `--text=${text}`,
        "--no-markup",
        "--default-cancel",
        "--ok-label=允许绑定",
        "--cancel-label=拒绝",
        "--width=380",
        `--timeout=${timeoutSec}`,
      ]);
      if (z.outcome !== "missing") return z.outcome;
      const k = await runTool("kdialog", ["--title", "Remote Control Bridge 授权确认", "--yesno", text]);
      return k.outcome === "missing" ? "unavailable" : k.outcome;
    })();
    return { cancel, promise };
  }

  return { cancel, promise: Promise.resolve("unavailable") };
}

function pairError(code, message, status) {
  const err = new Error(message);
  err.code = code;
  err.status_code = status;
  return err;
}

export function createCockpitPairing(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const ttlMs = Number(options.ttlMs || DEFAULT_TTL_MS);
  const denyCooldownMs = Number(options.denyCooldownMs ?? DENY_COOLDOWN_MS);
  const dialogRunner = options.spawnNativeDialog || defaultSpawnNativeDialog;
  const nativeDialogAvailable = options.nativeDialogAvailable ?? detectNativeDialogAvailable(platform, env);

  let active = null;
  let lastDeniedAt = 0;

  function cleanupDialog(req) {
    try { req?.dialogHandle?.cancel?.(); } catch {}
    if (req) req.dialogHandle = null;
  }

  function expireIfNeeded() {
    if (!active) return;
    if (active.status === "pending" && Date.now() >= active.expiresAt) {
      active.status = "expired";
      cleanupDialog(active);
    }
  }

  function start({ method = "native" } = {}) {
    expireIfNeeded();
    const now = Date.now();
    if (lastDeniedAt && now - lastDeniedAt < denyCooldownMs) {
      const waitSec = Math.ceil((denyCooldownMs - (now - lastDeniedAt)) / 1000);
      throw pairError("pair_cooldown", `授权请求刚刚被拒绝，请 ${waitSec} 秒后再试。`, 429);
    }
    // Replace any previous pending request cleanly (cancelling its dialog).
    if (active) cleanupDialog(active);

    const requestId = `pair-${crypto.randomBytes(16).toString("hex")}`;
    const code = generatePairCode();
    const useNative = method !== "code" && nativeDialogAvailable;
    const req = {
      id: requestId,
      code,
      status: "pending",
      dialogState: useNative ? "shown" : "skipped",
      createdAt: now,
      expiresAt: now + ttlMs,
      dialogHandle: null,
    };
    active = req;

    if (useNative) {
      const handle = dialogRunner(code, { platform, env, timeoutSec: Math.max(5, Math.floor(ttlMs / 1000) - 5) });
      req.dialogHandle = handle;
      handle.promise.then((outcome) => {
        if (active !== req || req.status !== "pending") return;
        req.dialogHandle = null;
        if (outcome === "approved") {
          req.status = "approved";
          req.dialogState = "approved";
        } else if (outcome === "denied") {
          req.status = "denied";
          req.dialogState = "denied";
          lastDeniedAt = Date.now();
        } else if (outcome === "timeout") {
          req.status = "expired";
          req.dialogState = "timeout";
        } else if (outcome === "unavailable") {
          // Keep request pending so the user can still approve via `rcb approve <code>`.
          req.dialogState = "unavailable";
        }
      }).catch(() => {
        if (active === req && req.status === "pending") req.dialogState = "unavailable";
      });
    }

    return {
      request_id: req.id,
      code: req.code,
      status: req.status,
      dialog_state: req.dialogState,
      expires_at: req.expiresAt,
      native_dialog_available: nativeDialogAvailable,
    };
  }

  function poll(requestId, getToken) {
    expireIfNeeded();
    if (!active || !requestId || !timingSafeEqualStr(active.id, String(requestId))) {
      return { status: "expired" };
    }
    const req = active;
    if (req.status === "approved") {
      cleanupDialog(req);
      active = null;
      return { status: "approved", token: getToken() };
    }
    if (req.status === "denied") {
      cleanupDialog(req);
      active = null;
      return { status: "denied" };
    }
    if (req.status === "expired") {
      cleanupDialog(req);
      active = null;
      return { status: "expired" };
    }
    return {
      status: "pending",
      code: req.code,
      dialog_state: req.dialogState,
      expires_at: req.expiresAt,
    };
  }

  function cancel(requestId) {
    if (!active) return { cancelled: false };
    if (requestId && !timingSafeEqualStr(active.id, String(requestId))) return { cancelled: false };
    cleanupDialog(active);
    active = null;
    return { cancelled: true };
  }

  function getPendingSummary() {
    expireIfNeeded();
    if (!active || active.status !== "pending") return null;
    return {
      code: active.code,
      dialog_state: active.dialogState,
      expires_at: active.expiresAt,
    };
  }

  function approveByCode(inputCode) {
    expireIfNeeded();
    if (!active || active.status !== "pending") {
      throw pairError("pair_not_found", "当前没有等待批准的浏览器授权请求（或已过期）。", 404);
    }
    const normalized = normalizePairCode(inputCode);
    if (!normalized || !timingSafeEqualStr(active.code, normalized)) {
      throw pairError("pair_code_mismatch", "核对码不匹配，请检查浏览器页面显示的 6 位验证码。", 400);
    }
    active.status = "approved";
    cleanupDialog(active);
    return { approved: true, code: active.code };
  }

  function denyByCode(inputCode) {
    expireIfNeeded();
    if (!active || active.status !== "pending") {
      throw pairError("pair_not_found", "当前没有等待批准的浏览器授权请求。", 404);
    }
    if (inputCode) {
      const normalized = normalizePairCode(inputCode);
      if (!normalized || !timingSafeEqualStr(active.code, normalized)) {
        throw pairError("pair_code_mismatch", "核对码不匹配。", 400);
      }
    }
    const code = active.code;
    active.status = "denied";
    lastDeniedAt = Date.now();
    cleanupDialog(active);
    return { denied: true, code };
  }

  function dispose() {
    if (active) { cleanupDialog(active); active = null; }
  }

  return {
    nativeDialogAvailable,
    start,
    poll,
    cancel,
    getPendingSummary,
    approveByCode,
    denyByCode,
    dispose,
  };
}
