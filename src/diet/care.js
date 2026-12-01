import { Router } from "express";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import unzipper from "unzipper";
import { db } from "../database/client.js";
import { repo } from "../repositories/portal.repository.js";
import { admin } from "../middleware/auth.js";
import { ensure } from "../shared/errors.js";
import { date } from "../shared/schemas.js";

export const care = Router();
const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
    new Date(),
  );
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
db.exec(`CREATE TABLE IF NOT EXISTS care_profiles(user_id TEXT PRIMARY KEY REFERENCES users(id),data TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS care_charts(user_id TEXT NOT NULL REFERENCES users(id),date TEXT NOT NULL,data TEXT NOT NULL,published INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(user_id,date));
CREATE TABLE IF NOT EXISTS care_wellness(user_id TEXT NOT NULL REFERENCES users(id),date TEXT NOT NULL,data TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(user_id,date));
CREATE TABLE IF NOT EXISTS care_files(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,mime TEXT NOT NULL,kind TEXT NOT NULL,shared INTEGER NOT NULL,week INTEGER,title TEXT NOT NULL,bytes BLOB NOT NULL,uploaded_by TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL);`);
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
function client(req) {
  const id =
    req.user.role === "admin" ? String(req.query.user_id || "") : req.user.id;
  ensure(
    repo.one("SELECT id FROM users WHERE id=? AND role='client'", id),
    404,
    "Select a valid client",
  );
  return id;
}
function profile(id) {
  const row = repo.one("SELECT * FROM care_profiles WHERE user_id=?", id);
  return row
    ? { ...JSON.parse(row.data), version: row.version }
    : {
        joined: null,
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
export function estimateMacros(food) {
  const s = String(food || "").toLowerCase();
  if (s.includes("pumpkin") || s.includes("pumkin")) return { calories: 45, protein: 1, fat: 0.2, carbs: 10, fiber: 2 };
  if (s.includes("fenugreek") || s.includes("cumin 1tbs")) return { calories: 35, protein: 2, fat: 1, carbs: 5, fiber: 3 };
  if (s.includes("seeds powder")) return { calories: 140, protein: 6, fat: 11, carbs: 5, fiber: 4 };
  if (s.includes("curd") && s.includes("chia") && s.includes("apple")) return { calories: 210, protein: 7.6, fat: 9, carbs: 26.9, fiber: 7.2 };
  if (s.includes("egg") && s.includes("chia")) return { calories: 540, protein: 26, fat: 18, carbs: 64, fiber: 13 };
  if (s.includes("egg")) return { calories: 155, protein: 12.6, fat: 10.6, carbs: 1.1, fiber: 0 };
  if (s.includes("payaru") && !s.includes("dosai")) return { calories: 65, protein: 4.5, fat: 0.4, carbs: 11.5, fiber: 3.8 };
  if (s.includes("sweet potato")) return { calories: 43, protein: 0.8, fat: 0.1, carbs: 10, fiber: 1.5 };
  if (s.includes("carror") || (s.includes("carrot") && s.includes("cucumber") && !s.includes("dosai"))) return { calories: 30, protein: 0.8, fat: 0.2, carbs: 6.5, fiber: 2 };
  if (s.includes("chicken") && s.includes("millet")) return { calories: 610, protein: 36, fat: 14, carbs: 78, fiber: 12 };
  if (s.includes("fish") && s.includes("millet")) return { calories: 580, protein: 34, fat: 12, carbs: 78, fiber: 12 };
  if (s.includes("mutton") && s.includes("millet")) return { calories: 600, protein: 35, fat: 14, carbs: 78, fiber: 12 };
  if ((s.includes("soya") || s.includes("soyachunks")) && s.includes("millet")) return { calories: 590, protein: 42, fat: 8, carbs: 82, fiber: 14 };
  if (s.includes("chicken")) return { calories: 165, protein: 31, fat: 3.6, carbs: 0, fiber: 0 };
  if (s.includes("fish")) return { calories: 130, protein: 22, fat: 4.5, carbs: 0, fiber: 0 };
  if (s.includes("mutton")) return { calories: 210, protein: 25, fat: 12, carbs: 0, fiber: 0 };
  if (s.includes("soya") || s.includes("soyachunks")) return { calories: 172, protein: 26, fat: 0.3, carbs: 16.5, fiber: 6.5 };
  if (s.includes("guava")) return { calories: 102, protein: 3.8, fat: 1.4, carbs: 21.5, fiber: 8.1 };
  if (s.includes("keerai")) return { calories: 95, protein: 4, fat: 4.5, carbs: 9, fiber: 4 };
  if (s.includes("poriyal")) return { calories: 110, protein: 3, fat: 5.5, carbs: 12, fiber: 3.5 };
  if (s.includes("millet") || (s.includes("sambar") && s.includes("rasam"))) return { calories: 240, protein: 6, fat: 3, carbs: 48, fiber: 5 };
  if (s.includes("dosai") || s.includes("dosa")) return { calories: 145, protein: 6, fat: 2.5, carbs: 24, fiber: 4 };
  if (s.includes("salad") || (s.includes("cucumber") && s.includes("tomato"))) return { calories: 45, protein: 1.5, fat: 0.3, carbs: 9.5, fiber: 3 };
  if (s.includes("black channa")) return { calories: 210, protein: 11, fat: 3.5, carbs: 34, fiber: 9 };
  if (s.includes("adai")) return { calories: 290, protein: 13, fat: 7.5, carbs: 42, fiber: 6 };
  if (s.includes("cutlet")) return { calories: 250, protein: 12, fat: 9, carbs: 30, fiber: 5 };
  if (s.includes("rajma")) return { calories: 240, protein: 12, fat: 2, carbs: 42, fiber: 9 };
  if (s.includes("amla water") || s.includes("liters")) return { calories: 30, protein: 1, fat: 0, carbs: 6, fiber: 2 };
  return { calories: 150, protein: 5, fat: 4, carbs: 22, fiber: 3 };
}
export function planTargetsForDate(id, d) {
  const dayIdx = (new Date(d + "T00:00:00Z").getUTCDay() + 6) % 7;
  const plans = repo.all(
    "SELECT p.items FROM diet_plans p JOIN diet_recipients r ON r.plan_id=p.id WHERE r.user_id=? AND p.status='published' AND p.week<=? AND date(p.week,'+6 days')>=?",
    id,
    d,
    d,
  );
  if (!plans.length) return null;
  const sum = { calories: 0, protein: 0, fat: 0, carbs: 0, fiber: 0 };
  let count = 0;
  for (const p of plans) {
    const items = JSON.parse(p.items || "[]").filter(
      (i) => i.day === undefined || Number(i.day) === dayIdx,
    );
    for (const i of items) {
      const m = estimateMacros(`${i.food || ""} ${i.planned || ""}`);
      for (const k of keys) sum[k] += m[k] || 0;
      count++;
    }
  }
  return count ? sum : null;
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
function chart(id, d, isAdmin) {
  const r = repo.one(
    "SELECT * FROM care_charts WHERE user_id=? AND date=?",
    id,
    d,
  );
  return r && (isAdmin || r.published)
    ? { ...JSON.parse(r.data), version: r.version, published: !!r.published }
    : null;
}
function wellness(id, d) {
  const r = repo.one(
    "SELECT * FROM care_wellness WHERE user_id=? AND date=?",
    id,
    d,
  );
  return r
    ? { ...JSON.parse(r.data), version: r.version }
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
function submittedReportRows(id, d, includeDrafts = false) {
  const reports = repo.all(
    `SELECT r.entries,r.extras,p.items FROM diet_reports r JOIN diet_plans p ON p.id=r.plan_id WHERE r.user_id=? AND r.date=? ${includeDrafts ? "" : "AND r.submitted_at IS NOT NULL"}`,
    id,
    d,
  );
  const rows = [];
  for (const r of reports) {
    const items = JSON.parse(r.items);
    for (const e of JSON.parse(r.entries)) {
      if (e.status === "skipped") continue;
      const item = items.find((i) => i.id === e.id);
      const est =
        e.status === "planned"
          ? estimateMacros(`${item?.food || ""} ${item?.planned || ""}`)
          : null;
      rows.push({
        id: randomUUID(),
        food:
          (e.status === "changed" && e.replacement_food) ||
          item?.food ||
          "Meal",
        portion:
          e.quantity != null ? `${e.quantity} ${e.unit}` : item?.planned || "",
        servings: 1,
        ...Object.fromEntries(
          keys.map((k) => [k, e[k] != null ? e[k] : (est?.[k] ?? null)]),
        ),
      });
    }
    for (const e of JSON.parse(r.extras))
      rows.push({
        id: randomUUID(),
        food: e.food,
        portion: `${e.quantity} ${e.unit}`,
        servings: 1,
        ...Object.fromEntries(keys.map((k) => [k, e[k] ?? null])),
      });
  }
  return rows;
}
care.get("/workspace", (req, res) => {
  const id = client(req),
    d = date.parse(req.query.date || today()),
    p = profile(id),
    isAdmin = req.user.role === "admin";
  if (!isAdmin) delete p.private_notes;
  const excelTargets = planTargetsForDate(id, d);
  if (excelTargets) {
    for (const k of keys) {
      if (p.targets[k] == null) p.targets[k] = excelTargets[k];
    }
  }
  let c = chart(id, d, isAdmin);
  if (c && excelTargets) {
    for (const k of keys) {
      if (c.targets[k] == null) c.targets[k] = excelTargets[k];
    }
  }
  if (!c) {
    const autoRows = submittedReportRows(id, d, true);
    if (autoRows.length || excelTargets) {
      c = {
        version: 0,
        rows: autoRows.slice(0, 100),
        targets: { ...p.targets },
        note: "",
        published: autoRows.length > 0,
      };
    }
  }
  const files = repo.all(
    `SELECT id,name,mime,kind,shared,week,title,created_at FROM care_files WHERE user_id=? ${isAdmin ? "" : "AND (shared=1 OR uploaded_by=?)"} ORDER BY created_at DESC`,
    id,
    ...(isAdmin ? [] : [id]),
  );
  const history = repo.all(
    `SELECT date,published FROM care_charts WHERE user_id=? ${isAdmin ? "" : "AND published=1"} ORDER BY date DESC LIMIT 90`,
    id,
  );
  const plans = repo.all(
    `SELECT p.id,p.title,p.week FROM diet_plans p JOIN diet_recipients r ON r.plan_id=p.id WHERE r.user_id=? AND p.status='published' ORDER BY p.week DESC`,
    id,
  );
  res.json({
    profile: p,
    chart: c,
    totals: c ? totals(c.rows) : null,
    wellness: wellness(id, d),
    files,
    history,
    plans,
    week_number: weekNumber(p.joined, d),
  });
});
// Copy only explicitly recorded nutrition; never promote analytics estimates to actual intake.
care.get("/report-rows", admin, (req, res) => {
  const id = client(req),
    d = date.parse(req.query.date);
  const rows = submittedReportRows(id, d);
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
});
care.put("/profile", admin, (req, res) => {
  const id = client(req),
    b = profileSchema.parse(req.body);
  repo.transaction(() => {
    const p = profile(id);
    ensure(
      p.version === b.version,
      409,
      "Profile changed elsewhere. Reload before saving.",
    );
    const { version, ...data } = b;
    repo.run(
      "INSERT INTO care_profiles VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data,version=excluded.version",
      id,
      JSON.stringify(data),
      version + 1,
    );
  });
  res.json({ ok: true });
});
care.put("/chart", admin, (req, res) => {
  const id = client(req),
    d = date.parse(req.query.date),
    b = chartSchema.parse(req.body);
  repo.transaction(() => {
    const old = chart(id, d, true);
    ensure(
      (old?.version || 0) === b.version,
      409,
      "Chart changed elsewhere. Reload before saving.",
    );
    const { version, publish, ...data } = b;
    repo.run(
      "INSERT INTO care_charts VALUES (?,?,?,?,?) ON CONFLICT(user_id,date) DO UPDATE SET data=excluded.data,published=excluded.published,version=excluded.version",
      id,
      d,
      JSON.stringify(data),
      publish ? 1 : 0,
      version + 1,
    );
  });
  res.json({ ok: true });
});
care.put("/wellness", (req, res) => {
  const id = client(req),
    d = date.parse(req.query.date),
    b = wellnessSchema.parse(req.body);
  ensure(d <= today(), 400, "Future check-ins cannot be saved");
  const allowed = new Set(profile(id).fields.map((f) => f.id));
  ensure(
    Object.keys(b.custom).every((k) => allowed.has(k)),
    400,
    "Unknown tracking field; reload this page",
  );
  repo.transaction(() => {
    const old = wellness(id, d);
    ensure(
      old.version === b.version,
      409,
      "Check-in changed elsewhere. Reload before saving.",
    );
    const { version, ...data } = b;
    repo.run(
      "INSERT INTO care_wellness VALUES (?,?,?,?) ON CONFLICT(user_id,date) DO UPDATE SET data=excluded.data,version=excluded.version",
      id,
      d,
      JSON.stringify(data),
      version + 1,
    );
  });
  res.json({ ok: true });
});
const formats = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};
care.post("/files", async (req, res) => {
  const id = client(req);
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
  repo.run(
    "INSERT INTO care_files VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    fileId,
    id,
    name,
    formats[ext],
    b.kind,
    coach && b.shared ? 1 : 0,
    b.week,
    b.title,
    bytes,
    req.user.id,
    new Date().toISOString(),
  );
  res.status(201).json({ id: fileId });
});
care.get("/files/:id", (req, res) => {
  const f = repo.one("SELECT * FROM care_files WHERE id=?", req.params.id);
  ensure(
    f &&
      (req.user.role === "admin" ||
        (f.user_id === req.user.id &&
          (f.shared || f.uploaded_by === req.user.id))),
    404,
    "File not found",
  );
  res
    .set({
      "Content-Type": f.mime,
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "X-Content-Type-Options": "nosniff",
    })
    .send(Buffer.from(f.bytes));
});
care.get("/chart.xlsx", async (req, res) => {
  const id = client(req),
    d = date.parse(req.query.date),
    c = chart(id, d, req.user.role === "admin");
  ensure(c, 404, "No available daily chart");
  const p = profile(id),
    w = wellness(id, d),
    sum = totals(c.rows),
    wb = new ExcelJS.Workbook(),
    s = wb.addWorksheet("Daily food chart");
  const name = repo.one("SELECT name FROM users WHERE id=?", id).name;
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
  res
    .set({
      "Content-Type": formats.xlsx,
      "Content-Disposition": `attachment; filename="ChatHeal-chart-${d}.xlsx"`,
    })
    .send(Buffer.from(await wb.xlsx.writeBuffer()));
});
