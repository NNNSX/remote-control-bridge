import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

// Windows DPAPI (CurrentUser) via a static PowerShell script. Credentials cross
// the pipe as an ASCII JSON line with Base64 fields only: PowerShell 5.1 on
// zh-CN Windows decodes stdin/stdout as CP936, so raw UTF-8 or shell quoting
// would mangle secrets; pure-ASCII Base64 is immune. The script text is fixed —
// secrets never appear in the command line, arguments, or environment.
const POWERSHELL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$req = [Console]::In.ReadToEnd() | ConvertFrom-Json",
  "$data = [Convert]::FromBase64String($req.data)",
  "$ent = [Convert]::FromBase64String($req.entropy)",
  "$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser",
  "$out = if ($req.op -eq 'protect') { [System.Security.Cryptography.ProtectedData]::Protect($data, $ent, $scope) } else { [System.Security.Cryptography.ProtectedData]::Unprotect($data, $ent, $scope) }",
  "[Console]::Out.Write([Convert]::ToBase64String($out))",
].join("; ");

const VAULT_TIMEOUT_MS = 8000;
const SCHEMA_VERSION = 1;
const CIPHER_NAME = "windows-dpapi-current-user";

function credentialEntropy(host, port, username) {
  return Buffer.from(`rcb-cred-v1|${host}|${port}|${username}`, "utf8");
}
function normalizeTarget({ host, port, username }) {
  return { host: String(host ?? "").trim(), port: Number(port || 22), username: String(username ?? "").trim() };
}

function credentialError(code, message, status) {
  const error = new Error(message);
  error.code = code;
  error.status_code = status;
  return error;
}

export function createCredentialVault(dataDir) {
  const vaultPath = path.join(dataDir, "credentials.v1.json");
  const enabled = process.platform === "win32";
  let cache = { schema_version: SCHEMA_VERSION, cipher: CIPHER_NAME, entries: {} };
  let loadPromise = null;
  let saveChain = Promise.resolve();

  function loadOnce() {
    if (!enabled) return Promise.resolve();
    if (!loadPromise) {
      loadPromise = (async () => {
        let raw;
        try { raw = await fs.readFile(vaultPath, "utf8"); }
        catch (error) {
          if (error?.code !== "ENOENT") {
            // Transient read failure (AV lock, EACCES): retry on the next call.
            // Memoizing an empty cache here would let the next put() overwrite the
            // whole vault and wipe every saved password.
            loadPromise = null;
            throw credentialError("credential_vault_unreadable", `credential vault unreadable: ${error?.message || error}`, 503);
          }
          return;
        }
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") cache = parsed;
          else throw new Error("vault schema mismatch");
        } catch (error) {
          process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), event: "credential_vault_load_failed", message: error?.message || String(error) })}\n`);
          try { await fs.rename(vaultPath, `${vaultPath}.corrupt`); } catch {}
          cache = { schema_version: SCHEMA_VERSION, cipher: CIPHER_NAME, entries: {} };
        }
      })();
    }
    return loadPromise;
  }

  function persist() {
    const write = async () => {
      let tmp;
      try {
        await fs.mkdir(dataDir, { recursive: true });
        tmp = `${vaultPath}.${Math.random().toString(36).slice(2)}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(cache, null, 2), { encoding: "utf8", mode: 0o600 });
        await fs.rename(tmp, vaultPath);
      } catch (error) {
        try { if (tmp) await fs.unlink(tmp); } catch {}
        throw error;
      }
    };
    const run = saveChain.then(write, write);
    saveChain = run.then(() => {}, () => {});
    return run;
  }

  function dpapi(op, dataB64, entropyB64) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", POWERSHELL_SCRIPT], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      } catch (error) { return reject(credentialError("credential_crypto_unavailable", `credential crypto unavailable: ${error?.message || error}`, 503)); }
      let out = "";
      let stderr = "";
      let settled = false;
      const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish(reject, credentialError("credential_crypto_timeout", "本机凭据加密服务超时，请手动输入密码", 503));
      }, VAULT_TIMEOUT_MS);
      timer.unref?.();
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", (error) => finish(reject, credentialError("credential_crypto_unavailable", `credential crypto unavailable: ${error?.message || error}`, 503)));
      child.on("close", (code) => {
        if (code !== 0) {
          const detail = stderr.trim().split(/\r?\n/).filter(Boolean).pop() || `exit ${code}`;
          return finish(reject, credentialError("credential_unreadable", detail, 422));
        }
        const value = out.trim();
        if (!value || !/^[A-Za-z0-9+/=]+$/.test(value)) return finish(reject, credentialError("credential_unreadable", "credential crypto returned invalid data", 422));
        finish(resolve, value);
      });
      child.stdin.on("error", () => {});
      child.stdin.end(`${JSON.stringify({ op, data: dataB64, entropy: entropyB64 })}\n`);
    });
  }

  return {
    enabled,
    bindingKey: (host, port, username) => { const target = normalizeTarget({ host, port, username }); return `${target.host}|${target.port}|${target.username}`; },
    async has(key) { await loadOnce(); return Boolean(cache.entries[key]); },
    async put({ host, port, username, authMethod, password, fingerprint }) {
      if (!enabled) throw credentialError("credential_vault_disabled", "credential vault requires Windows", 501);
      await loadOnce();
      const target = normalizeTarget({ host, port, username });
      const key = `${target.host}|${target.port}|${target.username}`;
      const blob = await dpapi("protect", Buffer.from(String(password), "utf8").toString("base64"), credentialEntropy(target.host, target.port, target.username).toString("base64"));
      const now = new Date().toISOString();
      const existing = cache.entries[key];
      const next = { host: target.host, port: target.port, username: target.username, auth_method: authMethod === "key" ? "key" : "password", fingerprint: fingerprint || existing?.fingerprint || null, blob_b64: blob, created_at: existing?.created_at || now, updated_at: now, last_used_at: existing?.last_used_at || null };
      cache.entries[key] = next;
      try { await persist(); }
      // Roll back only if our write is still the live value: a concurrent successful
      // mutation to the same key must not be clobbered by this failure's stale copy.
      catch (error) { if (cache.entries[key] === next) { if (existing) cache.entries[key] = existing; else delete cache.entries[key]; } throw error; }
      return key;
    },
    async getPassword(key) {
      if (!enabled) throw credentialError("credential_vault_disabled", "credential vault requires Windows", 501);
      await loadOnce();
      const entry = cache.entries[key];
      if (!entry?.blob_b64) throw credentialError("credential_missing", "no saved password for this host", 404);
      try { return Buffer.from(await dpapi("unprotect", entry.blob_b64, credentialEntropy(entry.host, entry.port, entry.username).toString("base64")), "base64").toString("utf8"); }
      catch (error) { throw credentialError(error?.code || "credential_unreadable", error?.code === "credential_unreadable" ? "已保存的密码无法在当前 Windows 账户下解密，请重新输入密码。" : error?.message || "credential decrypt failed", Number(error?.status_code) || 422); }
    },
    async touchLastUsed(key) {
      await loadOnce();
      const entry = cache.entries[key];
      if (!entry) return;
      const previous = entry.last_used_at;
      const nextTs = new Date().toISOString();
      entry.last_used_at = nextTs;
      try { await persist(); }
      catch (error) { if (entry.last_used_at === nextTs) entry.last_used_at = previous; throw error; }
    },
    async list() {
      await loadOnce();
      return Object.entries(cache.entries).map(([key, entry]) => ({ key, host: entry.host, port: entry.port, username: entry.username, auth_method: entry.auth_method, updated_at: entry.updated_at, last_used_at: entry.last_used_at }));
    },
    async delete(key) {
      await loadOnce();
      const removed = cache.entries[key];
      if (!removed) return false;
      delete cache.entries[key];
      try { await persist(); }
      // Only restore if nothing recreated the key meanwhile (a concurrent successful
      // put must not be clobbered by this failure's stale copy).
      catch (error) { if (!(key in cache.entries)) cache.entries[key] = removed; throw error; }
      return true;
    },
  };
}
