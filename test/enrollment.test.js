import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "chatheal-enroll-"));
process.env.DATABASE_PATH = join(temp, "enroll.sqlite");

const { app } = await import("../src/app.js");
const { COLLECTIONS, store } = await import("../src/repositories/portal.repository.js");
const { hashPassword } = await import("../src/shared/password.js");

let server, base, coachCookie;

async function req(path, method = "GET", body, cookie) {
  const r = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    status: r.status,
    body: await r.json(),
    cookie: r.headers.get("set-cookie")?.split(";")[0],
  };
}

before(async () => {
  await store.set(COLLECTIONS.USERS, "coach", {
    id: "coach",
    name: "Coach",
    email: "coach@test.com",
    password: hashPassword("TestPassword123!"),
    role: "admin",
    goal: 2000,
    active: 1,
    enrolled: 1,
  });
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = "http://127.0.0.1:" + server.address().port + "/api";
  coachCookie = (
    await req("/auth/login", "POST", {
      email: "coach@test.com",
      password: "TestPassword123!",
    })
  ).cookie;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await store.clearTestMemory();
  rmSync(temp, { recursive: true, force: true });
});

test("self-registered client enters /clients and /diet/members only after payment completes", async () => {
  const reg = await req("/auth/register", "POST", {
    name: "Priya",
    email: "priya@gmail.com",
    password: "Password123!",
  });
  assert.equal(reg.status, 201);

  assert.equal(
    (await req("/clients", "GET", undefined, coachCookie)).body.some(
      (c) => c.email === "priya@gmail.com",
    ),
    false,
  );
  assert.equal(
    (await req("/diet/members", "GET", undefined, coachCookie)).body.some(
      (c) => c.email === "priya@gmail.com",
    ),
    false,
  );

  const pub = await req("/public/assessments", "POST", {
    name: "Priya",
    email: "priya@gmail.com",
    phone: "9876543210",
    data: { age: 22, healthConditions: ["thyroid"] },
  });
  assert.equal(pub.status, 201);

  assert.equal(
    (await req("/clients", "GET", undefined, coachCookie)).body.some(
      (c) => c.email === "priya@gmail.com",
    ),
    false,
  );

  const paid = await req(`/public/assessments/${pub.body.id}/pay`, "POST", {
    selected_package: "3-Month Metabolic Reset",
    amount: 7999,
  });
  assert.equal(paid.status, 200);
  assert.equal(paid.body.status, "paid");

  const clientsAfter = (await req("/clients", "GET", undefined, coachCookie)).body;
  const priyaClient = clientsAfter.find((c) => c.email === "priya@gmail.com");
  assert.ok(priyaClient);
  assert.equal(priyaClient.paid_package, "3-Month Metabolic Reset");
  assert.equal(priyaClient.category_name, "Thyroid Imbalance");

  const membersAfter = (await req("/diet/members", "GET", undefined, coachCookie)).body;
  assert.equal(
    membersAfter.some((c) => c.email === "priya@gmail.com"),
    true,
  );
});
