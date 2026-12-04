import { Router } from "express";
import { randomUUID } from "node:crypto";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { COLLECTIONS, store } from "../database/firestore.js";
import { createNotification, service } from "../services/portal.service.js";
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
  assigned_plan: z.string().trim().max(150).optional().default(""),
});

const paySchema = z.object({
  selected_package: z.string().trim().min(1).max(120),
  amount: z.number().int().min(1).max(1000000),
  payment_ref: z.string().trim().max(120).optional(),
});

const PACKAGE_PRICES = {
  "1-Month Kickstart": 2999,
  "3-Month Metabolic Reset": 7999,
  "6-Month Transformation": 14999,
};

const statusLookupLimiter = rateLimit({
  windowMs: 900000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
});

function parseDataField(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function formatPublicStatusRow(row) {
  if (!row) return null;
  const parsed = parseDataField(row.data);
  return {
    id: row.id,
    data: {
      recommendedPlan: parsed.recommendedPlan || "",
      recommendationReason: parsed.recommendationReason || "",
      recommendationFocus: Array.isArray(parsed.recommendationFocus)
        ? parsed.recommendationFocus
        : [],
      recommendationSource: parsed.recommendationSource || "",
    },
    status: row.status,
    owner_message: row.owner_message || "",
    assigned_plan: row.assigned_plan || "",
    recommended_package: row.recommended_package || "",
    selected_package: row.selected_package || "",
    amount: Number(row.amount || 0),
    payment_ref: row.payment_ref || "",
    paid_at: row.paid_at || "",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function formatRow(row) {
  if (!row) return null;
  const parsed = parseDataField(row.data);
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    data: parsed,
    status: row.status,
    owner_message: row.owner_message || "",
    assigned_plan: row.assigned_plan || "",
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

    const session = await optionalSession(req);
    const sessionUser = session?.user;
    const linkedUserId =
      sessionUser && sessionUser.role === "client" ? sessionUser.id : "";

    const created = await store.set(COLLECTIONS.PUBLIC_ASSESSMENTS, id, {
      id,
      name: body.name,
      email: body.email,
      phone: body.phone,
      data: enrichedData,
      status: "submitted",
      owner_message: "",
      recommended_package: "",
      selected_package: "",
      amount: 0,
      payment_ref: "",
      paid_at: "",
      linked_user_id: linkedUserId,
      created_at: now,
      updated_at: now,
    });

    if (linkedUserId) {
      await store.set(COLLECTIONS.HEALTH_ASSESSMENTS, linkedUserId, {
        id: linkedUserId,
        user_id: linkedUserId,
        data: enrichedData,
        updated_at: now,
      });
      try {
        await autoAssignMemberFromAssessment(linkedUserId, enrichedData, false);
      } catch {}
    }

    res.status(201).json(formatRow(created));
  } catch (err) {
    next(err);
  }
});

publicAssessmentRoutes.get(
  "/public/assessments/status",
  statusLookupLimiter,
  async (req, res, next) => {
    try {
      const id = String(req.query.id || "").trim();
      const email = String(req.query.email || "").trim().toLowerCase();
      ensure(id || email, 400, "Provide assessment id or email.");
      let row = null;
      if (id) {
        row = await store.get(COLLECTIONS.PUBLIC_ASSESSMENTS, id);
      } else {
        const matches = await store.find(
          COLLECTIONS.PUBLIC_ASSESSMENTS,
          (r) => String(r.email || "").trim().toLowerCase() === email,
        );
        matches.sort((a, b) =>
          String(b.created_at || "").localeCompare(String(a.created_at || "")),
        );
        row = matches[0] || null;
      }
      ensure(row, 404, "No assessment found for this email.");
      res.json(formatPublicStatusRow(row));
    } catch (err) {
      next(err);
    }
  },
);

publicAssessmentRoutes.post("/public/assessments/:id/pay", async (req, res, next) => {
  try {
    const body = paySchema.parse(req.body);
    const canonicalAmount = PACKAGE_PRICES[body.selected_package];
    ensure(canonicalAmount, 400, "Invalid package selected.");
    const existing = await store.get(COLLECTIONS.PUBLIC_ASSESSMENTS, req.params.id);
    ensure(existing, 404, "Assessment not found.");
    ensure(existing.status !== "paid", 409, "Assessment is already paid.");
    const now = new Date().toISOString();
    const ref = body.payment_ref || "PAY-" + randomUUID().slice(0, 8).toUpperCase();
    const updated = await store.update(COLLECTIONS.PUBLIC_ASSESSMENTS, req.params.id, {
      status: "paid",
      selected_package: body.selected_package,
      amount: canonicalAmount,
      payment_ref: ref,
      paid_at: now,
      updated_at: now,
    });
    await service.enrollPaidAssessmentClient(updated);
    res.json(formatRow(updated));
  } catch (err) {
    next(err);
  }
});

publicAssessmentRoutes.get("/my-assessment-status", auth, async (req, res, next) => {
  try {
    const uid = String(req.user?.id || "");
    const email = String(req.user?.email || "").trim().toLowerCase();
    if (!uid && !email) return res.json(null);
    const matches = await store.find(
      COLLECTIONS.PUBLIC_ASSESSMENTS,
      (r) =>
        r.linked_user_id === uid ||
        (email && String(r.email || "").trim().toLowerCase() === email),
    );
    matches.sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || "")),
    );
    res.json(formatRow(matches[0] || null));
  } catch (err) {
    next(err);
  }
});

publicAssessmentRoutes.post("/assessments/link-email", auth, async (req, res, next) => {
  try {
    const { email } = z
      .object({ email: z.email().transform((s) => s.trim().toLowerCase()) })
      .parse(req.body);
    const matches = await store.find(
      COLLECTIONS.PUBLIC_ASSESSMENTS,
      (r) => String(r.email || "").trim().toLowerCase() === email,
    );
    matches.sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || "")),
    );
    const row = matches[0] || null;
    ensure(
      row,
      404,
      `No Health Assessment found for "${email}". Please verify the email or fill a new assessment below.`,
    );
    const now = new Date().toISOString();
    const updated = await store.update(COLLECTIONS.PUBLIC_ASSESSMENTS, row.id, {
      linked_user_id: req.user.id,
      updated_at: now,
    });
    const parsed = parseDataField(row.data);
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
    await store.set(COLLECTIONS.HEALTH_ASSESSMENTS, req.user.id, {
      id: req.user.id,
      user_id: req.user.id,
      data: merged,
      updated_at: now,
    });
    try {
      if (row.status === "paid") {
        await store.update(COLLECTIONS.USERS, req.user.id, { enrolled: 1 });
      }
      await autoAssignMemberFromAssessment(req.user.id, merged, false);
    } catch {}
    res.json({ assessment: merged, status: formatRow(updated) });
  } catch (err) {
    next(err);
  }
});

publicAssessmentRoutes.get("/public-assessments", auth, admin, async (req, res, next) => {
  try {
    const allRows = await store.list(COLLECTIONS.PUBLIC_ASSESSMENTS);
    allRows.sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || "")),
    );
    res.json(allRows.slice(0, 200).map(formatRow));
  } catch (err) {
    next(err);
  }
});

publicAssessmentRoutes.post(
  "/public-assessments/:id/reply",
  auth,
  admin,
  async (req, res, next) => {
    try {
      const body = replySchema.parse(req.body);
      const existing = await store.get(COLLECTIONS.PUBLIC_ASSESSMENTS, req.params.id);
      ensure(existing, 404, "Assessment not found.");
      const nextStatus = existing.status === "paid" ? "paid" : "reviewed";
      const now = new Date().toISOString();
      const currentData = parseDataField(existing.data);
      const nextData = body.assigned_plan
        ? {
            ...currentData,
            recommendedPlan: body.assigned_plan,
            planRequired: body.assigned_plan,
            recommendationSource: "Assigned by Coach",
          }
        : currentData;
      const updated = await store.update(COLLECTIONS.PUBLIC_ASSESSMENTS, req.params.id, {
        owner_message: body.owner_message,
        assigned_plan: body.assigned_plan || existing.assigned_plan || "",
        recommended_package: body.recommended_package,
        data: nextData,
        status: nextStatus,
        updated_at: now,
      });
      if (existing.linked_user_id && body.assigned_plan) {
        const linkedAssess = await store.get(
          COLLECTIONS.HEALTH_ASSESSMENTS,
          existing.linked_user_id,
        );
        if (linkedAssess) {
          const linkedData = parseDataField(linkedAssess.data);
          await store.update(COLLECTIONS.HEALTH_ASSESSMENTS, existing.linked_user_id, {
            data: {
              ...linkedData,
              recommendedPlan: body.assigned_plan,
              planRequired: body.assigned_plan,
              recommendationSource: "Assigned by Coach",
            },
            updated_at: now,
          });
        }
      }
      try {
        await createNotification({
          scope: "client",
          target_user_id: existing.linked_user_id || "",
          target_email: existing.email,
          type: "assessment",
          title: body.assigned_plan
            ? `Coach Assigned Your Plan: ${body.assigned_plan}`
            : "Coach Reviewed Your Assessment",
          message: body.owner_message,
          created_by: req.user.id,
        });
      } catch {}
      res.json(formatRow(updated));
    } catch (err) {
      next(err);
    }
  },
);

publicAssessmentRoutes.delete(
  "/public-assessments/:id",
  auth,
  admin,
  async (req, res, next) => {
    try {
      await store.remove(COLLECTIONS.PUBLIC_ASSESSMENTS, req.params.id);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  },
);
