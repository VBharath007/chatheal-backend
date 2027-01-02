import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
const temp = mkdtempSync(join(tmpdir(), "care-test-"));
process.env.DATABASE_PATH = join(temp, "test.sqlite");
const { app } = await import("../src/app.js");
const { COLLECTIONS, store } = await import("../src/repositories/portal.repository.js");
const { hashPassword } = await import("../src/shared/password.js");
const { totals, weekNumber } = await import("../src/diet/care.js");
let server,
  base,
  cookies = {};
const day = "2026-11-14",
  q = "?user_id=alice&date=" + day;
async function call(path, method = "GET", body, who = "coach") {
  const r = await fetch(base + "/diet/care" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(cookies[who] ? { cookie: cookies[who] } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
}
const getFile = (id, who) =>
  fetch(base + "/diet/care/files/" + id, { headers: { cookie: cookies[who] } });
before(async () => {
  for (const id of ["coach", "alice", "bob"])
    await store.set(COLLECTIONS.USERS, id, {
      id,
      name: id,
      email: id + "@example.com",
      password: hashPassword("TestingPassword123!"),
      role: id === "coach" ? "admin" : "client",
      goal: 2000,
      active: 1,
      enrolled: 1,
    });
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = "http://127.0.0.1:" + server.address().port + "/api";
  for (const id of ["coach", "alice", "bob"]) {
    const r = await fetch(base + "/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: id + "@example.com",
        password: "TestingPassword123!",
      }),
    });
    cookies[id] = r.headers.get("set-cookie").split(";")[0];
  }
});
after(async () => {
  await new Promise((r) => server.close(r));
  await store.clearTestMemory();
  rmSync(temp, { recursive: true });
});
test("care workflow preserves privacy, calculates charts, accepts check-ins and exports", async () => {
  assert.equal(
    (await call("/workspace" + q, "GET", null, "anonymous")).status,
    401,
  );
  const fresh = (await call("/workspace" + q)).body;
  assert.equal(fresh.profile.tests.length, 11);
  const p = {
    ...fresh.profile,
    joined: "2026-11-01",
    private_notes: "PRIVATE CLINICAL NOTES",
    fields: [{ id: "energy", label: "Energy level" }],
    targets: {
      calories_min: 1900,
      calories: 2200,
      protein: 80,
      fat: null,
      carbs: null,
      fiber: 35,
      water: 3,
    },
  };
  assert.equal((await call("/profile" + q, "PUT", p, "alice")).status, 403);
  assert.equal((await call("/profile" + q, "PUT", p)).status, 200);
  assert.equal((await call("/profile" + q, "PUT", p)).status, 409);
  const own = (await call("/workspace?date=" + day, "GET", null, "alice")).body;
  assert.equal(own.profile.private_notes, undefined);
  assert.equal(own.week_number, 2);
  assert.equal(
    (await call("/workspace" + q, "GET", null, "bob")).body.profile.joined,
    null,
  );
  const row = {
      id: "one",
      food: "Food portion",
      portion: "100 g",
      servings: 2,
      calories: 120,
      protein: 5,
      fat: 2,
      carbs: 20,
      fiber: 3,
    },
    c = {
      version: 0,
      rows: [row],
      targets: p.targets,
      note: "Shared note",
      publish: false,
    };
  assert.equal((await call("/chart" + q, "PUT", c, "alice")).status, 403);
  assert.equal((await call("/chart" + q, "PUT", c)).status, 200);
  assert.equal(
    (await call("/workspace?date=" + day, "GET", null, "alice")).body.chart,
    null,
  );
  assert.equal(
    (await call("/chart" + q, "PUT", { ...c, version: 1, publish: true }))
      .status,
    200,
  );
  assert.equal(
    (await call("/workspace?date=" + day, "GET", null, "alice")).body.totals
      .calories,
    240,
  );
  assert.equal(
    (await call("/chart" + q, "PUT", { ...c, version: 1 })).status,
    409,
  );
  assert.equal(
    (
      await call("/chart" + q, "PUT", {
        ...c,
        version: 2,
        rows: [{ ...row, calories: -1 }],
      })
    ).status,
    400,
  );
  const w = {
    version: 0,
    water: 2.5,
    sleep: "22:30",
    wake: "06:30",
    awakenings: 1,
    fitness: "Walking",
    minutes: 30,
    custom: { energy: "Good" },
  };
  assert.equal(
    (await call("/wellness?date=" + day, "PUT", w, "alice")).status,
    200,
  );
  assert.equal(
    (await call("/wellness?date=" + day, "PUT", w, "alice")).status,
    409,
  );
  assert.equal(
    (
      await call(
        "/wellness?date=" + day,
        "PUT",
        { ...w, version: 1, sleep: "25:00" },
        "alice",
      )
    ).status,
    400,
  );
  assert.equal(
    (await call("/wellness?date=2099-01-01", "PUT", w, "alice")).status,
    400,
  );
  assert.equal(
    (
      await call("/wellness" + q, "PUT", {
        ...w,
        version: 1,
        custom: { injected: "oops" },
      })
    ).status,
    400,
  );
  assert.equal(
    (await call("/workspace" + q)).body.wellness.custom.energy,
    "Good",
  );
  const f = {
    name: "notes.pdf",
    base64: Buffer.from("%PDF-1.4\nSynthetic fixture\n%%EOF").toString(
      "base64",
    ),
    title: "Private notes",
    kind: "reference",
    shared: false,
  };
  const up = await call("/files" + q, "POST", f);
  assert.equal(up.status, 201);
  assert.equal((await getFile(up.body.id, "alice")).status, 404);
  assert.equal((await getFile(up.body.id, "bob")).status, 404);
  assert.equal((await getFile(up.body.id, "coach")).status, 200);
  assert.equal(
    (await call("/files" + q, "POST", { ...f, shared: true })).status,
    400,
  );
  assert.equal((await call("/files" + q, "POST", f, "alice")).status, 403);
  assert.equal(
    (
      await call("/files" + q, "POST", {
        ...f,
        base64: Buffer.from("<html>oops</html>").toString("base64"),
      })
    ).status,
    400,
  );
  assert.equal(
    (await call("/files?date=" + day, "POST", { ...f, kind: "lab" }, "alice"))
      .status,
    201,
  );
  const weekly = await call("/files" + q, "POST", {
    ...f,
    kind: "weekly",
    title: "Weekly plan",
    shared: true,
    week: 2,
  });
  assert.equal(weekly.status, 201);
  assert.equal((await getFile(weekly.body.id, "bob")).status, 404);
  const files = (await call("/workspace?date=" + day, "GET", null, "alice"))
    .body.files;
  assert.equal(files.length, 2);
  assert(!files.some((x) => x.id === up.body.id));
  const r = await fetch(base + "/diet/care/chart.xlsx?date=" + day, {
    headers: { cookie: cookies.alice },
  });
  assert.equal(r.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await r.arrayBuffer()));
  const rows = wb.worksheets[0].getSheetValues();
  assert(rows.some((x) => x?.[1] === "Actual intake" && x[4] === 240));
  assert(
    rows.some(
      (x) =>
        x?.[1] === "Remaining to target (negative = over)" && x[4] === 1960,
    ),
  );
  assert(rows.some((x) => x?.[1] === "Energy level" && x[2] === "Good"));
  assert(!JSON.stringify(rows).includes("PRIVATE CLINICAL NOTES"));
  assert.equal(
    (
      await fetch(base + "/diet/care/chart.xlsx" + q, {
        headers: { cookie: cookies.bob },
      })
    ).status,
    404,
  );
});
test("missing values remain unknown; week boundaries follow joining date", () => {
  const r = {
    servings: 2,
    calories: 100,
    protein: null,
    fat: 0,
    carbs: 10,
    fiber: 2,
  };
  assert.deepEqual(totals([r]), {
    calories: 200,
    protein: null,
    fat: 0,
    carbs: 20,
    fiber: 4,
  });
  assert.equal(totals([]).calories, null);
  assert.equal(weekNumber("2026-11-01", "2026-11-07"), 1);
  assert.equal(weekNumber("2026-11-01", "2026-11-08"), 2);
  assert.equal(weekNumber("2026-11-01", "2026-10-31"), null);
});
test("copy submitted meals uses recorded values and excludes skipped foods", async () => {
  assert.equal((await call("/report-rows" + q)).status, 404);
  assert.equal(
    (await call("/report-rows" + q, "GET", null, "alice")).status,
    403,
  );
  await store.set(COLLECTIONS.DIET_CATEGORIES, "copy-category", {
    id: "copy-category",
    name: "Copy test",
  });
  await store.set(COLLECTIONS.DIET_PLANS, "copy-plan", {
    id: "copy-plan",
    category_id: "copy-category",
    category_name: "Copy test",
    week: "2026-11-09",
    title: "Copy plan",
    items: [
      { id: "a", food: "Original meal", planned: "100 g" },
      { id: "b", food: "Skipped", planned: "50 g" },
    ],
    created_by: "coach",
  });
  await store.set(COLLECTIONS.DIET_REPORTS, `copy-plan_alice_${day}`, {
    id: `copy-plan_alice_${day}`,
    plan_id: "copy-plan",
    user_id: "alice",
    date: day,
    entries: [
      {
        id: "a",
        status: "changed",
        replacement_food: "Actual meal",
        quantity: 150,
        unit: "g",
        calories: 123,
        protein: null,
      },
      { id: "b", status: "skipped", calories: 50 },
    ],
    extras: [
      { food: "Extra fruit", quantity: 1, unit: "piece", calories: 80 },
    ],
    submitted_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const result = await call("/report-rows" + q);
  assert.equal(result.status, 200);
  assert.equal(result.body.rows.length, 2);
  assert.equal(result.body.rows[0].food, "Actual meal");
  assert.equal(result.body.rows[0].portion, "150 g");
  assert.equal(result.body.rows[0].calories, 123);
  assert.equal(result.body.rows[0].protein, null);
  assert.equal(result.body.rows[1].food, "Extra fruit");
});

test("client nutrition chart stays hidden until admin clicks Check & Submit Report", async () => {
  const gateDay = "2026-11-16";
  await store.set(COLLECTIONS.DIET_PLANS, "gate-plan", {
    id: "gate-plan",
    category_id: "copy-category",
    category_name: "Copy test",
    week: gateDay,
    status: "published",
    title: "Gate plan",
    items: [{ id: "m1", day: 0, meal: "Empty Stomach", food: "White Pumkin Juice", planned: "210 ml" }],
    created_by: "coach",
  });
  await store.set(COLLECTIONS.DIET_RECIPIENTS, "gate-plan_alice", {
    id: "gate-plan_alice",
    plan_id: "gate-plan",
    user_id: "alice",
  });
  // Client saves a draft/submitted report before admin reviews & submits it
  await store.set(COLLECTIONS.DIET_REPORTS, `gate-plan_alice_${gateDay}`, {
    id: `gate-plan_alice_${gateDay}`,
    plan_id: "gate-plan",
    user_id: "alice",
    date: gateDay,
    entries: [
      { id: "m1", status: "planned", quantity: 210, unit: "ml", calories: 36.64, protein: 1.66 },
    ],
    extras: [],
    submitted_at: null,
    updated_at: new Date().toISOString(),
  });

  // Client workspace must NOT show chart rows until admin submits
  const beforeAdmin = (await call(`/workspace?date=${gateDay}`, "GET", null, "alice")).body;
  assert.equal(beforeAdmin.chart, null);
  assert.equal(beforeAdmin.totals, null);

  // Admin clicks "Check & Submit Report" (/diet/reports/review)
  const adminSubmit = await fetch(base + "/diet/reports/review", {
    method: "PUT",
    headers: { "Content-Type": "application/json", cookie: cookies.coach },
    body: JSON.stringify({
      plan_id: "gate-plan",
      user_id: "alice",
      date: gateDay,
      submit: true,
      entries: [
        { id: "m1", status: "planned", quantity: 210, unit: "ml", calories: 36.64, protein: 1.66 },
      ],
      extras: [],
    }),
  });
  assert.equal(adminSubmit.status, 200);

  // Now client sees the admin-verified chart rows
  const afterAdmin = (await call(`/workspace?date=${gateDay}`, "GET", null, "alice")).body;
  assert.ok(afterAdmin.chart && afterAdmin.chart.published === true);
  assert.equal(afterAdmin.chart.rows.length, 1);
  assert.equal(afterAdmin.chart.rows[0].calories, 36.64);

  // Client downloading printable weekly chart Excel gets transposed Days-on-top + tick rows
  const xlsxRes = await fetch(`${base}/diet/plans/gate-plan/source.xlsx`, {
    headers: { cookie: cookies.alice },
  });
  assert.equal(xlsxRes.status, 200);
  const cd = xlsxRes.headers.get("content-disposition") || "";
  assert.match(cd, /alice_W\d+\.xlsx/i);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await xlsxRes.arrayBuffer()));
  const ws = wb.worksheets[0];
  assert.match(String(ws.getRow(1).getCell(1).value), /alice/i);
  assert.equal(ws.pageSetup.orientation, "landscape");
  assert.equal(ws.getRow(4).getCell(1).value, "Meal / Routine");
  assert.ok(String(ws.getRow(4).getCell(2).value).includes("Monday"));
  assert.equal(ws.getRow(5).getCell(1).value, "EMPTY STOMACH");
  assert.equal(ws.getRow(6).getCell(2).value, "☐ Done");
});

test("daily weight tracking saves per-date weights, triggers reminder when unlogged, and clears when logged", async () => {
  const todayIST = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const yestObj = new Date(todayIST + "T00:00:00Z");
  yestObj.setUTCDate(yestObj.getUTCDate() - 1);
  const yest = yestObj.toISOString().slice(0, 10);

  // Client logs yesterday's weight first -> today is still unlogged so needs_reminder = true
  const putYest = await call("/weights", "PUT", { date: yest, weight_kg: 70.5 }, "alice");
  assert.equal(putYest.status, 200);
  assert.equal(putYest.body.today_logged, false);
  assert.equal(putYest.body.needs_reminder, true);

  const beforeToday = await call("/weights", "GET", null, "alice");
  assert.equal(beforeToday.status, 200);
  assert.equal(beforeToday.body.needs_reminder, true);
  assert.equal(beforeToday.body.latest_weight_kg, 70.5);

  // Client logs today's weight -> reminder clears and delta is calculated
  const putToday = await call("/weights", "PUT", { date: todayIST, weight_kg: 70.1 }, "alice");
  assert.equal(putToday.status, 200);
  assert.equal(putToday.body.today_logged, true);
  assert.equal(putToday.body.today_weight_kg, 70.1);
  assert.equal(putToday.body.delta_kg, -0.4);
  assert.equal(putToday.body.needs_reminder, false);

  // Admin inspects Alice's daily weights by user_id
  const adminView = await call(`/weights?user_id=alice`, "GET", null, "coach");
  assert.equal(adminView.status, 200);
  assert.equal(adminView.body.entries.length, 2);
  assert.equal(adminView.body.total_change_kg, -0.4);

  // Admin sends manual reminder notification
  const remindRes = await call(`/weights/remind?user_id=alice`, "POST", {}, "coach");
  assert.equal(remindRes.status, 201);
});
