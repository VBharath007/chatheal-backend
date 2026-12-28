import { service } from "../services/portal.service.js";
import { rtcService } from "../services/rtc.service.js";
import { COLLECTIONS, store } from "../repositories/portal.repository.js";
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
  login: async (req, res) => {
    const { user, token } = await service.login(schemas.login.parse(req.body));
    const cookieName =
      user.role === "admin"
        ? "chatheal_admin_session"
        : "chatheal_client_session";
    res.cookie(cookieName, token, sessionCookieOpts()).json(user);
  },
  register: async (req, res) => {
    const { user, token } = await service.register(
      schemas.register.parse(req.body),
    );
    res
      .status(201)
      .cookie("chatheal_client_session", token, sessionCookieOpts())
      .json(user);
  },
  forgotPassword: async (req, res) =>
    res.json(
      await service.forgotPassword(schemas.forgotPassword.parse(req.body)),
    ),
  resetPassword: async (req, res) =>
    res.json(
      await service.resetPassword(schemas.resetPassword.parse(req.body)),
    ),
  socialLogin: async (req, res) => {
    const { user, token } = await service.socialLogin(
      schemas.socialLogin.parse(req.body),
    );
    const cookieName =
      user.role === "admin"
        ? "chatheal_admin_session"
        : "chatheal_client_session";
    res.cookie(cookieName, token, sessionCookieOpts()).json(user);
  },
  adminResetClientPassword: async (req, res) =>
    res.json(
      await service.adminResetClientPassword(
        req.params.id,
        schemas.adminResetPassword.parse(req.body),
      ),
    ),
  logout: async (req, res) => {
    await store.remove(COLLECTIONS.SESSIONS, req.sessionToken);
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
  changePassword: async (req, res) =>
    res.json(
      await service.changePassword(
        req.user.id,
        schemas.changePassword.parse(req.body),
      ),
    ),
  profile: async (req, res) => {
    const d = schemas.profile.parse(req.body);
    const patch = { name: d.name };
    if (d.avatar !== undefined) patch.avatar = d.avatar;
    if (d.gender !== undefined) patch.gender = d.gender;
    await store.update(COLLECTIONS.USERS, req.user.id, patch);
    res.json({ ...req.user, ...patch });
  },
  getAssessment: async (req, res) =>
    res.json(await service.getAssessment(req.user, req.query.user_id)),
  saveAssessment: async (req, res) =>
    res.json(await service.saveAssessment(req.user, req.body || {})),
  clients: async (req, res) => res.json(await service.clients()),
  createClient: async (req, res) =>
    res
      .status(201)
      .json(await service.createClient(schemas.client.parse(req.body))),
  updateClient: async (req, res) => {
    const d = schemas.clientUpdate.parse(req.body);
    const existing = await store.get(COLLECTIONS.USERS, req.params.id);
    if (existing && existing.role === "client") {
      const patch = {};
      if (d.goal !== undefined) patch.goal = d.goal;
      if (d.active !== undefined) patch.active = d.active;
      if (d.avatar !== undefined) patch.avatar = d.avatar;
      if (d.gender !== undefined) patch.gender = d.gender;
      if (Object.keys(patch).length) {
        await store.update(COLLECTIONS.USERS, req.params.id, patch);
      }
      if (d.active !== undefined && !d.active) {
        await store.removeWhere(
          COLLECTIONS.SESSIONS,
          (s) => s.user_id === req.params.id,
        );
      }
    }
    res.json({ ok: true });
  },
  deleteClient: async (req, res) =>
    res.json(await service.deleteClient(req.params.id)),
  content: async (req, res) => res.json(await service.listContent(req.user)),
  saveContent: async (req, res) =>
    res.json(
      await service.saveContent(schemas.content.parse(req.body), req.params.id),
    ),
  deleteContent: async (req, res) => {
    await store.remove(COLLECTIONS.LIBRARY, req.params.id);
    res.json({ ok: true });
  },
  foods: async (req, res) =>
    res.json(await service.foods(String(req.query.q || "").slice(0, 100))),
  logs: async (req, res) =>
    res.json(
      await service.logs(
        req.user,
        date.parse(req.query.date),
        req.query.user_id,
      ),
    ),
  addLog: async (req, res) =>
    res
      .status(201)
      .json(await service.addLog(req.user, schemas.log.parse(req.body))),
  deleteLog: async (req, res) => {
    const log = await store.get(COLLECTIONS.FOOD_LOGS, req.params.id);
    if (log && log.user_id === req.user.id) {
      await store.remove(COLLECTIONS.FOOD_LOGS, req.params.id);
    }
    res.json({ ok: true });
  },
  progress: async (req, res) =>
    res.json(await service.progress(req.user, req.query.user_id)),
  slots: async (req, res) => res.json(await service.slots()),
  createSlot: async (req, res) =>
    res
      .status(201)
      .json(await service.createSlot(schemas.slot.parse(req.body))),
  deleteSlot: async (req, res) =>
    res.json(await service.deleteSlot(req.params.id)),
  coachLeaves: async (req, res) => res.json(await service.coachLeaves()),
  setCoachLeave: async (req, res) =>
    res
      .status(201)
      .json(await service.setCoachLeave(schemas.coachLeave.parse(req.body))),
  removeCoachLeave: async (req, res) =>
    res.json(await service.removeCoachLeave(date.parse(req.params.date))),
  notifications: async (req, res) =>
    res.json(await service.notifications(req.user)),
  markNotificationRead: async (req, res) =>
    res.json(await service.markNotificationRead(req.user, req.params.id)),
  markAllNotificationsRead: async (req, res) =>
    res.json(await service.markAllNotificationsRead(req.user)),
  sendNotification: async (req, res) =>
    res
      .status(201)
      .json(
        await service.sendAdminNotification(
          req.user,
          schemas.notification.parse(req.body),
        ),
      ),
  sentNotifications: async (req, res) =>
    res.json(await service.sentNotifications()),
  appointments: async (req, res) =>
    res.json(await service.appointments(req.user)),
  book: async (req, res) =>
    res
      .status(201)
      .json(await service.book(req.user, schemas.appointment.parse(req.body))),
  reschedule: async (req, res) =>
    res.json(
      await service.book(
        req.user,
        schemas.appointment.parse(req.body),
        req.params.id,
      ),
    ),
  cancel: async (req, res) => {
    if (req.user?.role === "admin" && req.query?.dismiss === "1") {
      return res.json(
        await service.dismissCancelledAppointment(req.params.id),
      );
    }
    const { reason } = schemas.cancelAppointment.parse(req.body || {});
    return res.json(await service.cancel(req.user, req.params.id, reason));
  },
  live: async (req, res) => res.json(await service.live(req.user)),
  liveByRoom: async (req, res) =>
    res.json(await service.liveByRoom(req.user, req.params.room)),
  createLive: async (req, res) =>
    res
      .status(201)
      .json(await service.createLive(schemas.live.parse(req.body))),
  join: async (req, res) => res.json(await service.join(req.user, req.params.id)),
  rtcJoin: async (req, res) =>
    res.json(
      await rtcService.join(
        req.params.id,
        req.user,
        String(req.body?.peerId || req.user.id),
      ),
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
