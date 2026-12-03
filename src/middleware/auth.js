import { createHash } from "node:crypto";
import { COLLECTIONS, store } from "../database/firestore.js";

export const tokenHash = (token) =>
  createHash("sha256").update(String(token)).digest("hex");

export function parseCookies(req) {
  return Object.fromEntries(
    (req.headers.cookie || "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((p) => {
        const i = p.indexOf("=");
        return i < 0 ? [] : [p.slice(0, i), decodeURIComponent(p.slice(i + 1))];
      }),
  );
}

export async function optionalSession(req) {
  const cookies = parseCookies(req);
  const portal = String(req.headers["x-portal"] || "").toLowerCase();
  const candidates =
    portal === "admin"
      ? [cookies.chatheal_admin_session, cookies.chatheal_session]
      : portal === "client"
        ? [cookies.chatheal_client_session, cookies.chatheal_session]
        : [
            cookies.chatheal_admin_session,
            cookies.chatheal_client_session,
            cookies.chatheal_session,
          ];
  const token = candidates.find(Boolean);
  if (!token) return null;

  const session = await store.get(COLLECTIONS.SESSIONS, tokenHash(token));
  if (!session || Number(session.expires || 0) <= Date.now()) return null;

  const user = await store.get(COLLECTIONS.USERS, session.user_id);
  if (!user || Number(user.active) !== 1) return null;

  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      goal: user.goal,
      active: user.active,
    },
    tokenHash: session.token || session.id,
  };
}

export async function auth(req, res, next) {
  try {
    const resolved = await optionalSession(req);
    if (!resolved) {
      return res.status(401).json({ error: "Authentication required" });
    }
    req.user = resolved.user;
    req.sessionToken = resolved.tokenHash;
    next();
  } catch (err) {
    next(err);
  }
}

export function admin(req, res, next) {
  if (req.user?.role !== "admin")
    return res.status(403).json({ error: "Admin role required" });
  next();
}
