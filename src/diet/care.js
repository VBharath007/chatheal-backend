import { Router } from "express";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import unzipper from "unzipper";
import { COLLECTIONS, store } from "../repositories/portal.repository.js";
import { getUploadDir } from "../routes/uploads.js";
import { admin } from "../middleware/auth.js";
import { ensure } from "../shared/errors.js";
import { date } from "../shared/schemas.js";
import { formatChangedMealText, getIndbFoodById, resolveMealTextNutrition } from "../nutrition/nutritionEngine.js";
import { createNotification } from "../services/portal.service.js";

export const care = Router();
const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
    new Date(),
  );
const addDays = (d, n) =>
  new Date(Date.parse(d + "T00:00:00Z") + n * 86400000)
    .toISOString()
    .slice(0, 10);
export const keys = ["calories", "protein", "fat", "carbs", "fiber"];
export const defaultTests = [
  ["CBC Test", "Complete Blood Count"],
  ["Diabetes Panel", "Fasting, Post prandial, HbA1C"],
  ["Lipid Profile", "Total Cholesterol, LDL, HDL, Triglyceride"],
  ["Thyroid Profile", "T3, T4, TSH"],
  ["Liver Panel", "Total bilirubin, SGOT, SGPT"],
  ["Kidney Panel", "Urea, Creatinine, Uric Acid, BUN"],
  ["Extra test", "Urine routine Analysis"],
  [
    "Vitamin & Mineral Test",
    "Calcium, Phosphorus, Magnesium, Vitamin D, PTH, Vitamin B12",
  ],
  ["Infection Panel", "Hs CRP, ESR"],
  ["Heart", "Homocysteine"],
  ["Enzyme Test", "Alkaline phosphatase"],
].map(([category, tests], i) => ({
  id: String(i + 1),
  category,
  tests,
  done: false,
}));

const short = z.string().trim().max(300);
const amount = z.number().finite().min(0).max(100000).nullable();
const targetSchema = z.object({
  ...Object.fromEntries(keys.map((k) => [k, amount])),
  calories_min: amount,
  water: amount,
});
const emptyTargets = () =>
  Object.fromEntries([...keys, "calories_min", "water"].map((k) => [k, null]));
const profileSchema = z
  .object({
    version: z.number().int().nonnegative(),
    joined: date.nullable(),
    report_due_date: date.nullable().optional(),
    private_notes: z.string().max(20000),
    targets: targetSchema,
    fields: z
      .array(
        z.object({
          id: z.string().regex(/^[a-zA-Z0-9-]{1,60}$/),
          label: short.min(1),
        }),
      )
      .max(20),
    tests: z
      .array(
        z.object({
          id: short.min(1),
          category: short.min(1),
          tests: z.string().max(1000),
          done: z.boolean(),
        }),
      )
      .max(50),
  })
  .refine(
    (p) => new Set(p.fields.map((f) => f.id)).size === p.fields.length,
    "Duplicate tracking field",
  )
  .refine(
    (p) =>
      p.targets.calories_min == null ||
      p.targets.calories == null ||
      p.targets.calories_min <= p.targets.calories,
    "Calorie minimum must not exceed maximum",
  );
const food = z.object({
  id: short.min(1),
  food: short.min(1),
  portion: short,
  servings: z.number().positive().max(1000),
  image: z.string().max(750000).nullable().optional(),
  ...Object.fromEntries(keys.map((k) => [k, amount])),
});
const chartSchema = z
  .object({
    version: z.number().int().nonnegative(),
    rows: z.array(food).max(100),
    targets: targetSchema,
    note: z.string().max(4000),
    publish: z.boolean(),
  })
  .refine(
    (p) => !p.publish || p.rows.length > 0,
    "Add a food before publishing",
  )
  .refine(
    (p) =>
      p.targets.calories_min == null ||
      p.targets.calories == null ||
      p.targets.calories_min <= p.targets.calories,
    "Calorie minimum must not exceed maximum",
  );
const clock = z
  .string()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
  .or(z.literal(""));
const wellnessSchema = z.object({
  version: z.number().int().nonnegative(),
  water: z.number().min(0).max(30).nullable(),
  sleep: clock,
  wake: clock,
  awakenings: z.number().int().min(0).max(100).nullable(),
  fitness: short,
  minutes: z.number().min(0).max(1440).nullable(),
  custom: z.record(z.string().max(60), z.string().max(1000)),
});

function parseObj(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function client(req) {
  const id =
    req.user.role === "admin" ? String(req.query.user_id || "") : req.user.id;
  const u = id ? await store.get(COLLECTIONS.USERS, id) : null;
  ensure(u && u.role === "client", 404, "Select a valid client");
  return id;
}

async function profile(id) {
  const row = await store.get(COLLECTIONS.CARE_PROFILES, id);
  return row
    ? { ...parseObj(row.data, {}), version: row.version }
    : {
        joined: null,
        report_due_date: null,
        private_notes: "",
        targets: emptyTargets(),
        fields: [],
        tests: defaultTests,
        version: 0,
      };
}

export function weekNumber(joined, d) {
  return !joined || d < joined
    ? null
    : Math.floor((Date.parse(d) - Date.parse(joined)) / 604800000) + 1;
}

export async function planTargetsForDate(id, d) {
  const dayIdx = (new Date(d + "T00:00:00Z").getUTCDay() + 6) % 7;
  const [recipients, allPlans] = await Promise.all([
    store.whereEq(COLLECTIONS.DIET_RECIPIENTS, "user_id", id),
    store.list(COLLECTIONS.DIET_PLANS),
  ]);
  const recPlanIds = new Set(recipients.map((r) => r.plan_id));
  const plans = allPlans.filter(
    (p) =>
      recPlanIds.has(p.id) &&
      p.status === "published" &&
      p.week <= d &&
      addDays(p.week, 6) >= d,
  );
  if (!plans.length) return null;
  const sum = { calories: 0, protein: 0, fat: 0, carbs: 0, fiber: 0 };
  let count = 0;
  for (const p of plans) {
    const items = parseObj(p.items, []).filter(
      (i) => i.day === undefined || Number(i.day) === dayIdx,
    );
    for (const i of items) {
      const m = await resolveMealTextNutrition(`${i.food || ""} ${i.planned || ""}`);
      if (m) {
        for (const k of keys) {
          if (m[k] != null) sum[k] += m[k];
        }
        count++;
      }
    }
  }
  return count
    ? Object.fromEntries(keys.map((k) => [k, Math.round(sum[k] * 100) / 100]))
    : null;
}

export function totals(rows) {
  return Object.fromEntries(
    keys.map((k) => [
      k,
      rows.length && rows.some((r) => r[k] != null)
        ? Math.round(
            rows.reduce((n, r) => n + (r[k] ?? 0) * r.servings, 0) * 100,
          ) / 100
        : null,
    ]),
  );
}

async function chart(id, d, isAdmin) {
  const r = await store.get(COLLECTIONS.CARE_CHARTS, `${id}_${d}`);
  return r && (isAdmin || r.published)
    ? { ...parseObj(r.data, {}), version: r.version, published: !!r.published }
    : null;
}

async function wellness(id, d) {
  const r = await store.get(COLLECTIONS.CARE_WELLNESS, `${id}_${d}`);
  return r
    ? { ...parseObj(r.data, {}), version: r.version }
    : {
        version: 0,
        water: null,
        sleep: "",
        wake: "",
        awakenings: null,
        fitness: "",
        minutes: null,
        custom: {},
      };
}

async function submittedReportRows(id, d, includeDrafts = false) {
  const [userReports, allPlans, userLogs] = await Promise.all([
    store.whereEq(COLLECTIONS.DIET_REPORTS, "user_id", id),
    store.list(COLLECTIONS.DIET_PLANS),
    includeDrafts ? store.whereEq(COLLECTIONS.FOOD_LOGS, "user_id", id) : Promise.resolve([]),
  ]);
  const planMap = new Map(allPlans.map((p) => [p.id, p]));
  const foodMap = new Map();
  const reports = userReports.filter(
    (r) => r.date === d && (includeDrafts || r.submitted_at),
  );
  const rows = [];
  for (const r of reports) {
    const p = planMap.get(r.plan_id);
    if (!p) continue;
    const items = parseObj(p.items, []);
    for (const e of parseObj(r.entries, [])) {
      if (e.status === "skipped") continue;
      const item = items.find((i) => i.id === e.id);
      const hasRecordedMacros = keys.some((k) => e[k] !== undefined);
      const changedText = e.status === "changed" ? formatChangedMealText(e, item) : "";
      const foodLabel = changedText || item?.food || "Meal";
      const est = !hasRecordedMacros
        ? await resolveMealTextNutrition(
            e.status === "planned"
              ? `${item?.food || ""} ${item?.planned || ""}`
              : foodLabel,
            e.quantity,
            e.unit,
          )
        : null;
      rows.push({
        id: randomUUID(),
        food: foodLabel,
        portion:
          e.quantity != null ? `${e.quantity} ${e.unit}` : item?.planned || "",
        servings: 1,
        image: e.image || null,
        ...Object.fromEntries(
          keys.map((k) => [
            k,
            e[k] !== undefined ? e[k] : (est?.[k] ?? null),
          ]),
        ),
      });
    }
    for (const e of parseObj(r.extras, [])) {
      const hasRecordedMacros = keys.some((k) => e[k] !== undefined);
      const est = !hasRecordedMacros
        ? await resolveMealTextNutrition(e.food, e.quantity, e.unit)
        : null;
      rows.push({
        id: randomUUID(),
        food: e.food,
        portion: `${e.quantity} ${e.unit}`,
        servings: 1,
        image: e.image || null,
        ...Object.fromEntries(
          keys.map((k) => [
            k,
            e[k] !== undefined ? e[k] : (est?.[k] ?? null),
          ]),
        ),
      });
    }
  }
  if (includeDrafts) {
    for (const l of userLogs.filter((x) => x.date === d)) {
      let f = foodMap.get(l.food_id);
      if (f === undefined) {
        f =
          (await getIndbFoodById(l.food_id)) ||
          (await store.get(COLLECTIONS.FOODS, l.food_id));
        foodMap.set(l.food_id, f || null);
      }
      if (!f) continue;
      const factor = Number(l.grams || 0) / 100;
      rows.push({
        id: l.id || randomUUID(),
        food: `${f.foodName || f.name} (${l.meal || "Meal"})`,
        portion: `${l.grams} g`,
        servings: 1,
        calories: f.calories != null ? Math.round(Number(f.calories) * factor * 10) / 10 : null,
        protein: f.protein != null ? Math.round(Number(f.protein) * factor * 10) / 10 : null,
        fat: f.fat != null ? Math.round(Number(f.fat) * factor * 10) / 10 : null,
        carbs: f.carbs != null ? Math.round(Number(f.carbs) * factor * 10) / 10 : null,
        fiber: f.fiber != null ? Math.round(Number(f.fiber) * factor * 10) / 10 : null,
      });
    }
  }
  return rows;
}

care.get("/workspace", async (req, res, next) => {
  try {
    const id = await client(req);
    const d = date.parse(req.query.date || today());
    const p = await profile(id);
    const isAdmin = req.user.role === "admin";
    if (!isAdmin) delete p.private_notes;
    const excelTargets = await planTargetsForDate(id, d);
    if (excelTargets) {
      for (const k of keys) {
        if (p.targets[k] == null) p.targets[k] = excelTargets[k];
      }
    }
    let c = await chart(id, d, isAdmin);
    if (c && excelTargets) {
      for (const k of keys) {
        if (c.targets[k] == null) c.targets[k] = excelTargets[k];
      }
    }
    const autoRows = isAdmin
      ? await submittedReportRows(id, d, true)
      : c
        ? await submittedReportRows(id, d, false)
        : [];
    if (!c && isAdmin) {
      if (autoRows.length || excelTargets) {
        c = {
          version: 0,
          rows: autoRows.slice(0, 100),
          targets: { ...p.targets },
          note: "",
          published: false,
        };
      }
    } else if (c && Array.isArray(c.rows) && autoRows.length) {
      const autoByFood = new Map(
        autoRows.map((ar) => [String(ar.food || "").trim().toLowerCase(), ar]),
      );
      const updatedRows = c.rows.map((r) => {
        const match = autoByFood.get(String(r.food || "").trim().toLowerCase());
        return {
          ...r,
          image: r.image || match?.image || null,
          portion: r.portion || match?.portion || "",
        };
      });
      if (isAdmin) {
        const existingNames = new Set(
          updatedRows.map((r) => String(r.food || "").trim().toLowerCase()),
        );
        for (const ar of autoRows) {
          const key = String(ar.food || "").trim().toLowerCase();
          if (key && !existingNames.has(key)) {
            existingNames.add(key);
            updatedRows.push(ar);
          }
        }
      }
      c = { ...c, rows: updatedRows.slice(0, 100) };
    }
    const [allFiles, allCharts, userRecipients, allPlans, w] = await Promise.all([
      store.whereEq(COLLECTIONS.CARE_FILES, "user_id", id),
      store.whereEq(COLLECTIONS.CARE_CHARTS, "user_id", id),
      store.whereEq(COLLECTIONS.DIET_RECIPIENTS, "user_id", id),
      store.list(COLLECTIONS.DIET_PLANS),
      wellness(id, d),
    ]);

    const files = allFiles
      .filter((f) => isAdmin || f.shared || f.uploaded_by === id)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .map(({ bytes_base64: _b, disk_path: _dp, ...meta }) => meta);

    const historyByDate = new Map();
    for (const ch of allCharts) {
      if (!isAdmin && !ch.published) continue;
      const prev = historyByDate.get(ch.date);
      if (!prev || (!prev.published && ch.published)) {
        historyByDate.set(ch.date, { date: ch.date, published: ch.published });
      }
    }
    const history = Array.from(historyByDate.values())
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, 90);

    const recPlanIds = new Set(userRecipients.map((r) => r.plan_id));
    const plans = allPlans
      .filter((pl) => recPlanIds.has(pl.id) && pl.status === "published")
      .sort((a, b) => String(b.week).localeCompare(String(a.week)))
      .map((pl) => ({
        id: pl.id,
        title: pl.title,
        week: pl.week,
        program_week: pl.program_week ?? null,
        category_name: pl.category_name || "",
        source_file_name: pl.source_file_name || "",
        items: Array.isArray(pl.items) ? pl.items : [],
      }));

    res.json({
      profile: p,
      chart: c,
      totals: c ? totals(c.rows) : null,
      wellness: w,
      files,
      history,
      plans,
      week_number: weekNumber(p.joined, d),
    });
  } catch (err) {
    next(err);
  }
});

// Copy only explicitly recorded nutrition; never promote analytics estimates to actual intake.
care.get("/report-rows", admin, async (req, res, next) => {
  try {
    const id = await client(req);
    const d = date.parse(req.query.date);
    const rows = await submittedReportRows(id, d);
    ensure(
      rows.length,
      404,
      "No submitted meal report for this client and date",
    );
    ensure(
      rows.length <= 100,
      400,
      "This meal report has more than 100 foods. Enter a shorter chart manually.",
    );
    res.json({ rows });
  } catch (err) {
    next(err);
  }
});

care.put("/profile", admin, async (req, res, next) => {
  try {
    const id = await client(req);
    const b = profileSchema.parse(req.body);
    const p = await profile(id);
    ensure(
      p.version === b.version,
      409,
      "Profile changed elsewhere. Reload before saving.",
    );
    const { version, ...data } = b;
    await store.set(COLLECTIONS.CARE_PROFILES, id, {
      id,
      user_id: id,
      data,
      version: version + 1,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

care.put("/chart", admin, async (req, res, next) => {
  try {
    const id = await client(req);
    const d = date.parse(req.query.date);
    const b = chartSchema.parse(req.body);
    const old = await chart(id, d, true);
    ensure(
      (old?.version || 0) === b.version,
      409,
      "Chart changed elsewhere. Reload before saving.",
    );
    const { version, publish, ...data } = b;
    await store.set(COLLECTIONS.CARE_CHARTS, `${id}_${d}`, {
      id: `${id}_${d}`,
      user_id: id,
      date: d,
      data,
      published: publish ? 1 : 0,
      version: version + 1,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

care.put("/wellness", async (req, res, next) => {
  try {
    const id = await client(req);
    const d = date.parse(req.query.date);
    const b = wellnessSchema.parse(req.body);
    ensure(d <= today(), 400, "Future check-ins cannot be saved");
    const allowed = new Set((await profile(id)).fields.map((f) => f.id));
    ensure(
      Object.keys(b.custom).every((k) => allowed.has(k)),
      400,
      "Unknown tracking field; reload this page",
    );
    const old = await wellness(id, d);
    ensure(
      old.version === b.version,
      409,
      "Check-in changed elsewhere. Reload before saving.",
    );
    const { version, ...data } = b;
    await store.set(COLLECTIONS.CARE_WELLNESS, `${id}_${d}`, {
      id: `${id}_${d}`,
      user_id: id,
      date: d,
      data,
      version: version + 1,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

function summarizeWeights(rawEntries = [], todayDate = today()) {
  const entries = [...rawEntries]
    .filter((x) => x && x.date && Number.isFinite(Number(x.weight_kg)))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .map((x) => ({
      id: x.id,
      date: x.date,
      weight_kg: Math.round(Number(x.weight_kg) * 100) / 100,
      note: String(x.note || ""),
      updated_by: x.updated_by || "",
      updated_role: x.updated_role || "",
      updated_at: x.updated_at || "",
    }));

  const todayEntry = entries.find((e) => e.date === todayDate) || null;
  const latestEntry = entries.length ? entries[entries.length - 1] : null;
  const firstEntry = entries.length ? entries[0] : null;
  const refEntry = todayEntry || latestEntry;
  const refIdx = refEntry ? entries.findIndex((e) => e.date === refEntry.date) : -1;
  const prevEntry = refIdx > 0 ? entries[refIdx - 1] : null;

  const delta_kg =
    refEntry && prevEntry
      ? Math.round((refEntry.weight_kg - prevEntry.weight_kg) * 100) / 100
      : null;
  const total_change_kg =
    latestEntry && firstEntry && entries.length > 1
      ? Math.round((latestEntry.weight_kg - firstEntry.weight_kg) * 100) / 100
      : null;

  return {
    today: todayDate,
    today_logged: Boolean(todayEntry),
    today_weight_kg: todayEntry?.weight_kg ?? null,
    latest_weight_kg: latestEntry?.weight_kg ?? null,
    latest_date: latestEntry?.date ?? null,
    start_weight_kg: firstEntry?.weight_kg ?? null,
    delta_kg,
    total_change_kg,
    needs_reminder: !todayEntry,
    entries,
  };
}

care.get("/weights", async (req, res, next) => {
  try {
    const id = await client(req);
    const todayDate = today();
    const raw = await store.whereEq(COLLECTIONS.CARE_WEIGHTS, "user_id", id);
    const summary = summarizeWeights(raw, todayDate);

    // Create one daily notification reminder if client hasn't logged today's weight yet
    if (req.user.role === "client" && summary.needs_reminder) {
      const remId = `weight-reminder-${id}-${todayDate}`;
      try {
        const exists = await store.get(COLLECTIONS.NOTIFICATIONS, remId);
        if (!exists) {
          const clientUser = await store.get(COLLECTIONS.USERS, id);
          await store.set(COLLECTIONS.NOTIFICATIONS, remId, {
            id: remId,
            scope: "client",
            target_user_id: id,
            target_email: String(clientUser?.email || "").toLowerCase(),
            type: "weight_reminder",
            title: "Daily Weight Check-in Reminder",
            message: `Please update your weight for today (${todayDate}) on your overview page so your coach can track your progress.`,
            created_by: "system",
            created_at: new Date().toISOString(),
            read_by: [],
          });
        }
      } catch {}
    }

    res.json(summary);
  } catch (err) {
    next(err);
  }
});

care.put("/weights", async (req, res, next) => {
  try {
    const id = await client(req);
    const todayDate = today();
    const b = z
      .object({
        date: date.default(() => today()),
        weight_kg: z.number().min(15).max(400),
        note: z.string().max(300).optional(),
      })
      .parse(req.body || {});
    ensure(b.date <= todayDate, 400, "Future weight entries cannot be saved");

    const now = new Date().toISOString();
    const rounded = Math.round(b.weight_kg * 100) / 100;
    const recordId = `${id}_${b.date}`;
    await store.set(COLLECTIONS.CARE_WEIGHTS, recordId, {
      id: recordId,
      user_id: id,
      date: b.date,
      weight_kg: rounded,
      note: String(b.note || "").trim(),
      updated_by: req.user.id,
      updated_role: req.user.role,
      updated_at: now,
    });

    if (b.date === todayDate) {
      const remId = `weight-reminder-${id}-${todayDate}`;
      try {
        const rem = await store.get(COLLECTIONS.NOTIFICATIONS, remId);
        if (rem) {
          const readBy = Array.isArray(rem.read_by) ? rem.read_by : [];
          if (!readBy.includes(id)) {
            await store.update(COLLECTIONS.NOTIFICATIONS, remId, {
              read_by: [...readBy, id],
            });
          }
        }
      } catch {}
    }

    const raw = await store.whereEq(COLLECTIONS.CARE_WEIGHTS, "user_id", id);
    res.json({ ok: true, ...summarizeWeights(raw, todayDate) });
  } catch (err) {
    next(err);
  }
});

care.post("/weights/remind", admin, async (req, res, next) => {
  try {
    const id = await client(req);
    const clientUser = await store.get(COLLECTIONS.USERS, id);
    const todayDate = today();
    const created = await createNotification({
      scope: "client",
      target_user_id: id,
      target_email: String(clientUser?.email || "").toLowerCase(),
      type: "weight_reminder",
      title: "Coach Reminder: Update Today's Weight",
      message: `Hi ${clientUser?.name || "there"}, please log your weight for ${todayDate} on your overview page so your coach can review your daily chart.`,
      created_by: req.user.id,
    });
    res.status(201).json({ ok: true, notification: created });
  } catch (err) {
    next(err);
  }
});

care.get("/hydration", async (req, res, next) => {
  try {
    const id = await client(req);
    const d = date.parse(req.query.date || today());
    const w = await wellness(id, d);
    const waterLiters = w.water ?? null;
    res.json({
      date: d,
      water_liters: waterLiters,
      water_ml: waterLiters != null ? Math.round(Number(waterLiters) * 1000) : 0,
    });
  } catch (err) {
    next(err);
  }
});

care.put("/hydration", async (req, res, next) => {
  try {
    const id = await client(req);
    const b = z
      .object({
        date: date.default(() => today()),
        ml: z.number().min(0).max(20000),
      })
      .parse(req.body || {});
    const old = await wellness(id, b.date);
    const { version, ...oldData } = old;
    const waterLiters =
      b.ml > 0 ? Math.round((b.ml / 1000) * 100) / 100 : null;
    await store.set(COLLECTIONS.CARE_WELLNESS, `${id}_${b.date}`, {
      id: `${id}_${b.date}`,
      user_id: id,
      date: b.date,
      data: { ...oldData, water: waterLiters },
      version: (version || 0) + 1,
    });
    res.json({
      ok: true,
      date: b.date,
      water_liters: waterLiters,
      water_ml: Math.round(b.ml),
    });
  } catch (err) {
    next(err);
  }
});

const formats = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

care.post("/files", async (req, res, next) => {
  try {
    const id = await client(req);
    const b = z
      .object({
        name: z.string().min(1).max(200),
        base64: z.string().min(1).max(5600000),
        kind: z.enum(["reference", "lab", "weekly"]),
        title: short.min(1),
        shared: z.boolean().default(false),
        week: z.number().int().min(1).max(1000).nullable().default(null),
      })
      .parse(req.body);
    const coach = req.user.role === "admin";
    ensure(coach || b.kind === "lab", 403, "Clients may upload lab reports only");
    ensure(
      !b.shared || (coach && b.kind === "weekly"),
      400,
      "Only weekly plans can be shared",
    );
    ensure(b.kind !== "weekly" || b.week != null, 400, "Enter the week number");
    const name = b.name.replace(/[\\/\r\n\x00-\x1f]/g, "_");
    const ext = name.split(".").pop().toLowerCase();
    ensure(formats[ext], 400, "Use PDF, DOCX, XLSX, JPG or PNG");
    const bytes = Buffer.from(b.base64, "base64");
    ensure(
      bytes.length > 0 && bytes.length <= 4 * 1024 * 1024,
      400,
      "File must be 4 MB or smaller",
    );
    let valid = false;
    if (ext === "pdf") valid = bytes.subarray(0, 5).toString() === "%PDF-";
    if (ext === "png")
      valid = bytes
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (["jpg", "jpeg"].includes(ext))
      valid = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    if (["docx", "xlsx"].includes(ext)) {
      try {
        const zip = await unzipper.Open.buffer(bytes);
        valid =
          zip.files.length <= 1000 &&
          zip.files.reduce((s, f) => s + f.uncompressedSize, 0) <=
            30 * 1024 * 1024 &&
          zip.files.some(
            (f) =>
              f.path ===
              (ext === "docx" ? "word/document.xml" : "xl/workbook.xml"),
          );
      } catch {
        valid = false;
      }
    }
    ensure(valid, 400, "File contents do not match its type");
    const fileId = randomUUID();
    const record = {
      id: fileId,
      user_id: id,
      name,
      mime: formats[ext],
      kind: b.kind,
      shared: coach && b.shared ? 1 : 0,
      week: b.week,
      title: b.title,
      uploaded_by: req.user.id,
      created_at: new Date().toISOString(),
    };
    if (bytes.length <= 650 * 1024 || !store.isLiveFirestore) {
      record.bytes_base64 = bytes.toString("base64");
    } else {
      const dir = path.join(getUploadDir(), "care-files");
      mkdirSync(dir, { recursive: true });
      const diskPath = path.join(dir, fileId);
      writeFileSync(diskPath, bytes);
      record.disk_path = diskPath;
    }
    await store.set(COLLECTIONS.CARE_FILES, fileId, record);
    res.status(201).json({ id: fileId });
  } catch (err) {
    next(err);
  }
});

care.get("/files/:id", async (req, res, next) => {
  try {
    const f = await store.get(COLLECTIONS.CARE_FILES, req.params.id);
    ensure(
      f &&
        (req.user.role === "admin" ||
          (f.user_id === req.user.id &&
            (f.shared || f.uploaded_by === req.user.id))),
      404,
      "File not found",
    );
    const buf = f.bytes_base64
      ? Buffer.from(f.bytes_base64, "base64")
      : f.disk_path && existsSync(f.disk_path)
        ? readFileSync(f.disk_path)
        : null;
    ensure(buf, 404, "File contents not found");
    res
      .set({
        "Content-Type": f.mime,
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
        "X-Content-Type-Options": "nosniff",
      })
      .send(buf);
  } catch (err) {
    next(err);
  }
});

care.get("/chart.xlsx", async (req, res, next) => {
  try {
    const id = await client(req);
    const d = date.parse(req.query.date);
    const c = await chart(id, d, req.user.role === "admin");
    ensure(c, 404, "No available daily chart");
    const [p, w, userRow] = await Promise.all([
      profile(id),
      wellness(id, d),
      store.get(COLLECTIONS.USERS, id),
    ]);
    const sum = totals(c.rows);
    const wb = new ExcelJS.Workbook();
    const s = wb.addWorksheet("Daily food chart");
    const name = userRow?.name || "Client";
    s.addRow(["ChatHeal · Daily nutrition", name, d]);
    s.addRow(["Week", weekNumber(p.joined, d) ?? "Joining date not set"]);
    s.addRow([
      "Food",
      "Portion",
      "Servings",
      "Energy (kcal)",
      "Protein (g)",
      "Fat (g)",
      "Carbs (g)",
      "Fibre (g)",
    ]);
    for (const r of c.rows)
      s.addRow([
        r.food,
        r.portion,
        r.servings,
        ...keys.map((k) =>
          r[k] == null ? null : Math.round(r[k] * r.servings * 100) / 100,
        ),
      ]);
    s.addRow(["Actual intake", "", "", ...keys.map((k) => sum[k])]);
    s.addRow([
      "Daily target",
      "",
      "",
      ...keys.map((k) =>
        k === "calories" && c.targets.calories_min != null
          ? `${c.targets.calories_min} – ${c.targets.calories ?? "not set"}`
          : c.targets[k],
      ),
    ]);
    s.addRow([
      "Remaining to target (negative = over)",
      "",
      "",
      ...keys.map((k) =>
        sum[k] == null || c.targets[k] == null
          ? null
          : Math.round((c.targets[k] - sum[k]) * 100) / 100,
      ),
    ]);
    s.addRow(["Coach note", c.note]);
    s.addRow(["Hydration (L)", w.water, "Target (L)", c.targets.water]);
    s.addRow([
      "Sleep",
      w.sleep,
      "Wake-up",
      w.wake,
      "Night awakenings",
      w.awakenings,
    ]);
    s.addRow(["Fitness focus", w.fitness, "Duration (minutes)", w.minutes]);
    for (const f of p.fields) s.addRow([f.label, w.custom[f.id] || ""]);
    s.addRow([
      "Blank nutrient = not recorded. Calorie balance uses the upper target.",
    ]);
    s.columns.forEach((col, i) => {
      col.width = i === 0 ? 42 : 23;
      col.alignment = { wrapText: true, vertical: "top" };
    });
    for (const n of [1, 3]) {
      s.getRow(n).font = { bold: true, color: { argb: "FFFFFFFF" } };
      s.getRow(n).fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FF0D7261" },
      };
    }
    s.views = [{ state: "frozen", ySplit: 3 }];
    const safeFileClient =
      String(name)
        .replace(/[^a-zA-Z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "Client";
    res
      .set({
        "Content-Type": formats.xlsx,
        "Content-Disposition": `attachment; filename="${safeFileClient}-chart-${d}.xlsx"`,
      })
      .send(Buffer.from(await wb.xlsx.writeBuffer()));
  } catch (err) {
    next(err);
  }
});

care.get("/client-plans", admin, async (req, res, next) => {
  try {
    const id = await client(req);
    const [allRecipients, allPlans] = await Promise.all([
      store.list(COLLECTIONS.DIET_RECIPIENTS),
      store.list(COLLECTIONS.DIET_PLANS),
    ]);
    const recPlanIds = new Set(
      allRecipients.filter((r) => r.user_id === id).map((r) => r.plan_id),
    );
    const namesByPlan = new Map();
    for (const r of allRecipients) {
      const list = namesByPlan.get(r.plan_id) || [];
      if (r.name) list.push(r.name);
      namesByPlan.set(r.plan_id, list);
    }
    const plans = allPlans
      .filter((p) => {
        if (recPlanIds.has(p.id)) return true;
        return (
          Array.isArray(p.target_user_ids) && p.target_user_ids.includes(id)
        );
      })
      .map((p) => ({
        id: p.id,
        title: p.title,
        category_id: p.category_id,
        category_name: p.category_name,
        week: p.week,
        program_week: p.program_week ?? null,
        status: p.status,
        published_at: p.published_at || null,
        source_file_name: p.source_file_name || "",
        recipient_names: namesByPlan.get(p.id) || [],
        items: Array.isArray(p.items) ? p.items : [],
      }))
      .sort((a, b) => {
        const wa = a.program_week || 1;
        const wb = b.program_week || 1;
        if (wa !== wb) return wa - wb;
        return String(a.week).localeCompare(String(b.week));
      });
    res.json({ plans });
  } catch (err) {
    next(err);
  }
});

care.post("/clear-week", admin, async (req, res, next) => {
  try {
    const id = await client(req);
    const d = date.parse(req.query.date || req.body?.date || today());
    const p = await profile(id);
    const wk = weekNumber(p.joined, d);

    let weekStart = d;
    let weekEnd = d;
    const joinedMs = Date.parse(p.joined || "");
    if (Number.isFinite(joinedMs)) {
      const startMs = joinedMs + (wk - 1) * 7 * 86400000;
      const endMs = startMs + 6 * 86400000;
      weekStart = new Date(startMs).toISOString().slice(0, 10);
      weekEnd = new Date(endMs).toISOString().slice(0, 10);
    } else {
      const dMs = Date.parse(d);
      weekStart = new Date(dMs - 6 * 86400000).toISOString().slice(0, 10);
      weekEnd = d;
    }

    const inWeek = (rowDate) =>
      typeof rowDate === "string" && rowDate >= weekStart && rowDate <= weekEnd;

    const [charts, wellnessRows, reports, logs] = await Promise.all([
      store.whereEq(COLLECTIONS.CARE_CHARTS, "user_id", id),
      store.whereEq(COLLECTIONS.CARE_WELLNESS, "user_id", id),
      store.whereEq(COLLECTIONS.DIET_REPORTS, "user_id", id),
      store.whereEq(COLLECTIONS.FOOD_LOGS, "user_id", id),
    ]);

    let clearedCharts = 0;
    let clearedWellness = 0;
    let clearedReports = 0;
    let clearedLogs = 0;

    for (const c of charts) {
      if (inWeek(c.date) && (await store.remove(COLLECTIONS.CARE_CHARTS, c.id))) {
        clearedCharts += 1;
      }
    }
    for (const w of wellnessRows) {
      if (inWeek(w.date) && (await store.remove(COLLECTIONS.CARE_WELLNESS, w.id))) {
        clearedWellness += 1;
      }
    }
    for (const r of reports) {
      if (inWeek(r.date) && (await store.remove(COLLECTIONS.DIET_REPORTS, r.id))) {
        clearedReports += 1;
      }
    }
    for (const l of logs) {
      if (inWeek(l.date) && (await store.remove(COLLECTIONS.FOOD_LOGS, l.id))) {
        clearedLogs += 1;
      }
    }

    res.json({
      ok: true,
      week_number: wk,
      week_start: weekStart,
      week_end: weekEnd,
      cleared: {
        charts: clearedCharts,
        wellness: clearedWellness,
        reports: clearedReports,
        logs: clearedLogs,
      },
    });
  } catch (err) {
    next(err);
  }
});
