import { test, after } from "node:test";
import assert from "node:assert/strict";
import { schemas } from "../src/shared/schemas.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "chatheal-pw-"));
process.env.DATABASE_PATH = path.join(dir, "test.sqlite");

const { app } = await import("../src/app.js");
const { COLLECTIONS, store } = await import("../src/repositories/portal.repository.js");
const { hashPassword } = await import("../src/shared/password.js");

after(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
});

test("strongPassword rejects breached and weak passwords while accepting high-entropy ones", () => {
  for (const weak of ["admin123", "ChatHeal@2026", "short1!", "onlylowercase123", "NoDigitsHere!"]) {
    assert.equal(
      schemas.changePassword.safeParse({ currentPassword: "old", newPassword: weak }).success,
      false,
      weak,
    );
  }
  assert.equal(
    schemas.changePassword.safeParse({
      currentPassword: "old",
      newPassword: "K9#vM2$pQ7!xR4@n",
    }).success,
    true,
  );
});

test("POST /auth/change-password updates password hash and rejects wrong current password", async () => {
  await store.set(COLLECTIONS.USERS, "pw-user", {
    id: "pw-user",
    name: "Kumar",
    email: "kumar-pw@example.com",
    password: hashPassword("OldWeakPass1!"),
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
      body: JSON.stringify({ email: "kumar-pw@example.com", password: "OldWeakPass1!" }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie").split(";")[0];

    const badCurrent = await fetch(`${base}/auth/change-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ currentPassword: "WrongPassword1!", newPassword: "K9#vM2$pQ7!xR4@n" }),
    });
    assert.equal(badCurrent.status, 401);

    const okChange = await fetch(`${base}/auth/change-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ currentPassword: "OldWeakPass1!", newPassword: "K9#vM2$pQ7!xR4@n" }),
    });
    assert.equal(okChange.status, 200);

    const newLogin = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "kumar-pw@example.com", password: "K9#vM2$pQ7!xR4@n" }),
    });
    assert.equal(newLogin.status, 200);
  } finally {
    server.close();
  }
});
