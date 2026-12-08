import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { loadOrCreateKey } from "./auth.mjs";

const SCOPES = new Set(["status:read", "jobs:read", "jobs:execute", "jobs:cancel", "files:read", "files:write", "tasks:read", "tasks:execute", "tasks:cancel", "tasks:delete"]);

function validateBinding(binding) { if (!binding || typeof binding !== "object" || typeof binding.host !== "string" || !binding.host.trim() || binding.host.length > 255 || !Number.isInteger(binding.port) || binding.port < 1 || binding.port > 65535 || typeof binding.username !== "string" || !binding.username || binding.username.length > 64 || typeof binding.fingerprint !== "string" || !/^SHA256:[A-Za-z0-9+/]{20,}={0,2}$/.test(binding.fingerprint)) throw new Error("binding requires a valid host, port, username, and SHA256 fingerprint"); return { host: binding.host.trim(), port: binding.port, username: binding.username, fingerprint: binding.fingerprint }; }
function validateTtl(ttl) { if (!Number.isInteger(ttl) || ttl < 60 || ttl > 86400) throw new Error("ttl_seconds must be between 60 and 86400"); return ttl; }

export async function createControlPlane({ dataDir }) {
  const key = await loadOrCreateKey(path.join(dataDir, "control_signing.key"));
  const grantsPath = path.join(dataDir, "control_grants.json");
  const grants = new Map(Object.entries(JSON.parse(await fs.readFile(grantsPath, "utf8").catch((error) => error.code === "ENOENT" ? "{}" : Promise.reject(error)))));
  // Serialize writes (random temp name): concurrent grant/renew/revoke used to race on a
  // single fixed .tmp path, which fails on Windows (EPERM/ENOENT).
  let saveChain = Promise.resolve();
  function prunedEntries() {
    const cutoff = Math.floor(Date.now() / 1000) - 86400;
    const now = Math.floor(Date.now() / 1000);
    for (const [id, grant] of grants) {
      const dead = grant.revoked || grant.exp < now;
      if (dead && grant.exp < cutoff) grants.delete(id);
    }
    return Object.fromEntries(grants);
  }
  function save() {
    const run = saveChain.then(async () => {
      await fs.mkdir(dataDir, { recursive: true });
      const tmp = `${grantsPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(prunedEntries()), { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmp, grantsPath);
    });
    saveChain = run.catch(() => {});
    return run;
  }
  function grantResult(id, grant) { const claims = { jti: id, binding: grant.binding, scopes: grant.scopes, exp: grant.exp }; const encoded = Buffer.from(JSON.stringify(claims)).toString("base64url"); const signature = crypto.createHmac("sha256", key).update(encoded).digest("base64url"); return { grant_id: id, token: `${encoded}.${signature}`, expires_at: grant.exp, scopes: grant.scopes }; }
  function createGrant(binding, requested, ttl = 86400) { const checked = validateBinding(binding); if (!Array.isArray(requested) || !requested.length || requested.some((scope) => !SCOPES.has(scope))) throw new Error("unsupported scope"); validateTtl(ttl); const id = `grant-${crypto.randomBytes(18).toString("base64url")}`; const grant = { binding: checked, scopes: [...new Set(requested)].sort(), exp: Math.floor(Date.now() / 1000) + ttl, revoked: false }; grants.set(id, grant); return grantResult(id, grant); }
  function renewGrant(id, binding, ttl = 86400) { const checked = validateBinding(binding); validateTtl(ttl); const grant = grants.get(id); if (!grant) throw new Error("unknown grant"); if (grant.revoked) throw new Error("grant is revoked"); if (JSON.stringify(grant.binding) !== JSON.stringify(checked)) throw new Error("grant is bound to another session"); grant.exp = Math.floor(Date.now() / 1000) + ttl; return grantResult(id, grant); }
  function activeGrant(binding) { const checked = validateBinding(binding); return [...grants.entries()].filter(([, grant]) => !grant.revoked && grant.exp > Date.now() / 1000 && JSON.stringify(grant.binding) === JSON.stringify(checked)).sort((a, b) => b[1].exp - a[1].exp)[0] || null; }
  // In-memory flip is synchronous: callers must revoke BEFORE any awaited teardown so
  // in-flight authorizations cannot adopt (or mint work under) a dying grant.
  function revokeBindingInMemory(checked) {
    let count = 0;
    for (const grant of grants.values()) {
      if (!grant.revoked && JSON.stringify(grant.binding) === JSON.stringify(checked)) { grant.revoked = true; count += 1; }
    }
    return count;
  }
  function verifyToken(token, binding, scope) { if (typeof token !== "string" || token.split(".").length !== 2) throw new Error("invalid capability token"); const [encoded, supplied] = token.split("."); const expected = crypto.createHmac("sha256", key).update(encoded).digest("base64url"); const suppliedBuffer = Buffer.from(supplied); const expectedBuffer = Buffer.from(expected); if (suppliedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)) throw new Error("invalid capability signature"); let claims; try { claims = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); } catch { throw new Error("invalid capability claims"); } const checked = validateBinding(binding); const grant = grants.get(claims.jti); if (!grant || grant.revoked || grant.exp <= Date.now() / 1000 || claims.exp !== grant.exp || JSON.stringify(grant.binding) !== JSON.stringify(checked) || JSON.stringify(claims.binding) !== JSON.stringify(checked)) throw new Error("capability is expired, revoked, or bound to another session"); if (scope != null && (!SCOPES.has(scope) || !grant.scopes.includes(scope))) throw new Error("capability does not include the requested scope"); return claims; }
  return {
    async grant(binding, scopes, ttlSeconds = 86400) { const checked = validateBinding(binding); // one active grant per binding: minting must not leave older grants behind, or a later toggle-off that revokes only the newest id silently resurrects Agent access
      const prior = revokeBindingInMemory(checked); const result = createGrant(checked, scopes, ttlSeconds); await save(); return result; },
    async renew(grantId, binding, ttlSeconds = 86400) { const result = renewGrant(grantId, binding, ttlSeconds); await save(); return result; },
    async authorize(binding) { const grant = activeGrant(binding); return { authorized: Boolean(grant), grant: grant ? { grant_id: grant[0], ...grant[1] } : null }; },
    async verify(token, binding, scope) { return { authorized: true, claims: verifyToken(token, binding, scope) }; },
    async revoke(grantId) { const grant = grants.get(grantId); if (!grant) throw new Error("unknown grant"); grant.revoked = true; await save(); return { revoked: true }; },
    async revokeBinding(binding) { const checked = validateBinding(binding); const count = revokeBindingInMemory(checked); if (count) await save(); return { revoked: count }; },
  };
}
