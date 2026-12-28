import { randomUUID, randomBytes, randomInt } from "node:crypto";
import { getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { COLLECTIONS, store, publicUser } from "../repositories/portal.repository.js";
import { hashPassword, verifyPassword, tokenHash, isPasswordBreached } from "../shared/password.js";
import { ensure } from "../shared/errors.js";
import { config } from "../configuration/index.js";
import {
  autoAssignMemberFromAssessment,
  syncAllUnassignedDietMembers,
} from "../diet/categories.js";
import { computeRuleBasedPlan } from "../diet/plan-recommender.js";
import { sanitizeAssessmentConditionals } from "../diet/assessment-conditionals.js";
import { runGarbageCollection } from "./gc.service.js";
import { getIndbFoodById, searchIndbFoods } from "../nutrition/nutritionEngine.js";

function parseJson(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function withPlanRecommendation(parsed) {
  if (!parsed || typeof parsed !== "object") return parsed;
  const copy = sanitizeAssessmentConditionals({ ...parsed });
  delete copy.planOptions;
  if (!copy.recommendedPlan) {
    const rec = computeRuleBasedPlan(copy);
    copy.recommendedPlan = rec.recommendedPlan;
    copy.recommendationReason = copy.recommendationReason || rec.rationale;
    copy.recommendationFocus = copy.recommendationFocus || rec.focusHighlights;
    copy.recommendationSource = copy.recommendationSource || rec.source;
  }
  if (
    !copy.planRequired ||
    (copy.source === "quick_assessment" && copy.planRequired === "Diet Chart Only")
  ) {
    copy.planRequired = copy.recommendedPlan;
  }
  return copy;
}

async function createSession(user) {
  const token = randomBytes(32).toString("hex");
  const now = Date.now();
  const hashed = tokenHash(token);
  await store.set(COLLECTIONS.SESSIONS, hashed, {
    id: hashed,
    token: hashed,
    user_id: user.id,
    expires: now + 86400000,
  });
  return { user: publicUser(user), token };
}

function todayKolkata() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function pastDaysIso(days) {
  return new Date(Date.now() - days * 86400000).toLocaleDateString("en-CA", {
    timeZone: "Asia/Kolkata",
  });
}

function slotDateKolkata(iso) {
  const ms = Date.parse(String(iso || ""));
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

export async function createNotification({
  scope = "all",
  target_user_id = "",
  target_email = "",
  type = "coach_message",
  title,
  message,
  created_by = "coach",
}) {
  const id = randomUUID();
  return await store.set(COLLECTIONS.NOTIFICATIONS, id, {
    id,
    scope: scope === "client" ? "client" : "all",
    target_user_id: scope === "client" ? String(target_user_id || "") : "",
    target_email:
      scope === "client" ? String(target_email || "").trim().toLowerCase() : "",
    type: String(type || "coach_message"),
    title: String(title || "Message from Coach").trim(),
    message: String(message || "").trim(),
    created_by: String(created_by || "coach"),
    created_at: new Date().toISOString(),
    read_by: [],
  });
}

function formatSessionTimeIST(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

export async function notifyLiveSessionRecipients(
  session,
  { mode = "started", coachName = "Coach", createdBy = "coach", recipientIdsOverride } = {},
) {
  if (!session?.id) return 0;

  if (mode === "started") {
    if (session.live_notified) return 0;
    await store.update(COLLECTIONS.LIVE_SESSIONS, session.id, {
      live_notified: true,
      live_notified_at: new Date().toISOString(),
    });
  }

  const when = formatSessionTimeIST(session.starts_at);
  const catLabel = session.category_name ? ` (${session.category_name})` : "";
  const title =
    mode === "scheduled"
      ? `Live Session Scheduled: ${session.title}`
      : `Live Session Started: ${session.title}`;
  const message =
    mode === "scheduled"
      ? `${session.category_name ? `[${session.category_name}] ` : ""}${when ? `Starts ${when}` : "Upcoming session"} (${session.minutes} mins).`
      : `${coachName || "Your coach"} is live now${catLabel}. Open Sessions to join!`;

  if (session.category_id === "all") {
    await createNotification({
      scope: "all",
      type: "live_session",
      title,
      message,
      created_by: createdBy,
    });
    return 1;
  }

  let targetIds = Array.isArray(recipientIdsOverride) ? [...recipientIdsOverride] : [];
  if (!targetIds.length) {
    const recs = await store.whereEq(
      COLLECTIONS.LIVE_SESSION_RECIPIENTS,
      "session_id",
      session.id,
    );
    targetIds = recs.map((r) => r.user_id);
  }
  if (!targetIds.length && session.category_id && !session.category_id.startsWith("health:")) {
    const members = await store.whereEq(
      COLLECTIONS.DIET_MEMBERS,
      "category_id",
      session.category_id,
    );
    targetIds = members.map((m) => m.user_id);
  }
  if (!targetIds.length && session.client_id) {
    targetIds = [session.client_id];
  }

  const uniqueIds = [...new Set(targetIds.filter(Boolean))];
  if (!uniqueIds.length) return 0;

  const users = await store.list(COLLECTIONS.USERS);
  const userMap = new Map(users.map((u) => [u.id, u]));
  let sentCount = 0;

  for (const uid of uniqueIds) {
    const clientUser = userMap.get(uid);
    if (!clientUser || clientUser.role !== "client" || Number(clientUser.active) !== 1) {
      continue;
    }
    await createNotification({
      scope: "client",
      target_user_id: clientUser.id,
      target_email: clientUser.email,
      type: "live_session",
      title,
      message,
      created_by: createdBy,
    });
    sentCount += 1;
  }
  return sentCount;
}

const resetCodes = new Map();

export const service = {
  async login({ email, password }) {
    const target = email.trim().toLowerCase();
    const u = await store.findOne(
      COLLECTIONS.USERS,
      (x) => String(x.email || "").trim().toLowerCase() === target,
    );
    ensure(
      u && Number(u.active) === 1 && verifyPassword(password, u.password),
      401,
      "Email or password is incorrect.",
    );
    return await createSession(u);
  },

  async register({ name, email, password }) {
    ensure(
      !(await isPasswordBreached(password)),
      400,
      "This password was found in a known data breach. Please click 'Suggest Strong Password' or enter a unique password.",
    );
    const normalized = email.trim().toLowerCase();
    const existing = await store.findOne(
      COLLECTIONS.USERS,
      (x) => String(x.email || "").trim().toLowerCase() === normalized,
    );
    const pubRows = await store.find(
      COLLECTIONS.PUBLIC_ASSESSMENTS,
      (r) => String(r.email || "").trim().toLowerCase() === normalized,
    );
    pubRows.sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || "")),
    );
    const hasPaidAssessment = pubRows.some((r) => r.status === "paid");

    const hashed = hashPassword(password);
    let id;
    if (existing && String(existing.password || "").startsWith("PENDING:")) {
      id = existing.id;
      await store.update(COLLECTIONS.USERS, id, {
        name: name.trim(),
        password: hashed,
        active: 1,
        enrolled: 1,
      });
    } else {
      ensure(
        !existing,
        409,
        "An account with this email already exists. Please sign in.",
      );
      id = randomUUID();
      await store.set(COLLECTIONS.USERS, id, {
        id,
        name: name.trim(),
        email: normalized,
        password: hashed,
        role: "client",
        goal: 2000,
        active: 1,
        enrolled: hasPaidAssessment ? 1 : 0,
      });
    }

    const pubAssess = pubRows[0];
    if (pubAssess?.data) {
      const existingAssess = await store.get(COLLECTIONS.HEALTH_ASSESSMENTS, id);
      if (!existingAssess) {
        await store.set(COLLECTIONS.HEALTH_ASSESSMENTS, id, {
          id,
          user_id: id,
          data: parseJson(pubAssess.data) || pubAssess.data,
          updated_at: pubAssess.updated_at || new Date().toISOString(),
        });
      }
      try {
        await autoAssignMemberFromAssessment(id, pubAssess.data, false);
      } catch {}
    }
    const u = await store.get(COLLECTIONS.USERS, id);
    return await createSession(u);
  },

  async changePassword(userId, { currentPassword, newPassword }) {
    const u = await store.get(COLLECTIONS.USERS, userId);
    ensure(u, 404, "User account not found.");
    ensure(
      verifyPassword(currentPassword, u.password),
      401,
      "Current password is incorrect.",
    );
    ensure(
      currentPassword !== newPassword,
      400,
      "New password must be different from your current password.",
    );
    ensure(
      !(await isPasswordBreached(newPassword)),
      400,
      "This password was found in a known data breach. Please choose a unique password.",
    );
    await store.update(COLLECTIONS.USERS, userId, {
      password: hashPassword(newPassword),
    });
    return { ok: true };
  },

  async forgotPassword({ email }) {
    const target = email.trim().toLowerCase();
    const u = await store.findOne(
      COLLECTIONS.USERS,
      (x) => String(x.email || "").trim().toLowerCase() === target && Number(x.active) === 1,
    );
    if (!u) {
      return {
        ok: true,
        message: "If an account exists for this email, a reset code has been sent.",
      };
    }
    const code = String(randomInt(100000, 999999));
    resetCodes.set(target, {
      codeHash: tokenHash(code),
      expires: Date.now() + 15 * 60000,
    });
    if (!config.production) {
      console.log(`[ChatHeal] Password reset code for ${target}: ${code}`);
      return {
        ok: true,
        devCode: code,
        message: "Reset code generated. Enter the 6-digit code below.",
      };
    }
    return {
      ok: true,
      message: "Reset code generated. Check your email or ask Coach Sujitha to reset it if email delivery is not configured.",
    };
  },

  async resetPassword({ email, code, newPassword }) {
    const target = email.trim().toLowerCase();
    const record = resetCodes.get(target);
    ensure(
      record && record.expires > Date.now() && record.codeHash === tokenHash(code),
      400,
      "Invalid or expired reset code. Please request a new one.",
    );
    const u = await store.findOne(
      COLLECTIONS.USERS,
      (x) => String(x.email || "").trim().toLowerCase() === target && Number(x.active) === 1,
    );
    ensure(u, 404, "Account not found.");
    ensure(
      !(await isPasswordBreached(newPassword)),
      400,
      "This password was found in a known data breach. Please choose a unique password.",
    );
    await store.update(COLLECTIONS.USERS, u.id, {
      password: hashPassword(newPassword),
    });
    await store.removeWhere(COLLECTIONS.SESSIONS, (s) => s.user_id === u.id);
    resetCodes.delete(target);
    return { ok: true };
  },

  async adminResetClientPassword(clientId, { newPassword }) {
    const u = await store.get(COLLECTIONS.USERS, clientId);
    ensure(u && u.role === "client", 404, "Client not found.");
    ensure(
      !(await isPasswordBreached(newPassword)),
      400,
      "This password was found in a known data breach. Please choose a unique password.",
    );
    await store.update(COLLECTIONS.USERS, u.id, {
      password: hashPassword(newPassword),
    });
    await store.removeWhere(COLLECTIONS.SESSIONS, (s) => s.user_id === u.id);
    return { ok: true, email: u.email };
  },

  async socialLogin({ idToken, provider }) {
    ensure(
      getApps().length > 0,
      503,
      "Social sign-in is not configured on the backend server.",
    );
    let decoded;
    try {
      decoded = await getAuth().verifyIdToken(idToken);
    } catch {
      ensure(false, 401, "Invalid or expired social sign-in token.");
    }
    const email = String(decoded.email || "").trim().toLowerCase();
    ensure(email, 400, "Social account did not return an email address.");
    let u = await store.findOne(
      COLLECTIONS.USERS,
      (x) => String(x.email || "").trim().toLowerCase() === email,
    );
    if (u) {
      ensure(Number(u.active) === 1, 403, "This account is inactive.");
      if (!u.auth_provider) {
        await store.update(COLLECTIONS.USERS, u.id, { auth_provider: provider });
      }
      return await createSession(u);
    }
    const id = randomUUID();
    const newUser = {
      id,
      name: String(decoded.name || email.split("@")[0] || "Client").slice(0, 100),
      email,
      password: "OAUTH:" + randomBytes(16).toString("hex"),
      role: "client",
      goal: 2000,
      active: 1,
      enrolled: 1,
      auth_provider: provider,
    };
    await store.set(COLLECTIONS.USERS, id, newUser);
    return await createSession(newUser);
  },

  async deleteClient(id) {
    const existing = await store.get(COLLECTIONS.USERS, id);
    ensure(existing && existing.role === "client", 404, "Client not found.");

    for (const col of [
      COLLECTIONS.SESSIONS,
      COLLECTIONS.FOOD_LOGS,
      COLLECTIONS.APPOINTMENTS,
      COLLECTIONS.LIVE_SESSION_RECIPIENTS,
      COLLECTIONS.DIET_RECIPIENTS,
      COLLECTIONS.DIET_REPORTS,
      COLLECTIONS.CARE_CHARTS,
      COLLECTIONS.CARE_WELLNESS,
      COLLECTIONS.CARE_FILES,
    ]) {
      await store.removeWhere(col, (r) => r.user_id === id);
    }
    for (const col of [
      COLLECTIONS.HEALTH_ASSESSMENTS,
      COLLECTIONS.DIET_MEMBERS,
      COLLECTIONS.CARE_PROFILES,
    ]) {
      await store.remove(col, id);
      await store.removeWhere(col, (r) => r.user_id === id);
    }
    await store.removeWhere(
      COLLECTIONS.LIVE_SESSIONS,
      (s) => s.client_id === id,
    );
    if (existing.email) {
      const emailLower = existing.email.trim().toLowerCase();
      await store.removeWhere(
        COLLECTIONS.PUBLIC_ASSESSMENTS,
        (pa) => String(pa.email || "").trim().toLowerCase() === emailLower,
      );
    }
    await store.remove(COLLECTIONS.USERS, id);
    return { ok: true };
  },

  async enrollPaidAssessmentClient(row) {
    if (!row || row.status !== "paid" || !row.email) return null;
    const email = String(row.email).trim().toLowerCase();
    const name = String(row.name || "Client").trim() || "Client";
    let u = await store.findOne(
      COLLECTIONS.USERS,
      (x) => String(x.email || "").trim().toLowerCase() === email,
    );
    const now = row.paid_at || row.updated_at || new Date().toISOString();
    if (!u) {
      const id = randomUUID();
      const tempPass = randomBytes(16).toString("hex");
      u = await store.set(COLLECTIONS.USERS, id, {
        id,
        name,
        email,
        password: "PENDING:" + hashPassword(tempPass),
        role: "client",
        goal: 2000,
        active: 1,
        enrolled: 1,
      });
    } else {
      await store.update(COLLECTIONS.USERS, u.id, { enrolled: 1 });
    }

    const targetIds = [u.id];
    if (row.linked_user_id && row.linked_user_id !== u.id) {
      const linked = await store.get(COLLECTIONS.USERS, row.linked_user_id);
      if (linked) {
        await store.update(COLLECTIONS.USERS, linked.id, { enrolled: 1 });
        targetIds.push(linked.id);
      }
    }

    for (const tid of targetIds) {
      const hasAssess = await store.get(COLLECTIONS.HEALTH_ASSESSMENTS, tid);
      if (!hasAssess && row.data) {
        await store.set(COLLECTIONS.HEALTH_ASSESSMENTS, tid, {
          id: tid,
          user_id: tid,
          data: parseJson(row.data) || row.data,
          updated_at: now,
        });
      }
      try {
        await autoAssignMemberFromAssessment(tid, row.data, false);
      } catch {}
    }
    return u;
  },

  async clients() {
    try {
      const paidAssessments = await store.whereEq(
        COLLECTIONS.PUBLIC_ASSESSMENTS,
        "status",
        "paid",
      );
      for (const pa of paidAssessments) {
        await service.enrollPaidAssessmentClient(pa);
      }
      await syncAllUnassignedDietMembers();
    } catch {}

    const day = todayKolkata();
    const weekAgo = pastDaysIso(6);

    const [users, allLogs, members, categories, healthAssessments, pubAssessments] =
      await Promise.all([
        store.list(COLLECTIONS.USERS),
        store.list(COLLECTIONS.FOOD_LOGS),
        store.list(COLLECTIONS.DIET_MEMBERS),
        store.list(COLLECTIONS.DIET_CATEGORIES),
        store.list(COLLECTIONS.HEALTH_ASSESSMENTS),
        store.list(COLLECTIONS.PUBLIC_ASSESSMENTS),
      ]);

    const foodMap = new Map();
    const resolveLogFood = async (foodId) => {
      if (foodMap.has(foodId)) return foodMap.get(foodId);
      const found =
        (await getIndbFoodById(foodId)) ||
        (await store.get(COLLECTIONS.FOODS, foodId));
      foodMap.set(foodId, found || null);
      return found || null;
    };
    const uniqueFoodIds = [...new Set(allLogs.map((l) => l.food_id).filter(Boolean))];
    await Promise.all(uniqueFoodIds.map(resolveLogFood));
    const catMap = new Map(categories.map((c) => [c.id, c]));
    const memberMap = new Map(members.map((m) => [m.user_id, m]));
    const assessMap = new Map(healthAssessments.map((a) => [a.user_id, a]));

    const enrolledClients = users
      .filter((u) => u.role === "client" && Number(u.enrolled ?? 1) === 1)
      .map((u) => publicUser(u));

    return enrolledClients.map((c) => {
      const userLogs = allLogs.filter((l) => l.user_id === c.id);
      const todayStats = { calories: 0, protein: 0, carbs: 0, fat: 0 };
      const weekDays = new Set();
      let weekCalories = 0;

      for (const l of userLogs) {
        const f = foodMap.get(l.food_id);
        if (!f) continue;
        const factor = Number(l.grams || 0) / 100;
        if (l.date === day) {
          todayStats.calories += Number(f.calories || 0) * factor;
          todayStats.protein += Number(f.protein || 0) * factor;
          todayStats.carbs += Number(f.carbs || 0) * factor;
          todayStats.fat += Number(f.fat || 0) * factor;
        }
        if (l.date >= weekAgo && l.date <= day) {
          weekCalories += Number(f.calories || 0) * factor;
          weekDays.add(l.date);
        }
      }

      const mem = memberMap.get(c.id);
      const cat = mem ? catMap.get(mem.category_id) : null;
      const emailLower = String(c.email || "").trim().toLowerCase();

      const matchingPubs = pubAssessments
        .filter(
          (pa) =>
            pa.linked_user_id === c.id ||
            String(pa.email || "").trim().toLowerCase() === emailLower,
        )
        .sort((a, b) =>
          String(b.updated_at || "").localeCompare(String(a.updated_at || "")),
        );

      const assessRow = assessMap.get(c.id) || matchingPubs[0];
      const assessment = parseJson(assessRow?.data);

      const goal = c.goal || 2000;
      const todayCal = Math.round(todayStats.calories || 0);
      const loggedDays = weekDays.size;
      const avg7dCal = loggedDays > 0 ? weekCalories / loggedDays : 0;
      const adherencePct =
        todayCal > 0
          ? Math.min(100, Math.round((todayCal / goal) * 100))
          : avg7dCal > 0
            ? Math.min(100, Math.round((avg7dCal / goal) * 100))
            : 0;
      const trailing7dPct =
        loggedDays > 0
          ? Math.min(100, Math.round((avg7dCal / goal) * 100))
          : 0;

      const paidInfo = pubAssessments
        .filter(
          (pa) =>
            pa.status === "paid" &&
            String(pa.email || "").trim().toLowerCase() === emailLower,
        )
        .sort((a, b) =>
          String(b.paid_at || "").localeCompare(String(a.paid_at || "")),
        )[0];

      return {
        ...c,
        category_id: cat?.id || "",
        category_name: cat?.name || "",
        today_calories: todayCal,
        today_protein: Math.round(todayStats.protein || 0),
        today_carbs: Math.round(todayStats.carbs || 0),
        today_fat: Math.round(todayStats.fat || 0),
        logged_days: loggedDays,
        adherence_pct: adherencePct,
        trailing_7d_pct: trailing7dPct,
        avatar: String(c.avatar || ""),
        gender: String(c.gender || assessment?.gender || ""),
        assessment,
        paid_package: paidInfo?.selected_package || "",
        paid_amount: Number(paidInfo?.amount || 0),
        paid_at: paidInfo?.paid_at || "",
      };
    });
  },

  async getAssessment(user, target) {
    const uid = user.role === "admin" && target ? target : user.id;
    const row = await store.get(COLLECTIONS.HEALTH_ASSESSMENTS, uid);
    if (row?.data) {
      const parsed = withPlanRecommendation(parseJson(row.data));
      return parsed ? { ...parsed, updated_at: row.updated_at } : null;
    }
    const targetUser = await store.get(COLLECTIONS.USERS, uid);
    const emailLower = String(targetUser?.email || "").trim().toLowerCase();
    const pubs = await store.find(
      COLLECTIONS.PUBLIC_ASSESSMENTS,
      (pa) =>
        pa.linked_user_id === uid ||
        (emailLower && String(pa.email || "").trim().toLowerCase() === emailLower),
    );
    pubs.sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || "")),
    );
    const pub = pubs[0];
    if (pub?.data) {
      const parsed = withPlanRecommendation(parseJson(pub.data));
      return parsed ? { ...parsed, updated_at: pub.updated_at } : null;
    }
    return null;
  },

  async saveAssessment(user, data) {
    const now = new Date().toISOString();
    const { planOptions: _removedPlanOptions, ...rawData } = data || {};
    const cleanData = sanitizeAssessmentConditionals(rawData);
    const computed = computeRuleBasedPlan(cleanData);
    const payload = {
      ...cleanData,
      recommendedPlan: cleanData?.recommendedPlan || computed.recommendedPlan,
      recommendationReason: cleanData?.recommendationReason || computed.rationale,
      recommendationFocus:
        cleanData?.recommendationFocus || computed.focusHighlights,
      recommendationSource: cleanData?.recommendationSource || computed.source,
      planRequired:
        cleanData?.planRequired && cleanData.planRequired !== "Diet Chart Only"
          ? cleanData.planRequired
          : cleanData?.recommendedPlan || computed.recommendedPlan,
      submittedAt: cleanData?.submittedAt || now,
    };

    await store.set(COLLECTIONS.HEALTH_ASSESSMENTS, user.id, {
      id: user.id,
      user_id: user.id,
      data: payload,
      updated_at: now,
    });

    try {
      const email = String(payload.email || user.email || "")
        .trim()
        .toLowerCase();
      const name = String(payload.fullName || user.name || "Client").trim();
      const phone = String(payload.contactNumber || payload.phone || "").trim();
      const pubs = email
        ? await store.find(
            COLLECTIONS.PUBLIC_ASSESSMENTS,
            (pa) => String(pa.email || "").trim().toLowerCase() === email,
          )
        : [];
      pubs.sort((a, b) =>
        String(b.created_at || "").localeCompare(String(a.created_at || "")),
      );
      const existingPub = pubs[0];
      if (existingPub) {
        await store.update(COLLECTIONS.PUBLIC_ASSESSMENTS, existingPub.id, {
          name,
          phone,
          data: { ...payload, email },
          linked_user_id: existingPub.linked_user_id || user.id,
          updated_at: now,
        });
      } else if (email) {
        const pubId = randomUUID();
        await store.set(COLLECTIONS.PUBLIC_ASSESSMENTS, pubId, {
          id: pubId,
          name,
          email,
          phone,
          data: { ...payload, email },
          status: "submitted",
          owner_message: "",
          recommended_package: "",
          selected_package: "",
          amount: 0,
          payment_ref: "",
          paid_at: "",
          linked_user_id: user.id,
          created_at: now,
          updated_at: now,
        });
      }
    } catch {}

    try {
      await autoAssignMemberFromAssessment(user.id, payload, true);
    } catch {}
    return { ...payload, updated_at: now };
  },

  async createClient(d) {
    const id = randomUUID();
    const created = await store.set(COLLECTIONS.USERS, id, {
      id,
      name: d.name,
      email: d.email,
      password: hashPassword(d.password),
      role: "client",
      goal: d.goal,
      active: 1,
      enrolled: 1,
      gender: String(d.gender || ""),
      avatar: String(d.avatar || ""),
    });
    return publicUser(created);
  },

  async listContent(user) {
    const all = await store.list(COLLECTIONS.LIBRARY);
    if (user.role === "admin") return all;
    return all.filter((c) => Number(c.published) === 1);
  },

  async saveContent(d, id) {
    const docData = {
      title: d.title,
      category: d.category,
      description: d.description,
      ingredients: d.ingredients,
      instructions: d.instructions,
      duration: d.duration,
      calories: d.calories,
      image: d.image,
      video_url: d.video_url,
      published: d.published,
      ritual_label: String(d.ritual_label || "").trim(),
    };
    if (id) {
      const existing = await store.get(COLLECTIONS.LIBRARY, id);
      ensure(existing, 404, "Content not found");
      return await store.set(COLLECTIONS.LIBRARY, id, { ...docData, id });
    }
    const newId = randomUUID();
    return await store.set(COLLECTIONS.LIBRARY, newId, { ...docData, id: newId });
  },

  async foods(q) {
    const needle = String(q || "").trim().toLowerCase();
    const indbRes = await searchIndbFoods({ q: needle, limit: 30 });
    const seen = new Set();
    const local = [];
    for (const f of indbRes.items) {
      const id = String(f.foodId || f.id);
      if (seen.has(id)) continue;
      seen.add(id);
      local.push(f);
    }
    if (!store.isLiveFirestore) {
      const memFoods = await store.list(COLLECTIONS.FOODS);
      for (const f of memFoods) {
        const id = String(f.foodId || f.id);
        if (seen.has(id)) continue;
        const nm = String(f.foodName || f.name || "").toLowerCase();
        if (!needle || nm.includes(needle)) {
          seen.add(id);
          local.push(f);
        }
        if (local.length >= 40) break;
      }
    }

    if (!config.usdaKey || q.length < 2) {
      return {
        items: local,
        source: "Indian Nutrient Databank (INDB) + portal foods; values per 100 g",
      };
    }

    const response = await fetch(
      "https://api.nal.usda.gov/fdc/v1/foods/search?" +
        new URLSearchParams({ api_key: config.usdaKey }),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: q,
          pageSize: 10,
          dataType: ["Foundation", "SR Legacy"],
        }),
        signal: AbortSignal.timeout(8000),
      },
    );
    ensure(response.ok, 502, "Food provider is unavailable. Try again.");
    const data = await response.json();
    for (const f of data.foods || []) {
      const val = (n) =>
        f.foodNutrients?.find((x) => x.nutrientId === n)?.value || 0;
      const row = {
        id: "usda-" + f.fdcId,
        name: f.description,
        calories: val(1008),
        protein: val(1003),
        carbs: val(1005),
        fat: val(1004),
        source: "USDA FoodData Central; per 100 g",
      };
      if (!(await store.get(COLLECTIONS.FOODS, row.id))) {
        await store.set(COLLECTIONS.FOODS, row.id, row);
      }
      local.push(row);
    }
    return { items: local, source: "Local + USDA; values per 100 g" };
  },

  async logs(user, day, target) {
    const uid = user.role === "admin" && target ? target : user.id;
    const allLogs = await store.whereEq(COLLECTIONS.FOOD_LOGS, "user_id", uid);
    const rows = [];
    for (const l of allLogs
      .filter((x) => x.date === day)
      .sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))) {
      const f =
        (await getIndbFoodById(l.food_id)) ||
        (await store.get(COLLECTIONS.FOODS, l.food_id));
      if (!f) continue;
      const factor = Number(l.grams || 0) / 100;
      rows.push({
        ...l,
        name: f.foodName || f.name,
        foodCode: f.foodCode || null,
        calories: f.calories != null ? Number(f.calories) * factor : null,
        protein: f.protein != null ? Number(f.protein) * factor : null,
        carbs: f.carbs != null ? Number(f.carbs) * factor : null,
        fat: f.fat != null ? Number(f.fat) * factor : null,
        fiber: f.fiber != null ? Number(f.fiber) * factor : null,
      });
    }
    return rows;
  },

  async addLog(user, d) {
    const found =
      (await getIndbFoodById(d.food_id)) ||
      (await store.get(COLLECTIONS.FOODS, d.food_id));
    ensure(found, 404, "Food not found");
    const id = randomUUID();
    await store.set(COLLECTIONS.FOOD_LOGS, id, {
      id,
      user_id: user.id,
      food_id: d.food_id,
      date: d.date,
      meal: d.meal,
      grams: d.grams,
      seq: Date.now(),
    });
    return { id };
  },

  async progress(user, target) {
    const uid = user.role === "admin" && target ? target : user.id;
    const end = new Date().toISOString().slice(0, 10);
    const start = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
    const allLogs = await store.whereEq(COLLECTIONS.FOOD_LOGS, "user_id", uid);
    const byDate = new Map();
    for (const l of allLogs) {
      if (l.date < start || l.date > end) continue;
      const f =
        (await getIndbFoodById(l.food_id)) ||
        (await store.get(COLLECTIONS.FOODS, l.food_id));
      if (!f) continue;
      const kcal = (Number(f.calories || 0) * Number(l.grams || 0)) / 100;
      byDate.set(l.date, (byDate.get(l.date) || 0) + kcal);
    }
    return Array.from(byDate.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, calories]) => ({ date, calories: Math.round(calories) }));
  },

  async slots() {
    await runGarbageCollection();
    const nowIso = new Date().toISOString();
    const [allSlots, allAppts, allLeaves] = await Promise.all([
      store.list(COLLECTIONS.SLOTS),
      store.list(COLLECTIONS.APPOINTMENTS),
      store.list(COLLECTIONS.COACH_LEAVES),
    ]);
    const bookedSlotIds = new Set(
      allAppts.filter((a) => a.status === "confirmed").map((a) => a.slot_id),
    );
    const adminCancelledSlotIds = new Set(
      allAppts
        .filter((a) => a.status === "cancelled" && a.cancelled_by === "admin")
        .map((a) => a.slot_id),
    );
    const leaveDates = new Set(allLeaves.map((l) => l.date));
    return allSlots
      .filter(
        (s) =>
          s.starts_at > nowIso &&
          !s.blocked_by_admin &&
          !bookedSlotIds.has(s.id) &&
          !adminCancelledSlotIds.has(s.id) &&
          !leaveDates.has(slotDateKolkata(s.starts_at)),
      )
      .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
  },

  async deleteSlot(id) {
    const slot = await store.get(COLLECTIONS.SLOTS, id);
    ensure(slot, 404, "Slot not found");
    const confirmed = await store.findOne(
      COLLECTIONS.APPOINTMENTS,
      (a) => a.slot_id === id && a.status === "confirmed",
    );
    ensure(!confirmed, 409, "Cancel the confirmed booking before removing this slot");
    await store.remove(COLLECTIONS.SLOTS, id);
    return { ok: true };
  },

  async coachLeaves() {
    const today = todayKolkata();
    const all = await store.list(COLLECTIONS.COACH_LEAVES);
    return all
      .filter((l) => l.date >= today)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  },

  async setCoachLeave({ date, message }) {
    const cleanMsg =
      String(message || "").trim() ||
      "Coach is on leave on this day. Bookings will resume on the next available date.";
    const saved = await store.set(COLLECTIONS.COACH_LEAVES, date, {
      id: date,
      date,
      message: cleanMsg,
      created_at: new Date().toISOString(),
    });
    try {
      await createNotification({
        scope: "all",
        type: "coach_leave",
        title: `Coach Leave Notice (${date})`,
        message: cleanMsg,
      });
    } catch {}
    return saved;
  },

  async removeCoachLeave(date) {
    await store.remove(COLLECTIONS.COACH_LEAVES, date);
    return { ok: true };
  },

  async notifications(user) {
    const uid = String(user?.id || "");
    const email = String(user?.email || "").trim().toLowerCase();
    const all = await store.list(COLLECTIONS.NOTIFICATIONS);
    const visible = all
      .filter((n) => {
        if (n.scope === "all") return true;
        if (uid && n.target_user_id === uid) return true;
        if (email && n.target_email && n.target_email === email) return true;
        return false;
      })
      .sort((a, b) =>
        String(b.created_at || "").localeCompare(String(a.created_at || "")),
      )
      .slice(0, 60)
      .map((n) => {
        const readBy = Array.isArray(n.read_by) ? n.read_by : [];
        return {
          id: n.id,
          scope: n.scope,
          type: n.type || "coach_message",
          title: n.title,
          message: n.message,
          created_at: n.created_at,
          unread: !readBy.includes(uid),
        };
      });
    return visible;
  },

  async markNotificationRead(user, id) {
    const uid = String(user?.id || "");
    const email = String(user?.email || "").trim().toLowerCase();
    const n = await store.get(COLLECTIONS.NOTIFICATIONS, id);
    ensure(
      n &&
        (n.scope === "all" ||
          n.target_user_id === uid ||
          (email && n.target_email === email)),
      404,
      "Notification not found",
    );
    const readBy = Array.isArray(n.read_by) ? n.read_by : [];
    if (!readBy.includes(uid)) {
      await store.update(COLLECTIONS.NOTIFICATIONS, id, {
        read_by: [...readBy, uid],
      });
    }
    return { ok: true };
  },

  async markAllNotificationsRead(user) {
    const uid = String(user?.id || "");
    const email = String(user?.email || "").trim().toLowerCase();
    const all = await store.list(COLLECTIONS.NOTIFICATIONS);
    for (const n of all) {
      const visible =
        n.scope === "all" ||
        n.target_user_id === uid ||
        (email && n.target_email === email);
      if (!visible) continue;
      const readBy = Array.isArray(n.read_by) ? n.read_by : [];
      if (!readBy.includes(uid)) {
        await store.update(COLLECTIONS.NOTIFICATIONS, n.id, {
          read_by: [...readBy, uid],
        });
      }
    }
    return { ok: true };
  },

  async sendAdminNotification(adminUser, body) {
    if (body.scope === "all") {
      const created = await createNotification({
        scope: "all",
        type: body.type,
        title: body.title,
        message: body.message,
        created_by: adminUser.id,
      });
      return { ok: true, count: 1, items: [created] };
    }
    const targetIds = [
      ...(Array.isArray(body.target_user_ids) ? body.target_user_ids : []),
      ...(body.target_user_id ? [body.target_user_id] : []),
    ];
    const uniqueIds = [...new Set(targetIds.filter(Boolean))];
    ensure(uniqueIds.length > 0, 400, "Select at least one client");
    const createdItems = [];
    for (const tid of uniqueIds) {
      const clientUser = await store.get(COLLECTIONS.USERS, tid);
      ensure(clientUser && clientUser.role === "client", 404, "Client not found");
      createdItems.push(
        await createNotification({
          scope: "client",
          target_user_id: clientUser.id,
          target_email: clientUser.email,
          type: body.type,
          title: body.title,
          message: body.message,
          created_by: adminUser.id,
        }),
      );
    }
    return { ok: true, count: createdItems.length, items: createdItems };
  },

  async sentNotifications() {
    const [all, users] = await Promise.all([
      store.list(COLLECTIONS.NOTIFICATIONS),
      store.list(COLLECTIONS.USERS),
    ]);
    const userMap = new Map(users.map((u) => [u.id, u]));
    return all
      .sort((a, b) =>
        String(b.created_at || "").localeCompare(String(a.created_at || "")),
      )
      .slice(0, 50)
      .map((n) => ({
        id: n.id,
        scope: n.scope,
        type: n.type,
        title: n.title,
        message: n.message,
        created_at: n.created_at,
        target_name:
          n.scope === "all"
            ? "All Active Clients"
            : userMap.get(n.target_user_id)?.name || n.target_email || "Client",
      }));
  },

  async createSlot(d) {
    await runGarbageCollection();
    ensure(Date.parse(d.starts_at) > Date.now(), 400, "Choose a future time");
    const end = Date.parse(d.starts_at) + d.minutes * 60000;
    const allSlots = await store.list(COLLECTIONS.SLOTS);
    ensure(
      !allSlots.some(
        (s) =>
          Date.parse(s.starts_at) < end &&
          Date.parse(s.starts_at) + s.minutes * 60000 > Date.parse(d.starts_at),
      ),
      409,
      "Slot overlaps existing availability",
    );
    const id = randomUUID();
    await store.set(COLLECTIONS.SLOTS, id, {
      id,
      starts_at: d.starts_at,
      minutes: d.minutes,
    });
    return { id };
  },

  async appointments(u) {
    await runGarbageCollection();
    const [allAppts, allSlots, allUsers, allAssess, allPub] = await Promise.all([
      store.list(COLLECTIONS.APPOINTMENTS),
      store.list(COLLECTIONS.SLOTS),
      store.list(COLLECTIONS.USERS),
      store.list(COLLECTIONS.HEALTH_ASSESSMENTS),
      store.list(COLLECTIONS.PUBLIC_ASSESSMENTS),
    ]);
    const slotMap = new Map(allSlots.map((s) => [s.id, s]));
    const userMap = new Map(allUsers.map((usr) => [usr.id, usr]));
    const assessMap = new Map(allAssess.map((a) => [a.user_id, a]));

    const filtered = allAppts
      .filter((a) =>
        u.role === "admin"
          ? true
          : a.user_id === u.id && a.status !== "cancelled",
      )
      .map((a) => {
        const s = slotMap.get(a.slot_id);
        const usr = userMap.get(a.user_id);
        if (!s || !usr) return null;
        return {
          ...a,
          starts_at: s.starts_at,
          minutes: s.minutes,
          name: usr.name,
          email: usr.email,
        };
      })
      .filter(Boolean)
      .sort((a, b) => {
        const rankA = a.status === "confirmed" ? 0 : 1;
        const rankB = b.status === "confirmed" ? 0 : 1;
        if (rankA !== rankB) return rankA - rankB;
        return String(a.starts_at).localeCompare(String(b.starts_at));
      });

    return filtered.map((row) => {
      const emailLower = String(row.email || "").trim().toLowerCase();
      const matchingPub = allPub
        .filter(
          (pa) =>
            pa.linked_user_id === row.user_id ||
            String(pa.email || "").trim().toLowerCase() === emailLower,
        )
        .sort((a, b) =>
          String(b.updated_at || "").localeCompare(String(a.updated_at || "")),
        )[0];
      const assessRow = assessMap.get(row.user_id) || matchingPub;
      const usr = userMap.get(row.user_id);
      const parsed = parseJson(assessRow?.data);
      const gender = String(usr?.gender || parsed?.gender || "");
      const avatar = String(usr?.avatar || "");
      return { ...row, gender, avatar };
    });
  },

  async book(u, d, existing) {
    const slot = await store.get(COLLECTIONS.SLOTS, d.slot_id);
    ensure(
      slot && Date.parse(slot.starts_at) > Date.now(),
      400,
      "Choose an available future slot",
    );
    ensure(
      !slot.blocked_by_admin,
      409,
      "This slot was cancelled by the coach and is no longer available",
    );
    const leaveForDay = await store.get(
      COLLECTIONS.COACH_LEAVES,
      slotDateKolkata(slot.starts_at),
    );
    ensure(
      !leaveForDay,
      400,
      leaveForDay?.message || "Coach is on leave on this date. Please choose another day.",
    );

    const slotBooked = await store.findOne(
      COLLECTIONS.APPOINTMENTS,
      (a) => a.slot_id === d.slot_id && a.status === "confirmed",
    );
    ensure(!slotBooked, 409, "Slot already booked");

    if (existing) {
      const old = await store.get(COLLECTIONS.APPOINTMENTS, existing);
      ensure(
        old && (old.user_id === u.id || u.role === "admin"),
        404,
        "Appointment not found",
      );
      ensure(
        old.status === "confirmed",
        400,
        "Only confirmed appointments can be rescheduled",
      );
      await store.update(COLLECTIONS.APPOINTMENTS, existing, {
        slot_id: d.slot_id,
        note: d.note,
      });
      return { id: existing };
    }

    const id = randomUUID();
    await store.set(COLLECTIONS.APPOINTMENTS, id, {
      id,
      user_id: u.id,
      slot_id: d.slot_id,
      status: "confirmed",
      note: d.note,
      cancel_reason: "",
      cancelled_at: "",
      cancelled_by: "",
    });
    return { id };
  },

  async cancel(u, id, reason = "") {
    const a = await store.get(COLLECTIONS.APPOINTMENTS, id);
    ensure(
      a && (u.role === "admin" || a.user_id === u.id),
      404,
      "Appointment not found",
    );
    ensure(
      a.status === "confirmed",
      400,
      "Only confirmed appointments can be cancelled",
    );
    const now = new Date().toISOString();
    await store.update(COLLECTIONS.APPOINTMENTS, id, {
      status: "cancelled",
      cancel_reason: String(reason || "").trim(),
      cancelled_at: now,
      cancelled_by: u.role === "admin" ? "admin" : "client",
    });
    if (u.role === "admin" && a.slot_id) {
      await store.update(COLLECTIONS.SLOTS, a.slot_id, {
        blocked_by_admin: 1,
        blocked_reason: String(reason || "").trim(),
      });
      try {
        const slot = await store.get(COLLECTIONS.SLOTS, a.slot_id);
        const when = slot?.starts_at
          ? new Date(slot.starts_at).toLocaleString("en-IN", {
              weekday: "short",
              day: "numeric",
              month: "short",
              hour: "numeric",
              minute: "2-digit",
              timeZone: "Asia/Kolkata",
            })
          : "your scheduled slot";
        await createNotification({
          scope: "client",
          target_user_id: a.user_id,
          type: "appointment",
          title: "Appointment Cancelled by Coach",
          message: `Your appointment (${when}) was cancelled.${reason ? ` Reason: ${String(reason).trim()}` : ""}`,
          created_by: u.id,
        });
      } catch {}
    }
    return { ok: true };
  },

  async dismissCancelledAppointment(id) {
    const a = await store.get(COLLECTIONS.APPOINTMENTS, id);
    if (a && a.status === "cancelled") {
      await store.remove(COLLECTIONS.APPOINTMENTS, id);
    }
    return { ok: true };
  },

  async live(u) {
    await runGarbageCollection();
    const [sessions, recipients, members] = await Promise.all([
      store.list(COLLECTIONS.LIVE_SESSIONS),
      store.list(COLLECTIONS.LIVE_SESSION_RECIPIENTS),
      store.list(COLLECTIONS.DIET_MEMBERS),
    ]);

    if (u.role === "admin") {
      return sessions
        .map((s) => ({
          id: s.id,
          title: s.title,
          starts_at: s.starts_at,
          minutes: s.minutes,
          client_id: s.client_id,
          room: s.room,
          category_id: s.category_id || "",
          category_name: s.category_name || "",
          meeting_url: s.meeting_url || "",
          recipient_count: recipients.filter((r) => r.session_id === s.id).length,
        }))
        .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
    }

    const userRecipientSessionIds = new Set(
      recipients.filter((r) => r.user_id === u.id).map((r) => r.session_id),
    );
    const userCatIds = new Set(
      members.filter((m) => m.user_id === u.id).map((m) => m.category_id),
    );

    return sessions
      .filter(
        (s) =>
          s.client_id === u.id ||
          userRecipientSessionIds.has(s.id) ||
          (s.category_id && userCatIds.has(s.category_id)),
      )
      .map((s) => ({
        id: s.id,
        title: s.title,
        starts_at: s.starts_at,
        minutes: s.minutes,
        client_id: s.client_id,
        room: s.room,
        category_id: s.category_id || "",
        category_name: s.category_name || "",
        meeting_url: s.meeting_url || "",
      }))
      .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
  },

  async createLive(d) {
    ensure(Date.parse(d.starts_at) > Date.now(), 400, "Choose a future time");
    const isCategory = !!(d.category_id || d.category_name);
    ensure(isCategory || d.client_id, 400, "Select a category or active client");

    const [users, members] = await Promise.all([
      store.list(COLLECTIONS.USERS),
      store.list(COLLECTIONS.DIET_MEMBERS),
    ]);
    const activeEnrolledClientIds = new Set(
      users
        .filter(
          (u) =>
            u.role === "client" &&
            Number(u.active) === 1 &&
            Number(u.enrolled ?? 1) === 1,
        )
        .map((u) => u.id),
    );

    let primaryClientId = d.client_id;
    let recipientIds = [];

    if (isCategory) {
      if (
        d.category_id &&
        !d.category_id.startsWith("health:") &&
        d.category_id !== "all"
      ) {
        recipientIds = members
          .filter(
            (m) =>
              m.category_id === d.category_id &&
              activeEnrolledClientIds.has(m.user_id),
          )
          .map((m) => m.user_id);
      }
      if (!recipientIds.length) {
        recipientIds = Array.from(activeEnrolledClientIds);
      }
      primaryClientId =
        recipientIds[0] ||
        users.find((u) => Number(u.active) === 1)?.id;
      ensure(primaryClientId, 400, "No active clients found");
    } else {
      ensure(
        activeEnrolledClientIds.has(d.client_id),
        400,
        "Select an active client",
      );
      recipientIds = [d.client_id];
    }

    const id = randomUUID();
    const seg = (n) =>
      randomBytes(n)
        .toString("base64url")
        .replace(/[^a-zA-Z0-9]/g, "x")
        .slice(0, n)
        .toLowerCase();
    const roomCode = `chatheal-${seg(3)}-${seg(4)}-${seg(3)}`;

    const sessionRecord = {
      id,
      title: d.title,
      starts_at: d.starts_at,
      minutes: d.minutes,
      client_id: primaryClientId,
      room: roomCode,
      category_id: d.category_id || "",
      category_name: d.category_name || "",
      meeting_url: d.meeting_url || "",
      live_notified: false,
    };
    await store.set(COLLECTIONS.LIVE_SESSIONS, id, sessionRecord);
    for (const uid of recipientIds) {
      const recId = `${id}_${uid}`;
      await store.set(COLLECTIONS.LIVE_SESSION_RECIPIENTS, recId, {
        id: recId,
        session_id: id,
        user_id: uid,
      });
    }
    await notifyLiveSessionRecipients(sessionRecord, {
      mode: "scheduled",
      recipientIdsOverride: recipientIds,
    });
    return { id, recipient_count: recipientIds.length };
  },

  async resolveLiveSession(idOrRoom) {
    const key = String(idOrRoom || "").trim();
    if (!key) return null;
    const byId = await store.get(COLLECTIONS.LIVE_SESSIONS, key);
    if (byId) return byId;
    const lowerKey = key.toLowerCase();
    return await store.findOne(
      COLLECTIONS.LIVE_SESSIONS,
      (x) => String(x.room || "").trim().toLowerCase() === lowerKey,
    );
  },

  async hasLiveAccess(u, s) {
    if (!s || !u) return false;
    if (u.role === "admin" || s.client_id === u.id) return true;
    const rec = await store.get(
      COLLECTIONS.LIVE_SESSION_RECIPIENTS,
      `${s.id}_${u.id}`,
    );
    if (rec) return true;
    const recs = await store.whereEq(
      COLLECTIONS.LIVE_SESSION_RECIPIENTS,
      "session_id",
      s.id,
    );
    if (recs.some((r) => r.user_id === u.id)) return true;
    if (s.category_id) {
      if (s.category_id === "all" || s.category_id.startsWith("health:")) {
        return true;
      }
      const mem = await store.get(COLLECTIONS.DIET_MEMBERS, u.id);
      if (mem && mem.category_id === s.category_id) return true;
      const mems = await store.whereEq(COLLECTIONS.DIET_MEMBERS, "user_id", u.id);
      if (mems.some((m) => m.category_id === s.category_id)) return true;
    }
    return false;
  },

  async liveByRoom(u, idOrRoom) {
    await runGarbageCollection();
    const s = await this.resolveLiveSession(idOrRoom);
    ensure(s, 404, "This live session was not found or has already ended.");
    const hasAccess = await this.hasLiveAccess(u, s);
    ensure(
      hasAccess,
      403,
      "You do not have access to this live session. Please sign in with an invited account.",
    );
    return {
      id: s.id,
      title: s.title,
      starts_at: s.starts_at,
      minutes: s.minutes,
      client_id: s.client_id,
      room: s.room,
      category_id: s.category_id || "",
      category_name: s.category_name || "",
      meeting_url: s.meeting_url || "",
    };
  },

  async join(u, idOrRoom) {
    const s = await this.resolveLiveSession(idOrRoom);
    ensure(s, 404, "Session not found");
    const hasAccess = await this.hasLiveAccess(u, s);
    ensure(hasAccess, 404, "Session not found");
    if (u.role === "admin") {
      await notifyLiveSessionRecipients(s, {
        mode: "started",
        coachName: u.name || "Coach",
        createdBy: u.id,
      });
    }
    const sessionSummary = {
      id: s.id,
      title: s.title,
      starts_at: s.starts_at,
      minutes: s.minutes,
      room: s.room,
      category_id: s.category_id || "",
      category_name: s.category_name || "",
    };
    if (s.meeting_url) {
      return { url: s.meeting_url, external: true, session: sessionSummary };
    }
    const start = Date.parse(s.starts_at);
    const end = start + s.minutes * 60000;
    if (u.role !== "admin") {
      ensure(Date.now() <= end, 400, "This live session has already ended");
      ensure(
        Date.now() >= start - 600000,
        400,
        "Join opens 10 minutes before the session",
      );
    }
    const domain = config.jitsiDomain || "meet.jit.si";
    return {
      url: "https://" + domain + "/" + s.room,
      external: false,
      session: sessionSummary,
    };
  },
};
