import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "chatheal-assess-link-"));
process.env.DATABASE_PATH = path.join(dir, "test.sqlite");

const { app } = await import("../src/app.js");
const { COLLECTIONS, store } = await import("../src/repositories/portal.repository.js");
const { hashPassword } = await import("../src/shared/password.js");

after(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
});

test("POST /public/assessments auto-links to logged-in client and keeps guests unlinked", async () => {
  await store.set(COLLECTIONS.USERS, "kumar-intake", {
    id: "kumar-intake",
    name: "Kumar Intake",
    email: "kumar-intake@example.com",
    password: hashPassword("StrongPass123!"),
    role: "client",
    goal: 2000,
    active: 1,
    enrolled: 1,
  });

  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}/api`;

  try {
    const loginRes = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "kumar-intake@example.com", password: "StrongPass123!" }),
    });
    assert.equal(loginRes.status, 200);
    const clientCookie = loginRes.headers.get("set-cookie").split(";")[0];

    const linkedSubmit = await fetch(`${base}/public/assessments`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: clientCookie,
      },
      body: JSON.stringify({
        name: "Kumar Intake",
        email: "kumar-intake@example.com",
        phone: "+919876543210",
        data: {
          age: "31",
          gender: "Male",
          heightCm: "172",
          weightKg: "74",
          dietType: "veg",
          healthConditions: ["weight"],
          wellnessGoals: ["fat_loss"],
        },
      }),
    });
    assert.equal(linkedSubmit.status, 201);
    const createdLinked = await linkedSubmit.json();
    assert.equal(createdLinked.linked_user_id, "kumar-intake");

    const portalAssessRes = await fetch(`${base}/assessment`, {
      headers: { Cookie: clientCookie },
    });
    assert.equal(portalAssessRes.status, 200);
    const portalAssess = await portalAssessRes.json();
    assert.equal(portalAssess.fullName, "Kumar Intake");
    assert.equal(portalAssess.dietType, "Vegetarian");

    const guestSubmit = await fetch(`${base}/public/assessments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Guest Visitor",
        email: "guest-visitor@example.com",
        phone: "+919111222333",
        data: {
          age: "28",
          gender: "Female",
          heightCm: "160",
          weightKg: "58",
          dietType: "veg",
          healthConditions: ["general"],
          wellnessGoals: ["gut_reset"],
        },
      }),
    });
    assert.equal(guestSubmit.status, 201);
    const createdGuest = await guestSubmit.json();
    assert.equal(createdGuest.linked_user_id, "");
  } finally {
    server.close();
  }
});
