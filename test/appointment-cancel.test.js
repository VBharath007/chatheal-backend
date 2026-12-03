import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "chatheal-cancel-"));
process.env.DATABASE_PATH = path.join(dir, "test.sqlite");

const { app } = await import("../src/app.js");
const { COLLECTIONS, store } = await import("../src/repositories/portal.repository.js");
const { hashPassword } = await import("../src/shared/password.js");

after(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
});

test("client cancellation stores reason for admin and removes booking from client view", async () => {
  await store.set(COLLECTIONS.USERS, "coach-cancel", {
    id: "coach-cancel",
    name: "Coach Sujitha",
    email: "coach-c@example.com",
    password: hashPassword("StrongPass123!"),
    role: "admin",
    goal: 2000,
    active: 1,
    enrolled: 1,
  });
  await store.set(COLLECTIONS.USERS, "kumar-cancel", {
    id: "kumar-cancel",
    name: "Kumar",
    email: "kumar-c@example.com",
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
    const coachRes = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "coach-c@example.com", password: "StrongPass123!" }),
    });
    const coachCookie = coachRes.headers.get("set-cookie").split(";")[0];

    const clientRes = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "kumar-c@example.com", password: "StrongPass123!" }),
    });
    const clientCookie = clientRes.headers.get("set-cookie").split(";")[0];

    const slotRes = await fetch(`${base}/slots`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: coachCookie },
      body: JSON.stringify({
        starts_at: new Date(Date.now() + 86400000).toISOString(),
        minutes: 30,
      }),
    });
    const { id: slotId } = await slotRes.json();

    const bookRes = await fetch(`${base}/appointments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: clientCookie },
      body: JSON.stringify({ slot_id: slotId, note: "Diet follow-up" }),
    });
    assert.equal(bookRes.status, 201);
    const { id: apptId } = await bookRes.json();

    const cancelRes = await fetch(`${base}/appointments/${apptId}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", cookie: clientCookie },
      body: JSON.stringify({ reason: "Work travel conflict" }),
    });
    assert.equal(cancelRes.status, 200);

    // Client sees NO cancelled booking
    const clientListRes = await fetch(`${base}/appointments`, {
      headers: { cookie: clientCookie },
    });
    const clientList = await clientListRes.json();
    assert.equal(clientList.length, 0);

    // Admin sees cancelled booking WITH exact client reason
    const adminListRes = await fetch(`${base}/appointments`, {
      headers: { cookie: coachCookie },
    });
    const adminList = await adminListRes.json();
    assert.equal(adminList.length, 1);
    assert.equal(adminList[0].status, "cancelled");
    assert.equal(adminList[0].cancel_reason, "Work travel conflict");
    assert.equal(adminList[0].cancelled_by, "client");
    assert.equal(adminList[0].name, "Kumar");

    // Admin can dismiss cancelled log
    const dismissRes = await fetch(`${base}/appointments/${apptId}?dismiss=1`, {
      method: "DELETE",
      headers: { cookie: coachCookie },
    });
    assert.equal(dismissRes.status, 200);
    const afterDismiss = await (
      await fetch(`${base}/appointments`, { headers: { cookie: coachCookie } })
    ).json();
    assert.equal(afterDismiss.length, 0);
  } finally {
    server.close();
  }
});
