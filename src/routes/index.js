import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { controller as c } from "../controllers/portal.controller.js";
import { auth, admin, optionalSession } from "../middleware/auth.js";
import { diet } from "../diet/routes.js";
import { nutritionRoutes } from "../nutrition/routes.js";
import { publicAssessmentRoutes } from "./public-assessments.js";
import { uploadRoutes } from "./uploads.js";
export const routes = Router();
routes.use(publicAssessmentRoutes);
routes.use(uploadRoutes);
routes.post("/auth/login", rateLimit({ windowMs: 900000, limit: 20 }), c.login);
routes.post("/auth/register", rateLimit({ windowMs: 900000, limit: 10 }), c.register);
routes.post("/auth/forgot-password", rateLimit({ windowMs: 900000, limit: 10 }), c.forgotPassword);
routes.post("/auth/reset-password", rateLimit({ windowMs: 900000, limit: 10 }), c.resetPassword);
routes.get("/auth/social/config", (_req, res) => {
  res.json({
    apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || process.env.FIREBASE_WEB_API_KEY || "",
    authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || (process.env.FIREBASE_PROJECT_ID ? `${process.env.FIREBASE_PROJECT_ID}.firebaseapp.com` : ""),
    projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || "",
    storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || "",
    messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || "",
    appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || "",
  });
});
routes.post("/auth/social", rateLimit({ windowMs: 900000, limit: 20 }), c.socialLogin);
routes.get("/auth/session", async (req, res, next) => {
  try {
    const session = await optionalSession(req);
    res.json({ user: session?.user || null });
  } catch (err) {
    next(err);
  }
});
routes.use(auth);
routes.use("/diet", diet);
routes.use("/nutrition", nutritionRoutes);
routes.get("/auth/me", c.me);
routes.post("/auth/change-password", c.changePassword);
routes.post("/auth/logout", c.logout);
routes.patch("/profile", c.profile);
routes.get("/assessment", c.getAssessment);
routes.put("/assessment", c.saveAssessment);
routes.get("/clients", admin, c.clients);
routes.post("/clients", admin, c.createClient);
routes.patch("/clients/:id", admin, c.updateClient);
routes.post("/clients/:id/reset-password", admin, c.adminResetClientPassword);
routes.delete("/clients/:id", admin, c.deleteClient);
routes.get("/content", c.content);
routes.post("/content", admin, c.saveContent);
routes.put("/content/:id", admin, c.saveContent);
routes.delete("/content/:id", admin, c.deleteContent);
routes.get("/foods", c.foods);
routes.get("/logs", c.logs);
routes.post("/logs", c.addLog);
routes.delete("/logs/:id", c.deleteLog);
routes.get("/progress", c.progress);
routes.get("/slots", c.slots);
routes.post("/slots", admin, c.createSlot);
routes.delete("/slots/:id", admin, c.deleteSlot);
routes.get("/coach-leaves", c.coachLeaves);
routes.post("/coach-leaves", admin, c.setCoachLeave);
routes.delete("/coach-leaves/:date", admin, c.removeCoachLeave);
routes.get("/notifications", c.notifications);
routes.post("/notifications/read-all", c.markAllNotificationsRead);
routes.post("/notifications/:id/read", c.markNotificationRead);
routes.post("/notifications", admin, c.sendNotification);
routes.get("/notifications/sent", admin, c.sentNotifications);
routes.get("/appointments", c.appointments);
routes.post("/appointments", c.book);
routes.patch("/appointments/:id", c.reschedule);
routes.delete("/appointments/:id", c.cancel);
routes.get("/live-sessions", c.live);
routes.get("/live-sessions/room/:room", c.liveByRoom);
routes.post("/live-sessions", admin, c.createLive);
routes.get("/live-sessions/:id/join", c.join);
routes.post("/live-sessions/:id/rtc/join", c.rtcJoin);
routes.post("/live-sessions/:id/rtc/signal", c.rtcSignal);
routes.get("/live-sessions/:id/rtc/poll", c.rtcPoll);
routes.post("/live-sessions/:id/rtc/leave", c.rtcLeave);
