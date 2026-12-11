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
  assert.equal(c2After.some((n) => n.unread), true);
});

test("live session notifies only targeted category members or 1-on-1 client on schedule and start", async () => {
  await store.set(COLLECTIONS.DIET_CATEGORIES, "cat-pcos", {
    id: "cat-pcos",
    name: "PCOS Care",
  });
  await store.set(COLLECTIONS.DIET_MEMBERS, "notif-c1", {
    id: "notif-c1",
    user_id: "notif-c1",
    category_id: "cat-pcos",
  });

  const startsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  // 1. Category-targeted live session -> only notif-c1 should receive it
  const catCreate = await call(
    "/live-sessions",
    "POST",
    {
      title: "PCOS Group Q&A",
      starts_at: startsAt,
      minutes: 30,
      category_id: "cat-pcos",
      category_name: "PCOS Care",
    },
    adminCookie,
  );
  assert.equal(catCreate.status, 201);

  // Admin launches/starts the live session (and rejoins once)
  const join1 = await call(`/live-sessions/${catCreate.body.id}/join`, "GET", undefined, adminCookie);
  assert.equal(join1.status, 200);
  const join2 = await call(`/live-sessions/${catCreate.body.id}/join`, "GET", undefined, adminCookie);
  assert.equal(join2.status, 200);

  let c1List = (await call("/notifications", "GET", undefined, c1Cookie)).body;
  let c2List = (await call("/notifications", "GET", undefined, c2Cookie)).body;

  assert.equal(c1List.filter((n) => n.title === "Live Session Scheduled: PCOS Group Q&A").length, 1);
  assert.equal(c1List.filter((n) => n.title === "Live Session Started: PCOS Group Q&A").length, 1);
  assert.equal(c2List.some((n) => n.title.includes("PCOS Group Q&A")), false);

  // 2. One-to-one live session -> only notif-c2 should receive it
  const oneToOneCreate = await call(
    "/live-sessions",
    "POST",
    {
      title: "1-on-1 Check-in",
      starts_at: startsAt,
      minutes: 20,
      client_id: "notif-c2",
    },
    adminCookie,
  );
  assert.equal(oneToOneCreate.status, 201);

  const joinOne = await call(`/live-sessions/${oneToOneCreate.body.id}/join`, "GET", undefined, adminCookie);
  assert.equal(joinOne.status, 200);

  c1List = (await call("/notifications", "GET", undefined, c1Cookie)).body;
  c2List = (await call("/notifications", "GET", undefined, c2Cookie)).body;

  assert.equal(c1List.some((n) => n.title.includes("1-on-1 Check-in")), false);
  assert.equal(c2List.filter((n) => n.title === "Live Session Scheduled: 1-on-1 Check-in").length, 1);
  assert.equal(c2List.filter((n) => n.title === "Live Session Started: 1-on-1 Check-in").length, 1);

  // 3. Room code lookup & join by room code
  const sessionsAdmin = (await call("/live-sessions", "GET", undefined, adminCookie)).body;
  const targetSession = sessionsAdmin.find((s) => s.id === oneToOneCreate.body.id);
  assert.ok(targetSession?.room);

  const roomLookupC2 = await call(`/live-sessions/room/${targetSession.room}`, "GET", undefined, c2Cookie);
  assert.equal(roomLookupC2.status, 200);
  assert.equal(roomLookupC2.body.id, targetSession.id);

  const roomLookupC1Forbidden = await call(`/live-sessions/room/${targetSession.room}`, "GET", undefined, c1Cookie);
  assert.equal(roomLookupC1Forbidden.status, 404);
});
