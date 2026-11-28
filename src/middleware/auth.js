import { repo, publicUser } from "../repositories/portal.repository.js";
import { tokenHash } from "../shared/password.js";
import { ensure } from "../shared/errors.js";

function parseCookies(header = "") {
  const map = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      map[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
  }
  return map;
}

export function optionalSession(req) {
  const cookies = parseCookies(req.headers.cookie || "");
  const portal = req.headers["x-portal"];
  const raw =
    portal === "admin"
      ? cookies.chatheal_admin_session || cookies.chatheal_session
      : portal === "client"
        ? cookies.chatheal_client_session || cookies.chatheal_session
        : cookies.chatheal_session ||
          cookies.chatheal_admin_session ||
          cookies.chatheal_client_session;
  if (!raw) return null;
  const user = repo.one(
    "SELECT users.* FROM sessions JOIN users ON users.id=sessions.user_id WHERE sessions.token=? AND sessions.expires>? AND users.active=1",
    tokenHash(raw),
    Date.now(),
  );
  return user ? publicUser(user) : null;
}

export function auth(req, res, next) {
  try {
    const cookies = parseCookies(req.headers.cookie || "");
    const portal = req.headers["x-portal"];
    const raw =
      portal === "admin"
        ? cookies.chatheal_admin_session || cookies.chatheal_session
        : portal === "client"
          ? cookies.chatheal_client_session || cookies.chatheal_session
          : cookies.chatheal_session ||
            cookies.chatheal_admin_session ||
            cookies.chatheal_client_session;
    ensure(raw, 401, "Please sign in.");
    const user = optionalSession(req);
    ensure(user, 401, "Session expired. Please sign in.");
    req.user = user;
    req.sessionToken = tokenHash(raw);
    next();
  } catch (e) {
    next(e);
  }
}

export function admin(req, res, next) {
  try {
    ensure(req.user.role === "admin", 403, "Coach access required.");
    next();
  } catch (e) {
    next(e);
  }
}
