import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const { app } = await import("../src/app.js");
const { COLLECTIONS, store } = await import("../src/repositories/portal.repository.js");
const { hashPassword } = await import("../src/shared/password.js");

let server, base, adminCookie, c1Cookie, c2Cookie;

async function call(path, method = "GET", body, cookie) {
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
  await store.set(COLLECTIONS.USERS, "notif-admin", {
    id: "notif-admin",
    name: "Coach",
    email: "notif-admin@test.com",
    password: hashPassword("StrongPass123!"),
    role: "admin",
    goal: 2000,
    active: 1,
    enrolled: 1,
  });
  await store.set(COLLECTIONS.USERS, "notif-c1", {
    id: "notif-c1",
    name: "Client One",
    email: "c1@test.com",
    password: hashPassword("StrongPass123!"),
    role: "client",
    goal: 2000,
    active: 1,
    enrolled: 1,
  });
  await store.set(COLLECTIONS.USERS, "notif-c2", {
    id: "notif-c2",
    name: "Client Two",
    email: "c2@test.com",
    password: hashPassword("StrongPass123!"),
    role: "client",
    goal: 2000,
    active: 1,
    enrolled: 1,
  });

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = "http://127.0.0.1:" + server.address().port + "/api";

  adminCookie = (await call("/auth/login", "POST", { email: "notif-admin@test.com", password: "StrongPass123!" })).cookie;
  c1Cookie = (await call("/auth/login", "POST", { email: "c1@test.com", password: "StrongPass123!" })).cookie;
  c2Cookie = (await call("/auth/login", "POST", { email: "c2@test.com", password: "StrongPass123!" })).cookie;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await store.clearTestMemory();
});

test("notifications isolate per-client messages while delivering broadcast messages to all clients", async () => {
  const clientSendForbidden = await call(
    "/notifications",
    "POST",
    { scope: "all", title: "Hack", message: "Nope" },
    c1Cookie,
  );
  assert.equal(clientSendForbidden.status, 403);

  const bcast = await call(
    "/notifications",
    "POST",
    { scope: "all", title: "General Notice", message: "Clinic closed Sunday" },
    adminCookie,
  );
  assert.equal(bcast.status, 201);

  const p1 = await call(
    "/notifications",
    "POST",
    { scope: "client", target_user_id: "notif-c1", title: "For C1 Only", message: "Private C1 tip" },
    adminCookie,
  );
  assert.equal(p1.status, 201);

  const p2 = await call(
    "/notifications",
    "POST",
    { scope: "client", target_user_id: "notif-c2", title: "For C2 Only", message: "Private C2 tip" },
    adminCookie,
  );
  assert.equal(p2.status, 201);

  const c1List = (await call("/notifications", "GET", undefined, c1Cookie)).body;
  const c2List = (await call("/notifications", "GET", undefined, c2Cookie)).body;

  assert.equal(c1List.length, 2);
  assert.ok(c1List.some((n) => n.title === "General Notice"));
  assert.ok(c1List.some((n) => n.title === "For C1 Only"));
  assert.equal(c1List.some((n) => n.title === "For C2 Only"), false);

  assert.equal(c2List.length, 2);
  assert.ok(c2List.some((n) => n.title === "General Notice"));
  assert.ok(c2List.some((n) => n.title === "For C2 Only"));
  assert.equal(c2List.some((n) => n.title === "For C1 Only"), false);

  // Marking broadcast read for C1 keeps it unread for C2
  await call("/notifications/read-all", "POST", {}, c1Cookie);
  const c1After = (await call("/notifications", "GET", undefined, c1Cookie)).body;
  const c2After = (await call("/notifications", "GET", undefined, c2Cookie)).body;
  assert.equal(c1After.every((n) => !n.unread), true);
  assert.equal(c2After.every((n) => n.unread), true);
});
