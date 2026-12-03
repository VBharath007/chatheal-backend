import { randomUUID, randomBytes } from "node:crypto";
import { repo, publicUser } from "../repositories/portal.repository.js";
import { hashPassword, verifyPassword, tokenHash } from "../shared/password.js";
import { ensure } from "../shared/errors.js";
import { config } from "../configuration/index.js";
import { autoAssignMemberFromAssessment, syncAllUnassignedDietMembers } from "../diet/categories.js";
import { computeRuleBasedPlan } from "../diet/plan-recommender.js";
import { sanitizeAssessmentConditionals } from "../diet/assessment-conditionals.js";
import { runGarbageCollection } from "./gc.service.js";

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
  if (!copy.planRequired || (copy.source === "quick_assessment" && copy.planRequired === "Diet Chart Only")) {
    copy.planRequired = copy.recommendedPlan;
  }
  return copy;
}
function createSession(user) {
  const token = randomBytes(32).toString("hex");
  repo.run("DELETE FROM sessions WHERE expires<?", Date.now());
  repo.run(
    "INSERT INTO sessions VALUES (?,?,?)",
    tokenHash(token),
    user.id,
    Date.now() + 86400000,
  );
  return { user: publicUser(user), token };
}

export const service = {
  login({ email, password }) {
    const u = repo.one(
      "SELECT * FROM users WHERE LOWER(email)=?",
      email.trim().toLowerCase(),
    );
    ensure(
      u && u.active && verifyPassword(password, u.password),
      401,
      "Email or password is incorrect.",
    );
    return createSession(u);
  },
  register({ name, email, password }) {
    const normalized = email.trim().toLowerCase();
    const existing = repo.one(
      "SELECT id, password FROM users WHERE LOWER(email)=?",
      normalized,
    );
    const hasPaidAssessment = Boolean(
      repo.one(
        "SELECT 1 AS ok FROM public_assessments WHERE LOWER(email)=? AND status='paid' LIMIT 1",
        normalized,
      ),
    );
    const hashed = hashPassword(password);
    let id;
    if (existing && String(existing.password || "").startsWith("PENDING:")) {
      id = existing.id;
      repo.run(
        "UPDATE users SET name=?, password=?, active=1, enrolled=1 WHERE id=?",
        name.trim(),
        hashed,
        id,
      );
    } else {
      ensure(
        !existing,
        409,
        "An account with this email already exists. Please sign in.",
      );
      id = randomUUID();
      repo.run(
        "INSERT INTO users(id,name,email,password,role,goal,active,enrolled) VALUES (?,?,?,?,?,?,?,?)",
        id,
        name.trim(),
        normalized,
        hashed,
        "client",
        2000,
        1,
        hasPaidAssessment ? 1 : 0,
      );
    }
    const pubAssess = repo.one(
      "SELECT data, updated_at FROM public_assessments WHERE LOWER(email)=? ORDER BY created_at DESC LIMIT 1",
      normalized,
    );
    if (pubAssess?.data) {
      repo.run(
        "INSERT OR IGNORE INTO health_assessments(user_id, data, updated_at) VALUES (?,?,?)",
        id,
        pubAssess.data,
        pubAssess.updated_at || new Date().toISOString(),
      );
      try {
        autoAssignMemberFromAssessment(id, pubAssess.data, false);
      } catch {}
    }
    const u = repo.one("SELECT * FROM users WHERE id=?", id);
    return createSession(u);
  },
  changePassword(userId, { currentPassword, newPassword }) {
    const u = repo.one("SELECT id, password FROM users WHERE id=?", userId);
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
    repo.run(
      "UPDATE users SET password=? WHERE id=?",
      hashPassword(newPassword),
      userId,
    );
    return { ok: true };
  },
  deleteClient(id) {
    const existing = repo.one(
      "SELECT id, email FROM users WHERE id=? AND role='client'",
      id,
    );
    ensure(existing, 404, "Client not found.");
    repo.transaction(() => {
      for (const table of [
        "sessions",
        "health_assessments",
        "food_logs",
        "appointments",
        "live_session_recipients",
        "diet_members",
        "diet_recipients",
        "diet_reports",
        "care_charts",
        "care_wellness",
        "care_files",
        "care_profiles",
      ]) {
        try {
          repo.run(`DELETE FROM ${table} WHERE user_id=?`, id);
        } catch {}
      }
      try {
        repo.run("DELETE FROM live_sessions WHERE client_id=?", id);
      } catch {}
      try {
        if (existing.email) {
          repo.run(
            "DELETE FROM public_assessments WHERE LOWER(email)=?",
            existing.email.trim().toLowerCase(),
          );
        }
      } catch {}
      repo.run("DELETE FROM users WHERE id=? AND role='client'", id);
    });
    return { ok: true };
  },
  enrollPaidAssessmentClient(row) {
    if (!row || row.status !== "paid" || !row.email) return null;
    const email = String(row.email).trim().toLowerCase();
    const name = String(row.name || "Client").trim() || "Client";
    let u = repo.one("SELECT id, email FROM users WHERE LOWER(email)=?", email);
    const now = row.paid_at || row.updated_at || new Date().toISOString();
    if (!u) {
      const id = randomUUID();
      const tempPass = randomBytes(16).toString("hex");
      repo.run(
        "INSERT INTO users(id,name,email,password,role,goal,active,enrolled) VALUES (?,?,?,?,?,?,?,?)",
        id,
        name,
        email,
        "PENDING:" + hashPassword(tempPass),
        "client",
        2000,
        1,
        1,
      );
      u = { id, email };
    } else {
      repo.run("UPDATE users SET enrolled=1 WHERE id=?", u.id);
    }
    const targetIds = [u.id];
    if (row.linked_user_id && row.linked_user_id !== u.id) {
      const linked = repo.one("SELECT id FROM users WHERE id=?", row.linked_user_id);
      if (linked) {
        repo.run("UPDATE users SET enrolled=1 WHERE id=?", linked.id);
        targetIds.push(linked.id);
      }
    }
    for (const tid of targetIds) {
      const hasAssess = repo.one(
        "SELECT user_id FROM health_assessments WHERE user_id=?",
        tid,
      );
      if (!hasAssess && row.data) {
        const dataStr =
          typeof row.data === "string" ? row.data : JSON.stringify(row.data);
        repo.run(
          "INSERT OR IGNORE INTO health_assessments(user_id, data, updated_at) VALUES (?,?,?)",
          tid,
          dataStr,
          now,
        );
      }
      try {
        autoAssignMemberFromAssessment(tid, row.data, false);
      } catch {}
    }
    return u;
  },
  clients() {
    try {
      const paidAssessments = repo.all(
        "SELECT * FROM public_assessments WHERE status='paid'",
      );
      for (const pa of paidAssessments) {
        service.enrollPaidAssessmentClient(pa);
      }
      syncAllUnassignedDietMembers();
    } catch {}
    const day = new Date().toLocaleDateString("en-CA", {
      timeZone: "Asia/Kolkata",
    });
    const weekAgo = new Date(Date.now() - 6 * 86400000).toLocaleDateString(
      "en-CA",
      { timeZone: "Asia/Kolkata" },
    );
    const list = repo.all(
      "SELECT id,name,email,role,goal,active FROM users WHERE role=? AND enrolled=1",
      "client",
    );
    return list.map((c) => {
      const todayStats = repo.one(
        `SELECT COALESCE(SUM(f.calories*l.grams/100),0) calories,
                COALESCE(SUM(f.protein*l.grams/100),0) protein,
                COALESCE(SUM(f.carbs*l.grams/100),0) carbs,
                COALESCE(SUM(f.fat*l.grams/100),0) fat
         FROM food_logs l JOIN foods f ON f.id=l.food_id
         WHERE l.user_id=? AND l.date=?`,
        c.id,
        day,
      ) || { calories: 0, protein: 0, carbs: 0, fat: 0 };

      const weekStats = repo.one(
        `SELECT COALESCE(SUM(f.calories*l.grams/100),0) calories,
                COUNT(DISTINCT l.date) logged_days
         FROM food_logs l JOIN foods f ON f.id=l.food_id
         WHERE l.user_id=? AND l.date>=? AND l.date<=?`,
        c.id,
        weekAgo,
        day,
      ) || { calories: 0, logged_days: 0 };

      const cat = repo.one(
        `SELECT dc.id, dc.name FROM diet_members dm
         JOIN diet_categories dc ON dc.id=dm.category_id
         WHERE dm.user_id=? LIMIT 1`,
        c.id,
      );
      let assessRow = repo.one(
        "SELECT data, updated_at FROM health_assessments WHERE user_id=?",
        c.id,
      );
      if (!assessRow?.data) {
        assessRow = repo.one(
          "SELECT data, updated_at FROM public_assessments WHERE linked_user_id=? OR LOWER(email)=? ORDER BY updated_at DESC LIMIT 1",
          c.id,
          String(c.email || "").trim().toLowerCase(),
        );
      }
      let assessment = null;
      if (assessRow?.data) {
        try {
          assessment = JSON.parse(assessRow.data);
        } catch {}
      }

      const goal = c.goal || 2000;
      const todayCal = Math.round(todayStats.calories || 0);
      const loggedDays = weekStats.logged_days || 0;
      const avg7dCal = loggedDays > 0 ? weekStats.calories / loggedDays : 0;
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

      const paidInfo = repo.one(
        "SELECT selected_package, amount, paid_at FROM public_assessments WHERE LOWER(email)=? AND status='paid' ORDER BY paid_at DESC LIMIT 1",
        String(c.email || "").trim().toLowerCase(),
      );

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
        gender: String(assessment?.gender || ""),
        assessment,
        paid_package: paidInfo?.selected_package || "",
        paid_amount: Number(paidInfo?.amount || 0),
        paid_at: paidInfo?.paid_at || "",
      };
    });
  },
  getAssessment(user, target) {
    const uid = user.role === "admin" && target ? target : user.id;
    const row = repo.one(
      "SELECT data, updated_at FROM health_assessments WHERE user_id=?",
      uid,
    );
    if (row?.data) {
      try {
        const parsed = withPlanRecommendation(JSON.parse(row.data));
        return { ...parsed, updated_at: row.updated_at };
      } catch {
        return null;
      }
    }
    const targetUser = repo.one("SELECT email FROM users WHERE id=?", uid);
    const pub = targetUser?.email
      ? repo.one(
          "SELECT data, updated_at FROM public_assessments WHERE linked_user_id=? OR LOWER(email)=? ORDER BY created_at DESC LIMIT 1",
          uid,
          String(targetUser.email).trim().toLowerCase(),
        )
      : repo.one(
          "SELECT data, updated_at FROM public_assessments WHERE linked_user_id=? ORDER BY created_at DESC LIMIT 1",
          uid,
        );
    if (pub?.data) {
      try {
        const parsed = withPlanRecommendation(JSON.parse(pub.data));
        return { ...parsed, updated_at: pub.updated_at };
      } catch {
        return null;
      }
    }
    return null;
  },
  saveAssessment(user, data) {
    const now = new Date().toISOString();
    const { planOptions: _removedPlanOptions, ...rawData } = data || {};
    const cleanData = sanitizeAssessmentConditionals(rawData);
    const computed = computeRuleBasedPlan(cleanData);
    const payload = {
      ...cleanData,
      recommendedPlan: cleanData?.recommendedPlan || computed.recommendedPlan,
      recommendationReason: cleanData?.recommendationReason || computed.rationale,
      recommendationFocus: cleanData?.recommendationFocus || computed.focusHighlights,
      recommendationSource: cleanData?.recommendationSource || computed.source,
      planRequired:
        cleanData?.planRequired && cleanData.planRequired !== "Diet Chart Only"
          ? cleanData.planRequired
          : cleanData?.recommendedPlan || computed.recommendedPlan,
      submittedAt: cleanData?.submittedAt || now,
    };
    repo.run(
      "INSERT INTO health_assessments(user_id, data, updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at",
      user.id,
      JSON.stringify(payload),
      now,
    );
    try {
      const email = String(payload.email || user.email || "").trim().toLowerCase();
      const name = String(payload.fullName || user.name || "Client").trim();
      const phone = String(payload.contactNumber || payload.phone || "").trim();
      const existingPub = repo.one(
        "SELECT id FROM public_assessments WHERE LOWER(email)=? ORDER BY created_at DESC LIMIT 1",
        email,
      );
      if (existingPub) {
        repo.run(
          "UPDATE public_assessments SET name=?, phone=?, data=?, linked_user_id=COALESCE(NULLIF(linked_user_id,''), ?), updated_at=? WHERE id=?",
          name,
          phone,
          JSON.stringify({ ...payload, email }),
          user.id,
          now,
          existingPub.id,
        );
      } else if (email) {
        repo.run(
          "INSERT INTO public_assessments(id,name,email,phone,data,status,linked_user_id,created_at,updated_at) VALUES (?,?,?,?,?,'submitted',?,?,?)",
          randomUUID(),
          name,
          email,
          phone,
          JSON.stringify({ ...payload, email }),
          user.id,
          now,
          now,
        );
      }
    } catch {}
    try {
      autoAssignMemberFromAssessment(user.id, payload, true);
    } catch {}
    return { ...payload, updated_at: now };
  },
  createClient(d) {
    const id = randomUUID();
    repo.run(
      "INSERT INTO users(id,name,email,password,role,goal) VALUES (?,?,?,?,?,?)",
      id,
      d.name,
      d.email,
      hashPassword(d.password),
      "client",
      d.goal,
    );
    return publicUser(repo.one("SELECT * FROM users WHERE id=?", id));
  },
  listContent(user) {
    return repo.all(
      "SELECT * FROM content" +
        (user.role === "admin" ? "" : " WHERE published=1"),
    );
  },
  saveContent(d, id) {
    const values = [
      d.title,
      d.category,
      d.description,
      d.ingredients,
      d.instructions,
      d.duration,
      d.calories,
      d.image,
      d.video_url,
      d.published,
      String(d.ritual_label || "").trim(),
    ];
    if (id) {
      ensure(
        repo.one("SELECT id FROM content WHERE id=?", id),
        404,
        "Content not found",
      );
      repo.run(
        "UPDATE content SET title=?,category=?,description=?,ingredients=?,instructions=?,duration=?,calories=?,image=?,video_url=?,published=?,ritual_label=? WHERE id=?",
        ...values,
        id,
      );
    } else {
      id = randomUUID();
      repo.run(
        "INSERT INTO content(id,title,category,description,ingredients,instructions,duration,calories,image,video_url,published,ritual_label) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        id,
        ...values,
      );
    }
    return repo.one("SELECT * FROM content WHERE id=?", id);
  },
  async foods(q) {
    let local = repo.all(
      "SELECT * FROM foods WHERE name LIKE ? LIMIT 30",
      "%" + q + "%",
    );
    if (!config.usdaKey || q.length < 2)
      return {
        items: local,
        source: "Local illustrative foods; verify before client use",
      };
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
      repo.run(
        "INSERT OR IGNORE INTO foods VALUES (?,?,?,?,?,?,?)",
        ...Object.values(row),
      );
      local.push(row);
    }
    return { items: local, source: "Local + USDA; values per 100 g" };
  },
  logs(user, day, target) {
    const uid = user.role === "admin" && target ? target : user.id;
    return repo.all(
      "SELECT l.*,f.name,f.calories*l.grams/100 AS calories,f.protein*l.grams/100 AS protein,f.carbs*l.grams/100 AS carbs,f.fat*l.grams/100 AS fat FROM food_logs l JOIN foods f ON f.id=l.food_id WHERE l.user_id=? AND l.date=? ORDER BY l.rowid",
      uid,
      day,
    );
  },
  addLog(user, d) {
    ensure(
      repo.one("SELECT id FROM foods WHERE id=?", d.food_id),
      404,
      "Food not found",
    );
    const id = randomUUID();
    repo.run(
      "INSERT INTO food_logs VALUES (?,?,?,?,?,?)",
      id,
      user.id,
      d.food_id,
      d.date,
      d.meal,
      d.grams,
    );
    return { id };
  },
  progress(user, target) {
    const uid = user.role === "admin" && target ? target : user.id;
    return repo.all(
      "SELECT l.date,ROUND(SUM(f.calories*l.grams/100)) AS calories FROM food_logs l JOIN foods f ON f.id=l.food_id WHERE user_id=? AND l.date>=date('now','-6 days') AND l.date<=date('now') GROUP BY l.date ORDER BY l.date",
      uid,
    );
  },
  slots() {
    runGarbageCollection();
    return repo.all(
      "SELECT s.* FROM slots s WHERE s.starts_at>? AND NOT EXISTS(SELECT 1 FROM appointments a WHERE a.slot_id=s.id AND a.status='confirmed') ORDER BY starts_at",
      new Date().toISOString(),
    );
  },
  createSlot(d) {
    runGarbageCollection();
    ensure(Date.parse(d.starts_at) > Date.now(), 400, "Choose a future time");
    const end = Date.parse(d.starts_at) + d.minutes * 60000;
    ensure(
      !repo
        .all("SELECT * FROM slots")
        .some(
          (s) =>
            Date.parse(s.starts_at) < end &&
            Date.parse(s.starts_at) + s.minutes * 60000 >
              Date.parse(d.starts_at),
        ),
      409,
      "Slot overlaps existing availability",
    );
    const id = randomUUID();
    repo.run("INSERT INTO slots VALUES (?,?,?)", id, d.starts_at, d.minutes);
    return { id };
  },
  appointments(u) {
    runGarbageCollection();
    const rows = repo.all(
      "SELECT a.*,s.starts_at,s.minutes,u.name,u.email FROM appointments a JOIN slots s ON s.id=a.slot_id JOIN users u ON u.id=a.user_id" +
        (u.role === "admin" ? "" : " WHERE a.user_id=? AND a.status!='cancelled'") +
        " ORDER BY CASE WHEN a.status='confirmed' THEN 0 ELSE 1 END, s.starts_at",
      ...(u.role === "admin" ? [] : [u.id]),
    );
    return rows.map((row) => {
      let assessRow = repo.one(
        "SELECT data FROM health_assessments WHERE user_id=?",
        row.user_id,
      );
      if (!assessRow?.data) {
        assessRow = repo.one(
          "SELECT data FROM public_assessments WHERE linked_user_id=? OR LOWER(email)=? ORDER BY updated_at DESC LIMIT 1",
          row.user_id,
          String(row.email || "").trim().toLowerCase(),
        );
      }
      let gender = "";
      if (assessRow?.data) {
        try {
          gender = String(JSON.parse(assessRow.data)?.gender || "");
        } catch {}
      }
      return { ...row, gender };
    });
  },
  book(u, d, existing) {
    return repo.transaction(() => {
      const slot = repo.one("SELECT * FROM slots WHERE id=?", d.slot_id);
      ensure(
        slot && Date.parse(slot.starts_at) > Date.now(),
        400,
        "Choose an available future slot",
      );
      ensure(
        !repo.one(
          "SELECT id FROM appointments WHERE slot_id=? AND status='confirmed'",
          d.slot_id,
        ),
        409,
        "Slot already booked",
      );
      if (existing) {
        const old = repo.one("SELECT * FROM appointments WHERE id=?", existing);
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
        repo.run(
          "UPDATE appointments SET slot_id=?,note=? WHERE id=?",
          d.slot_id,
          d.note,
          existing,
        );
        return { id: existing };
      }
      const id = randomUUID();
      repo.run(
        "INSERT INTO appointments(id,user_id,slot_id,note) VALUES (?,?,?,?)",
        id,
        u.id,
        d.slot_id,
        d.note,
      );
      return { id };
    });
  },
  cancel(u, id, reason = "") {
    const a = repo.one("SELECT * FROM appointments WHERE id=?", id);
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
    repo.run(
      "UPDATE appointments SET status='cancelled', cancel_reason=?, cancelled_at=?, cancelled_by=? WHERE id=?",
      String(reason || "").trim(),
      now,
      u.role === "admin" ? "admin" : "client",
      id,
    );
    return { ok: true };
  },
  dismissCancelledAppointment(id) {
    repo.run("DELETE FROM appointments WHERE id=? AND status='cancelled'", id);
    return { ok: true };
  },
  live(u) {
    runGarbageCollection();
    if (u.role === "admin") {
      return repo.all(
        `SELECT s.id,s.title,s.starts_at,s.minutes,s.client_id,s.room,s.category_id,s.category_name,s.meeting_url,
         (SELECT COUNT(*) FROM live_session_recipients r WHERE r.session_id=s.id) recipient_count
         FROM live_sessions s ORDER BY s.starts_at`,
      );
    }
    return repo.all(
      `SELECT DISTINCT s.id,s.title,s.starts_at,s.minutes,s.client_id,s.room,s.category_id,s.category_name,s.meeting_url
       FROM live_sessions s
       LEFT JOIN live_session_recipients r ON r.session_id=s.id
       LEFT JOIN diet_members dm ON dm.category_id=s.category_id AND s.category_id!=''
       WHERE s.client_id=? OR r.user_id=? OR dm.user_id=?
       ORDER BY s.starts_at`,
      u.id,
      u.id,
      u.id,
    );
  },
  createLive(d) {
    ensure(Date.parse(d.starts_at) > Date.now(), 400, "Choose a future time");
    const isCategory = !!(d.category_id || d.category_name);
    ensure(isCategory || d.client_id, 400, "Select a category or active client");

    let primaryClientId = d.client_id;
    let recipientIds = [];

    if (isCategory) {
      if (d.category_id && !d.category_id.startsWith("health:") && d.category_id !== "all") {
        // Diet Studio category -> all active enrolled members in this category
        recipientIds = repo
          .all(
            "SELECT u.id FROM users u JOIN diet_members m ON m.user_id=u.id WHERE m.category_id=? AND u.active=1 AND u.enrolled=1",
            d.category_id,
          )
          .map((x) => x.id);
      }
      if (!recipientIds.length) {
        // Health condition category or All Active Clients -> include all active enrolled clients
        recipientIds = repo
          .all("SELECT id FROM users WHERE role='client' AND active=1 AND enrolled=1")
          .map((x) => x.id);
      }
      primaryClientId =
        recipientIds[0] ||
        repo.one("SELECT id FROM users WHERE active=1 LIMIT 1")?.id;
      ensure(primaryClientId, 400, "No active clients found");
    } else {
      ensure(
        repo.one(
          "SELECT id FROM users WHERE id=? AND role='client' AND active=1 AND enrolled=1",
          d.client_id,
        ),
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
    repo.transaction(() => {
      repo.run(
        "INSERT INTO live_sessions(id,title,starts_at,minutes,client_id,room,category_id,category_name,meeting_url) VALUES (?,?,?,?,?,?,?,?,?)",
        id,
        d.title,
        d.starts_at,
        d.minutes,
        primaryClientId,
        roomCode,
        d.category_id || "",
        d.category_name || "",
        d.meeting_url || "",
      );
      for (const uid of recipientIds) {
        repo.run(
          "INSERT OR IGNORE INTO live_session_recipients(session_id,user_id) VALUES (?,?)",
          id,
          uid,
        );
      }
    });
    return { id, recipient_count: recipientIds.length };
  },
  join(u, id) {
    const s = repo.one("SELECT * FROM live_sessions WHERE id=?", id);
    const hasAccess =
      s &&
      (u.role === "admin" ||
        s.client_id === u.id ||
        !!repo.one(
          "SELECT 1 ok FROM live_session_recipients WHERE session_id=? AND user_id=?",
          id,
          u.id,
        ) ||
        (s.category_id &&
          !!repo.one(
            "SELECT 1 ok FROM diet_members WHERE category_id=? AND user_id=?",
            s.category_id,
            u.id,
          )));
    ensure(hasAccess, 404, "Session not found");
    if (s.meeting_url) {
      return { url: s.meeting_url, external: true };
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
    return { url: "https://" + domain + "/" + s.room, external: false };
  },
};
