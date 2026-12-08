export async function authorizeTusRequest(request, uploadId, { getSession, transferStore, authorizeBrowser }) {
  const sessionId = request.headers.get("x-rcb-session");
  if (!sessionId) throw { status_code: 401, body: "SSH session header required" };
  let session;
  try { session = getSession(sessionId); }
  catch { throw { status_code: 401, body: "SSH session is unavailable" }; }

  // Uploads are a cockpit feature: a session id alone (visible in listings to any
  // local process) must not grant remote writes — require the browser recovery cookie.
  if (authorizeBrowser && !authorizeBrowser(session, request)) throw { status_code: 403, body: "browser recovery cookie required for this session" };

  // On POST, tus supplies the newly generated ID before the store record exists.
  if (uploadId && String(request.method || "").toUpperCase() !== "POST") await transferStore.rebind(uploadId, session);
  return session;
}

