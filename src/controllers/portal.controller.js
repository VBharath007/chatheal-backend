import { service } from "../services/portal.service.js";
import { rtcService } from "../services/rtc.service.js";
import { repo } from "../repositories/portal.repository.js";
import { schemas, date } from "../shared/schemas.js";
import { config } from "../configuration/index.js";
function sessionCookieOpts(maxAge = 86400000) {
  return {
    httpOnly: true,
    sameSite: config.production ? "none" : "lax",
    secure: config.production,
    maxAge,
    path: "/",
  };
}
export const controller = {
  login: (req, res) => {
    const { user, token } = service.login(schemas.login.parse(req.body));
    const cookieName =
      user.role === "admin"
        ? "chatheal_admin_session"
        : "chatheal_client_session";
    res.cookie(cookieName, token, sessionCookieOpts()).json(user);
  },
  register: (req, res) => {
    const { user, token } = service.register(schemas.register.parse(req.body));
    res
      .status(201)
      .cookie("chatheal_client_session", token, sessionCookieOpts())
      .json(user);
  },
  logout: (req, res) => {
    repo.run("DELETE FROM sessions WHERE token=?", req.sessionToken);
    const portal = req.headers["x-portal"];
    const clearOpts = sessionCookieOpts(0);
    if (portal === "admin") {
      res.clearCookie("chatheal_admin_session", clearOpts).json({ ok: true });
    } else if (portal === "client") {
      res.clearCookie("chatheal_client_session", clearOpts).json({ ok: true });
    } else {
      res
        .clearCookie("chatheal_session", clearOpts)
        .clearCookie("chatheal_admin_session", clearOpts)
        .clearCookie("chatheal_client_session", clearOpts)
        .json({ ok: true });
    }
  },
  me: (req, res) => res.json(req.user),
  changePassword: (req, res) =>
    res.json(
      service.changePassword(
        req.user.id,
        schemas.changePassword.parse(req.body),
      ),
    ),
  profile: (req, res) => {
    const d = schemas.profile.parse(req.body);
    repo.run("UPDATE users SET name=? WHERE id=?", d.name, req.user.id);
    res.json({ ...req.user, ...d });
  },
  getAssessment: (req, res) =>
    res.json(service.getAssessment(req.user, req.query.user_id)),
  saveAssessment: (req, res) =>
    res.json(service.saveAssessment(req.user, req.body || {})),
  clients: (req, res) => res.json(service.clients()),
  createClient: (req, res) =>
    res.status(201).json(service.createClient(schemas.client.parse(req.body))),
  updateClient: (req, res) => {
    const d = schemas.clientUpdate.parse(req.body);
    if (d.goal !== undefined)
      repo.run(
        "UPDATE users SET goal=? WHERE id=? AND role='client'",
        d.goal,
        req.params.id,
      );
    if (d.active !== undefined) {
      repo.run(
        "UPDATE users SET active=? WHERE id=? AND role='client'",
        d.active,
        req.params.id,
      );
      if (!d.active)
        repo.run("DELETE FROM sessions WHERE user_id=?", req.params.id);
    }
    res.json({ ok: true });
  },
  deleteClient: (req, res) => res.json(service.deleteClient(req.params.id)),
  content: (req, res) => res.json(service.listContent(req.user)),
  saveContent: (req, res) =>
    res.json(
      service.saveContent(schemas.content.parse(req.body), req.params.id),
    ),
  deleteContent: (req, res) => {
    repo.run("DELETE FROM content WHERE id=?", req.params.id);
    res.json({ ok: true });
  },
  foods: async (req, res) =>
    res.json(await service.foods(String(req.query.q || "").slice(0, 100))),
  logs: (req, res) =>
    res.json(
      service.logs(req.user, date.parse(req.query.date), req.query.user_id),
    ),
  addLog: (req, res) =>
    res.status(201).json(service.addLog(req.user, schemas.log.parse(req.body))),
  deleteLog: (req, res) => {
    repo.run(
      "DELETE FROM food_logs WHERE id=? AND user_id=?",
      req.params.id,
      req.user.id,
    );
    res.json({ ok: true });
  },
  progress: (req, res) =>
    res.json(service.progress(req.user, req.query.user_id)),
  slots: (req, res) => res.json(service.slots()),
  createSlot: (req, res) =>
    res.status(201).json(service.createSlot(schemas.slot.parse(req.body))),
  appointments: (req, res) => res.json(service.appointments(req.user)),
  book: (req, res) =>
    res
      .status(201)
      .json(service.book(req.user, schemas.appointment.parse(req.body))),
  reschedule: (req, res) =>
    res.json(
      service.book(
        req.user,
        schemas.appointment.parse(req.body),
        req.params.id,
      ),
    ),
  cancel: (req, res) => {
    if (req.user?.role === "admin" && req.query?.dismiss === "1") {
      return res.json(service.dismissCancelledAppointment(req.params.id));
    }
    const { reason } = schemas.cancelAppointment.parse(req.body || {});
    return res.json(service.cancel(req.user, req.params.id, reason));
  },
  live: (req, res) => res.json(service.live(req.user)),
  createLive: (req, res) =>
    res.status(201).json(service.createLive(schemas.live.parse(req.body))),
  join: (req, res) => res.json(service.join(req.user, req.params.id)),
  rtcJoin: (req, res) =>
    res.json(
      rtcService.join(req.params.id, req.user, String(req.body?.peerId || req.user.id)),
    ),
  rtcSignal: (req, res) =>
    res.json(
      rtcService.signal(req.params.id, {
        from: String(req.body?.from || req.user.id),
        to: req.body?.to ? String(req.body.to) : "*",
        type: String(req.body?.type || ""),
        payload: req.body?.payload,
      }),
    ),
  rtcPoll: (req, res) =>
    res.json(
      rtcService.poll(
        req.params.id,
        String(req.query.peerId || req.user.id),
        Number(req.query.since || 0),
      ),
    ),
  rtcLeave: (req, res) =>
    res.json(
      rtcService.leave(req.params.id, String(req.body?.peerId || req.user.id)),
    ),
};
