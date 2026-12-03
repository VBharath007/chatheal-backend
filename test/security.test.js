import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "chatheal-sec-"));
process.env.DATABASE_PATH = join(temp, "sec.sqlite");

const { app } = await import("../src/app.js");
const { COLLECTIONS, store } = await import(
  "../src/repositories/portal.repository.js"
);
const { hashPassword } = await import("../src/shared/password.js");

let server, base, adminCookie, clientCookie;

async function req(path, method = "GET", body, { cookie, origin, headers } = {}) {
  const r = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined && typeof body !== "string"
        ? { "Content-Type": "application/json" }
        : {}),
      ...(cookie ? { cookie } : {}),
      ...(origin ? { Origin: origin } : {}),
      ...(headers || {}),
    },
    body:
      body === undefined
        ? undefined
        : typeof body === "string"
          ? body
          : JSON.stringify(body),
  });
  const text = await r.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return {
    status: r.status,
    headers: r.headers,
    body: parsed,
    cookie: r.headers.get("set-cookie")?.split(";")[0],
  };
}

before(async () => {
  await store.set(COLLECTIONS.USERS, "sec-admin", {
    id: "sec-admin",
    name: "Admin",
    email: "admin@sec.test",
    password: hashPassword("AdminStrongPass123!"),
    role: "admin",
    goal: 2000,
    active: 1,
    enrolled: 1,
  });
  await store.set(COLLECTIONS.USERS, "sec-client", {
    id: "sec-client",
    name: "Client",
    email: "client@sec.test",
    password: hashPassword("ClientStrongPass123!"),
    role: "client",
    goal: 2000,
    active: 1,
    enrolled: 1,
  });

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = "http://127.0.0.1:" + server.address().port + "/api";

  adminCookie = (
    await req("/auth/login", "POST", {
      email: "admin@sec.test",
      password: "AdminStrongPass123!",
    })
  ).cookie;

  clientCookie = (
    await req("/auth/login", "POST", {
      email: "client@sec.test",
      password: "ClientStrongPass123!",
    })
  ).cookie;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await store.clearTestMemory();
  rmSync(temp, { recursive: true, force: true });
});

test("enforces authentication (401) and admin authorization (403)", async () => {
  const unauthClients = await req("/clients");
  assert.equal(unauthClients.status, 401);

  const clientAccessingAdmin = await req("/clients", "GET", undefined, {
    cookie: clientCookie,
  });
  assert.equal(clientAccessingAdmin.status, 403);

  const clientUploading = await req("/uploads/media", "POST", "<svg></svg>", {
    cookie: clientCookie,
    headers: { "Content-Type": "image/svg+xml" },
  });
  assert.equal(clientUploading.status, 403);
});

test("blocks untrusted wildcard hosting origins on state-changing requests", async () => {
  const blocked = await req(
    "/public/recommend-plan",
    "POST",
    { wellnessGoals: ["Weight Loss"] },
    { origin: "https://evil-attacker.pages.dev" },
  );
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get("access-control-allow-origin"), null);

  const allowed = await req(
    "/public/recommend-plan",
    "POST",
    { wellnessGoals: ["Weight Loss"] },
    { origin: "https://chatheal-admin.pages.dev" },
  );
  assert.equal(allowed.status, 200);
  assert.equal(
    allowed.headers.get("access-control-allow-origin"),
    "https://chatheal-admin.pages.dev",
  );
});

test("public assessment status hides PII and pay endpoint enforces server-side pricing", async () => {
  const created = await req("/public/assessments", "POST", {
    name: "Priya Secret",
    email: "priya.sec@example.com",
    phone: "+919876543210",
    data: { age: 29, healthConditions: ["thyroid"], notes: "Private note" },
  });
  assert.equal(created.status, 201);

  const statusRes = await req(
    "/public/assessments/status?email=priya.sec@example.com",
  );
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.id, created.body.id);
  assert.equal(statusRes.body.name, undefined);
  assert.equal(statusRes.body.email, undefined);
  assert.equal(statusRes.body.phone, undefined);
  assert.equal(statusRes.body.linked_user_id, undefined);
  assert.equal(statusRes.body.data.notes, undefined);
  assert.equal(statusRes.body.data.healthConditions, undefined);

  const badPkg = await req(`/public/assessments/${created.body.id}/pay`, "POST", {
    selected_package: "Free Hack Plan",
    amount: 1,
  });
  assert.equal(badPkg.status, 400);

  const tamperedAmount = await req(
    `/public/assessments/${created.body.id}/pay`,
    "POST",
    {
      selected_package: "3-Month Metabolic Reset",
      amount: 1,
    },
  );
  assert.equal(tamperedAmount.status, 200);
  assert.equal(tamperedAmount.body.amount, 7999);

  const duplicatePay = await req(
    `/public/assessments/${created.body.id}/pay`,
    "POST",
    {
      selected_package: "3-Month Metabolic Reset",
      amount: 7999,
    },
  );
  assert.equal(duplicatePay.status, 409);
});

test("serves uploaded SVG with sandbox CSP and nosniff headers", async () => {
  const uploaded = await req(
    "/uploads/media",
    "POST",
    '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="10" cy="10" r="5"/></svg>',
    {
      cookie: adminCookie,
      headers: { "Content-Type": "image/svg+xml" },
    },
  );
  assert.equal(uploaded.status, 201);
  assert.ok(uploaded.body.url.startsWith("/api/uploads/"));

  const filename = uploaded.body.url.split("/").pop();
  const served = await req(`/uploads/${filename}`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("x-content-type-options"), "nosniff");
  assert.match(served.headers.get("content-security-policy") || "", /sandbox/);
});
