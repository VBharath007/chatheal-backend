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

    // Admin cancelling a booking blocks that slot permanently from client availability
    const adminBookRes = await fetch(`${base}/appointments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: clientCookie },
      body: JSON.stringify({ slot_id: slotId, note: "Emergency check" }),
    });
    assert.equal(adminBookRes.status, 201);
    const { id: adminCancelApptId } = await adminBookRes.json();

    const adminCancelRes = await fetch(`${base}/appointments/${adminCancelApptId}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", cookie: coachCookie },
      body: JSON.stringify({ reason: "Coach emergency" }),
    });
    assert.equal(adminCancelRes.status, 200);

    const slotsAfterAdminCancel = await (
      await fetch(`${base}/slots`, { headers: { cookie: clientCookie } })
    ).json();
    assert.equal(slotsAfterAdminCancel.some((s) => s.id === slotId), false);

    const rebookBlocked = await fetch(`${base}/appointments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: clientCookie },
      body: JSON.stringify({ slot_id: slotId, note: "Retry" }),
    });
    assert.equal(rebookBlocked.status, 409);

    // Coach leave hides all slots on that date and shows leave notice to clients
    const future2 = new Date(Date.now() + 48 * 3600000).toISOString();
    const leaveDateIST = new Date(future2).toLocaleDateString("en-CA", {
      timeZone: "Asia/Kolkata",
    });
    const slot2Res = await fetch(`${base}/slots`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: coachCookie },
      body: JSON.stringify({ starts_at: future2, minutes: 30 }),
    });
    assert.equal(slot2Res.status, 201);
    const { id: slot2Id } = await slot2Res.json();

    const leaveSetRes = await fetch(`${base}/coach-leaves`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: coachCookie },
      body: JSON.stringify({ date: leaveDateIST, message: "Coach on leave today" }),
    });
    assert.equal(leaveSetRes.status, 201);

    const slotsDuringLeave = await (
      await fetch(`${base}/slots`, { headers: { cookie: clientCookie } })
    ).json();
    assert.equal(slotsDuringLeave.some((s) => s.id === slot2Id), false);

    const clientLeaves = await (
      await fetch(`${base}/coach-leaves`, { headers: { cookie: clientCookie } })
    ).json();
    assert.ok(clientLeaves.some((l) => l.date === leaveDateIST && l.message === "Coach on leave today"));
  } finally {
    server.close();
  }
});
