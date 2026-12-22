import crypto from "node:crypto";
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
const MACHINE_ID_TIMEOUT_MS = 3000;
const SCHEMA_VERSION = 1;
const WINDOWS_CIPHER = "windows-dpapi-current-user";
const LINUX_CIPHER = "linux-aes256gcm-local-key";
const MACOS_CIPHER = "macos-aes256gcm-local-key";
const POSIX_BLOB_VERSION = 1;
const POSIX_KEY_BYTES = 32;
const POSIX_IV_BYTES = 12;
const POSIX_TAG_BYTES = 16;

function detectCipher(platform) {
  if (platform === "win32") return WINDOWS_CIPHER;
  if (platform === "linux") return LINUX_CIPHER;
  if (platform === "darwin") return MACOS_CIPHER;
  return null;
}

function isPosixLocalCipher(cipher) {
  return cipher === LINUX_CIPHER || cipher === MACOS_CIPHER;
}

function readDarwinPlatformUuid() {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { stdio: ["ignore", "pipe", "ignore"] });
    } catch { return resolve(""); }
    let out = "";
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish(""); }, MACHINE_ID_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk) => { if (out.length < 16384) out += chunk; });
    child.on("error", () => finish(""));
    child.on("close", (code) => {
      if (code !== 0) return finish("");
      const match = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/i);
      finish(match ? match[1].trim() : "");
    });
  });
}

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

export function createCredentialVault(dataDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const activeCipher = detectCipher(platform);
  const enabled = Boolean(activeCipher);
  const vaultPath = path.join(dataDir, "credentials.v1.json");
  const posixKeyPath = path.join(dataDir, "credential_vault.key");
  const platformLabel = platform === "darwin" ? "macOS" : platform === "linux" ? "Linux" : "Windows";
  let cache = { schema_version: SCHEMA_VERSION, cipher: activeCipher || WINDOWS_CIPHER, entries: {} };
  let loadPromise = null;
  let posixKeyPromise = null;
  let posixSaltPromise = null;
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
          cache = { schema_version: SCHEMA_VERSION, cipher: activeCipher, entries: {} };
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

  function readPosixSalt() {
    if (!posixSaltPromise) {
      posixSaltPromise = (async () => {
        let machineId = "";
        if (typeof options.machineId === "string") {
          machineId = options.machineId.trim();
        } else if (platform === "linux") {
          for (const candidate of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
            try {
              const text = (await fs.readFile(candidate, "utf8")).trim();
              if (text) { machineId = text; break; }
            } catch {}
          }
        } else if (platform === "darwin") {
          machineId = await readDarwinPlatformUuid();
        }
        const uid = options.uid != null
          ? String(options.uid)
          : (typeof process.getuid === "function" ? String(process.getuid()) : "");
        const prefix = platform === "darwin" ? "rcb-macos-vault-v1" : "rcb-linux-vault-v1";
        return Buffer.from(`${prefix}|${machineId}|${uid}`, "utf8");
      })();
    }
    return posixSaltPromise;
  }

  async function readPosixKeyStrict() {
    const raw = await fs.readFile(posixKeyPath);
    if (raw.length !== POSIX_KEY_BYTES) {
      throw credentialError("credential_vault_unreadable", `credential vault key corrupted (expected ${POSIX_KEY_BYTES} bytes)`, 503);
    }
    return raw;
  }

  function loadOrCreatePosixKey() {
    if (!posixKeyPromise) {
      posixKeyPromise = (async () => {
        try { return await readPosixKeyStrict(); }
        catch (error) {
          if (error?.code !== "ENOENT") {
            posixKeyPromise = null;
            if (error?.status_code) throw error;
            throw credentialError("credential_vault_unreadable", `credential vault key unreadable: ${error?.message || error}`, 503);
          }
        }
        // Atomic create-if-absent: write full 32 bytes to a 0600 temp file, then
        // link() into place so concurrent writers never clobber or leave a short key.
        let tmp;
        try {
          await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
          const generated = crypto.randomBytes(POSIX_KEY_BYTES);
          tmp = `${posixKeyPath}.${crypto.randomBytes(8).toString("hex")}.tmp`;
          await fs.writeFile(tmp, generated, { mode: 0o600 });
          try {
            await fs.link(tmp, posixKeyPath);
            return generated;
          } catch (linkError) {
            if (linkError?.code === "EEXIST") return await readPosixKeyStrict();
            throw linkError;
          }
        } catch (error) {
          posixKeyPromise = null;
          if (error?.status_code) throw error;
          throw credentialError("credential_crypto_unavailable", `credential vault key init failed: ${error?.message || error}`, 503);
        } finally {
          try { if (tmp) await fs.unlink(tmp); } catch {}
        }
      })();
    }
    return posixKeyPromise;
  }

  async function loadExistingPosixKey() {
    if (posixKeyPromise) return posixKeyPromise;
    try {
      const key = await readPosixKeyStrict();
      posixKeyPromise = Promise.resolve(key);
      return key;
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw credentialError("credential_unreadable", "本机凭据密钥文件缺失，无法解密已保存的密码，请重新输入密码。", 422);
      }
      if (error?.status_code) throw error;
      throw credentialError("credential_vault_unreadable", `credential vault key unreadable: ${error?.message || error}`, 503);
    }
  }

  async function posixProtect(password, target) {
    const masterKey = await loadOrCreatePosixKey();
    const salt = await readPosixSalt();
    const aad = credentialEntropy(target.host, target.port, target.username);
    const derived = Buffer.from(crypto.hkdfSync("sha256", masterKey, salt, aad, POSIX_KEY_BYTES));
    try {
      const iv = crypto.randomBytes(POSIX_IV_BYTES);
      const cipher = crypto.createCipheriv("aes-256-gcm", derived, iv);
      cipher.setAAD(aad);
      const ct = Buffer.concat([cipher.update(Buffer.from(String(password), "utf8")), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([Buffer.from([POSIX_BLOB_VERSION]), iv, tag, ct]).toString("base64");
    } finally {
      derived.fill(0);
    }
  }

  async function posixUnprotect(blobB64, target) {
    const raw = Buffer.from(String(blobB64 || ""), "base64");
    const minLen = 1 + POSIX_IV_BYTES + POSIX_TAG_BYTES;
    if (raw.length < minLen || raw[0] !== POSIX_BLOB_VERSION) {
      throw credentialError("credential_unreadable", "已保存的密码格式无效，请重新输入密码。", 422);
    }
    const iv = raw.subarray(1, 1 + POSIX_IV_BYTES);
    const tag = raw.subarray(1 + POSIX_IV_BYTES, minLen);
    const ct = raw.subarray(minLen);
    const masterKey = await loadExistingPosixKey();
    const salt = await readPosixSalt();
    const aad = credentialEntropy(target.host, target.port, target.username);
    const derived = Buffer.from(crypto.hkdfSync("sha256", masterKey, salt, aad, POSIX_KEY_BYTES));
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", derived, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
      return pt.toString("utf8");
    } catch {
      throw credentialError("credential_unreadable", `已保存的密码无法在当前 ${platformLabel} 账户下解密，请重新输入密码。`, 422);
    } finally {
      derived.fill(0);
    }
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
    cipher: activeCipher,
    bindingKey: (host, port, username) => { const target = normalizeTarget({ host, port, username }); return `${target.host}|${target.port}|${target.username}`; },
    async has(key) { await loadOnce(); return Boolean(cache.entries[key]); },
    async put({ host, port, username, authMethod, password, fingerprint }) {
      if (!enabled) throw credentialError("credential_vault_disabled", "credential vault requires Windows, Linux, or macOS", 501);
      await loadOnce();
      const target = normalizeTarget({ host, port, username });
      const key = `${target.host}|${target.port}|${target.username}`;
      const blob = activeCipher === WINDOWS_CIPHER
        ? await dpapi("protect", Buffer.from(String(password), "utf8").toString("base64"), credentialEntropy(target.host, target.port, target.username).toString("base64"))
        : await posixProtect(password, target);
      const now = new Date().toISOString();
      const existing = cache.entries[key];
      const next = { host: target.host, port: target.port, username: target.username, auth_method: authMethod === "key" ? "key" : "password", cipher: activeCipher, fingerprint: fingerprint || existing?.fingerprint || null, blob_b64: blob, created_at: existing?.created_at || now, updated_at: now, last_used_at: existing?.last_used_at || null };
      cache.cipher = activeCipher;
      cache.entries[key] = next;
      try { await persist(); }
      // Roll back only if our write is still the live value: a concurrent successful
      // mutation to the same key must not be clobbered by this failure's stale copy.
      catch (error) { if (cache.entries[key] === next) { if (existing) cache.entries[key] = existing; else delete cache.entries[key]; } throw error; }
      return key;
    },
    async getPassword(key) {
      if (!enabled) throw credentialError("credential_vault_disabled", "credential vault requires Windows, Linux, or macOS", 501);
      await loadOnce();
      const entry = cache.entries[key];
      if (!entry?.blob_b64) throw credentialError("credential_missing", "no saved password for this host", 404);
      const entryCipher = entry.cipher || cache.cipher || WINDOWS_CIPHER;
      if (entryCipher !== activeCipher) {
        throw credentialError("credential_unreadable", "已保存的密码由其他系统的加密后端生成，无法在当前系统解密，请重新输入密码。", 422);
      }
      if (isPosixLocalCipher(activeCipher)) {
        return posixUnprotect(entry.blob_b64, entry);
      }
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
