import crypto from "node:crypto";

export const SESSION_RECOVERY_COOKIE = "rcb_session_recovery";
export const SESSION_RECOVERY_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

// One browser-level token maps to every live session that browser created, so a page
// reload can restore all of them instead of only the most recent connection.
const registry = new Map(); // token hash (hex) -> Set of live session ids

function hashKey(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function issueSessionRecovery(session, cookieHeader = "", randomBytes = crypto.randomBytes) {
  let token = recoveryTokenFromCookie(cookieHeader);
  if (!token || !/^[A-Za-z0-9_-]{40,80}$/.test(token)) token = randomBytes(32).toString("base64url");
  const key = hashKey(token);
  let set = registry.get(key);
  if (!set) { set = new Set(); registry.set(key, set); }
  set.add(session.id);
  session.recoveryKey = key;
  return token;
}

export function removeSessionRecovery(session) {
  const key = session.recoveryKey;
  if (!key) return;
  const set = registry.get(key);
  if (set) { set.delete(session.id); if (!set.size) registry.delete(key); }
  session.recoveryKey = null;
}

export function recoveryCookie(token) {
  return `${SESSION_RECOVERY_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_RECOVERY_MAX_AGE_SECONDS}`;
}

export function clearRecoveryCookie() {
  return `${SESSION_RECOVERY_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

export function recoveryTokenFromCookie(cookieHeader) {
  for (const part of String(cookieHeader || "").split(";")) {
    const [name, ...valueParts] = part.trim().split("=");
    if (name === SESSION_RECOVERY_COOKIE) return valueParts.join("=");
  }
  return null;
}

export function recoverSessions(sessions, cookieHeader) {
  const token = recoveryTokenFromCookie(cookieHeader);
  if (!token || !/^[A-Za-z0-9_-]{40,80}$/.test(token)) return [];
  const set = registry.get(hashKey(token));
  if (!set) return [];
  // Insertion order = connection order; closed sessions simply drop out.
  return [...set].map((id) => sessions.get(id)).filter(Boolean);
}
