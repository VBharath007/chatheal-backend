import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { repo } from "../repositories/portal.repository.js";
import { service } from "../services/portal.service.js";
import { autoAssignMemberFromAssessment } from "../diet/categories.js";
import { recommendAssessmentPlan } from "../diet/plan-recommender.js";
import { admin, auth, optionalSession } from "../middleware/auth.js";
import { sanitizeAssessmentConditionals } from "../diet/assessment-conditionals.js";
import { ensure } from "../shared/errors.js";

const submitSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.email().transform((s) => s.trim().toLowerCase()),
  phone: z.string().trim().min(6).max(30),
  data: z.record(z.string(), z.any()),
});

const replySchema = z.object({
  owner_message: z.string().trim().min(1).max(2000),
  recommended_package: z.string().trim().max(120).optional().default(""),
});

const paySchema = z.object({
  selected_package: z.string().trim().min(1).max(120),
  amount: z.number().int().min(1).max(1000000),
  payment_ref: z.string().trim().max(120).optional(),
});

function formatRow(row) {
  if (!row) return null;
  let parsed = {};
  try {
    parsed = JSON.parse(row.data || "{}");
  } catch {}
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    data: parsed,
    status: row.status,
    owner_message: row.owner_message || "",
    recommended_package: row.recommended_package || "",
    selected_package: row.selected_package || "",
    amount: Number(row.amount || 0),
    payment_ref: row.payment_ref || "",
    paid_at: row.paid_at || "",
    linked_user_id: row.linked_user_id || "",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export const publicAssessmentRoutes = Router();

publicAssessmentRoutes.post("/public/recommend-plan", async (req, res, next) => {
  try {
    const rec = await recommendAssessmentPlan(req.body || {});
    res.json(rec);
  } catch (err) {
    next(err);
  }
});

publicAssessmentRoutes.post("/public/assessments", async (req, res, next) => {
  try {
    const body = submitSchema.parse(req.body);
    const id = randomUUID();
    const now = new Date().toISOString();
    const cleanedData = sanitizeAssessmentConditionals(body.data || {});
    const rec = await recommendAssessmentPlan(cleanedData);
    const enrichedData = {
      ...cleanedData,
      fullName: cleanedData.fullName || body.name,
      email: body.email,
      contactNumber: cleanedData.contactNumber || body.phone,
      submittedAt: cleanedData.submittedAt || now,
      recommendedPlan: rec.recommendedPlan,
      recommendationReason: rec.rationale,
      recommendationFocus: rec.focusHighlights,
      recommendationSource: rec.source,
      planRequired:
        cleanedData.planRequired && cleanedData.planRequired !== "Diet Chart Only"
          ? cleanedData.planRequired
          : rec.recommendedPlan,
    };

    const sessionUser = optionalSession(req);
    const linkedUserId = sessionUser && sessionUser.role === "client" ? sessionUser.id : "";

    repo.run(
      `INSERT INTO public_assessments(id,name,email,phone,data,status,linked_user_id,created_at,updated_at)
       VALUES (?,?,?,?,?,'submitted',?,?,?)`,
      id,
      body.name,
      body.email,
      body.phone,
      JSON.stringify(enrichedData),
      linkedUserId,
      now,
      now,
    );

    if (linkedUserId) {
      repo.run(
        `INSERT INTO health_assessments(user_id, data, updated_at)
         VALUES (?,?,?)
         ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at`,
        linkedUserId,
        JSON.stringify(enrichedData),
        now,
      );
      try {
        autoAssignMemberFromAssessment(linkedUserId, enrichedData, false);
      } catch {}
    }

    const row = repo.one("SELECT * FROM public_assessments WHERE id=?", id);
    res.status(201).json(formatRow(row));
  } catch (err) {
    next(err);
  }
});

publicAssessmentRoutes.get("/public/assessments/status", (req, res) => {
  const id = String(req.query.id || "").trim();
  const email = String(req.query.email || "").trim().toLowerCase();
  ensure(id || email, 400, "Provide assessment id or email.");
  const row = id
    ? repo.one("SELECT * FROM public_assessments WHERE id=?", id)
    : repo.one(
        "SELECT * FROM public_assessments WHERE LOWER(email)=? ORDER BY created_at DESC LIMIT 1",
        email,
      );
  ensure(row, 404, "No assessment found for this email.");
  res.json(formatRow(row));
});

publicAssessmentRoutes.post("/public/assessments/:id/pay", (req, res) => {
  const body = paySchema.parse(req.body);
  const existing = repo.one(
    "SELECT * FROM public_assessments WHERE id=?",
    req.params.id,
  );
  ensure(existing, 404, "Assessment not found.");
  const now = new Date().toISOString();
  const ref = body.payment_ref || "PAY-" + randomUUID().slice(0, 8).toUpperCase();
  repo.run(
    `UPDATE public_assessments
     SET status='paid', selected_package=?, amount=?, payment_ref=?, paid_at=?, updated_at=?
     WHERE id=?`,
    body.selected_package,
    body.amount,
    ref,
    now,
    now,
    req.params.id,
  );
  const updated = repo.one(
    "SELECT * FROM public_assessments WHERE id=?",
    req.params.id,
  );
  service.enrollPaidAssessmentClient(updated);
  res.json(formatRow(updated));
});

publicAssessmentRoutes.get("/my-assessment-status", auth, (req, res) => {
  const uid = String(req.user?.id || "");
  const email = String(req.user?.email || "").trim().toLowerCase();
  if (!uid && !email) return res.json(null);
  const row = repo.one(
    "SELECT * FROM public_assessments WHERE linked_user_id=? OR (LOWER(email)=? AND ? != '') ORDER BY created_at DESC LIMIT 1",
    uid,
    email,
    email,
  );
  res.json(formatRow(row));
});

publicAssessmentRoutes.post("/assessments/link-email", auth, async (req, res, next) => {
  try {
    const { email } = z
      .object({ email: z.email().transform((s) => s.trim().toLowerCase()) })
      .parse(req.body);
    const row = repo.one(
      "SELECT * FROM public_assessments WHERE LOWER(email)=? ORDER BY created_at DESC LIMIT 1",
      email,
    );
    ensure(
      row,
      404,
      `No Health Assessment found for "${email}". Please verify the email or fill a new assessment below.`,
    );
    const now = new Date().toISOString();
    repo.run(
      "UPDATE public_assessments SET linked_user_id=?, updated_at=? WHERE id=?",
      req.user.id,
      now,
      row.id,
    );
    let parsed = {};
    try {
      parsed = JSON.parse(row.data || "{}");
    } catch {}
    const rec = parsed.recommendedPlan
      ? {
          recommendedPlan: parsed.recommendedPlan,
          rationale: parsed.recommendationReason || "",
          focusHighlights: parsed.recommendationFocus || [],
          source: parsed.recommendationSource || "Gemini AI Clinical Analysis",
        }
      : await recommendAssessmentPlan(parsed);
    const merged = {
      ...parsed,
      fullName: parsed.fullName || row.name,
      email: row.email,
      contactNumber: parsed.contactNumber || row.phone,
      submittedAt: parsed.submittedAt || row.created_at,
      recommendedPlan: rec.recommendedPlan,
      recommendationReason: rec.rationale,
      recommendationFocus: rec.focusHighlights,
      recommendationSource: rec.source,
      planRequired:
        parsed.planRequired && parsed.planRequired !== "Diet Chart Only"
          ? parsed.planRequired
          : rec.recommendedPlan,
    };
    repo.run(
      "INSERT INTO health_assessments(user_id, data, updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at",
      req.user.id,
      JSON.stringify(merged),
      now,
    );
    try {
      if (row.status === "paid") {
        repo.run("UPDATE users SET enrolled=1 WHERE id=?", req.user.id);
      }
      autoAssignMemberFromAssessment(req.user.id, merged, false);
    } catch {}
    const updated = repo.one("SELECT * FROM public_assessments WHERE id=?", row.id);
    res.json({ assessment: merged, status: formatRow(updated) });
  } catch (err) {
    next(err);
  }
});

publicAssessmentRoutes.get("/public-assessments", auth, admin, (req, res) => {
  const allRows = repo.all(
    "SELECT * FROM public_assessments ORDER BY created_at DESC LIMIT 200",
  );
  res.json(allRows.map(formatRow));
});

publicAssessmentRoutes.post(
  "/public-assessments/:id/reply",
  auth,
  admin,
  (req, res) => {
    const body = replySchema.parse(req.body);
    const existing = repo.one(
      "SELECT * FROM public_assessments WHERE id=?",
      req.params.id,
    );
    ensure(existing, 404, "Assessment not found.");
    const nextStatus = existing.status === "paid" ? "paid" : "reviewed";
    const now = new Date().toISOString();
    repo.run(
      `UPDATE public_assessments
       SET owner_message=?, recommended_package=?, status=?, updated_at=?
       WHERE id=?`,
      body.owner_message,
      body.recommended_package,
      nextStatus,
      now,
      req.params.id,
    );
    const updated = repo.one(
      "SELECT * FROM public_assessments WHERE id=?",
      req.params.id,
    );
    res.json(formatRow(updated));
  },
);

publicAssessmentRoutes.delete(
  "/public-assessments/:id",
  auth,
  admin,
  (req, res) => {
    repo.run("DELETE FROM public_assessments WHERE id=?", req.params.id);
    res.json({ ok: true });
  },
);
