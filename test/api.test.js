import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const temp = mkdtempSync(join(tmpdir(), "chatheal-test-"));
process.env.DATABASE_PATH = join(temp, "test.sqlite");
const { app } = await import("../src/app.js");
const { service } = await import("../src/services/portal.service.js");
const { COLLECTIONS, store } = await import("../src/repositories/portal.repository.js");
const { hashPassword } = await import("../src/shared/password.js");
let server, base, clientCookie, coachCookie, otherCookie, slotId, bookingId;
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
  await service.createClient({
    name: "First Client",
    email: "client@test.com",
    password: "TestPassword123!",
    goal: 2000,
  });
  await service.createClient({
    name: "Second Client",
    email: "other@test.com",
    password: "TestPassword123!",
    goal: 1800,
  });
  await store.set(COLLECTIONS.FOODS, "food", {
    id: "food",
    name: "Test rice",
    calories: 130,
    protein: 2.7,
    carbs: 28,
    fat: 0.3,
    source: "test",
  });
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = "http://127.0.0.1:" + server.address().port + "/api";
});
after(async () => {
  await new Promise((r) => server.close(r));
  await store.clearTestMemory();
  rmSync(temp, { recursive: true });
});
test("authenticated wellness workflow with isolation and booking collision protection", async () => {
  assert.equal((await req("/content")).status, 401);
  assert.equal(
    (
      await req("/auth/login", "POST", {
        email: "client@test.com",
        password: "wrong",
      })
    ).status,
    401,
  );
  const login = await req("/auth/login", "POST", {
    email: "client@test.com",
    password: "TestPassword123!",
  });
  assert.equal(login.status, 200);
  clientCookie = login.cookie;
  coachCookie = (
    await req("/auth/login", "POST", {
      email: "coach@test.com",
      password: "TestPassword123!",
    })
  ).cookie;
  otherCookie = (
    await req("/auth/login", "POST", {
      email: "other@test.com",
      password: "TestPassword123!",
    })
  ).cookie;
  assert.equal(
    (await req("/clients", "GET", undefined, clientCookie)).status,
    403,
  );
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(
    (
      await req(
        "/logs",
        "POST",
        { food_id: "food", date: today, grams: -1, meal: "Lunch" },
        clientCookie,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await req(
        "/logs",
        "POST",
        { food_id: "food", date: today, grams: 200, meal: "Lunch" },
        clientCookie,
      )
    ).status,
    201,
  );
  const logs = await req("/logs?date=" + today, "GET", undefined, clientCookie);
  assert.equal(logs.body[0].calories, 260);
  const uid = login.body.id;
  assert.equal(
    (
      await req(
        "/logs?date=" + today + "&user_id=" + uid,
        "GET",
        undefined,
        otherCookie,
      )
    ).body.length,
    0,
  );
  assert.equal(
    (
      await req(
        "/logs?date=" + today + "&user_id=" + uid,
        "GET",
        undefined,
        coachCookie,
      )
    ).body.length,
    1,
  );
  const starts_at = new Date(Date.now() + 86400000).toISOString();
  const slot = await req(
    "/slots",
    "POST",
    { starts_at, minutes: 30 },
    coachCookie,
  );
  assert.equal(slot.status, 201);
  slotId = slot.body.id;
  assert.equal(
    (
      await req(
        "/slots",
        "POST",
        {
          starts_at: new Date(Date.parse(starts_at) + 600000).toISOString(),
          minutes: 30,
        },
        coachCookie,
      )
    ).status,
    409,
  );
  const booked = await req(
    "/appointments",
    "POST",
    { slot_id: slotId, note: "Test" },
    clientCookie,
  );
  assert.equal(booked.status, 201);
  bookingId = booked.body.id;
  assert.equal(
    (await req("/appointments", "POST", { slot_id: slotId }, otherCookie))
      .status,
    409,
  );
  assert.equal(
    (await req("/appointments/" + bookingId, "DELETE", undefined, otherCookie))
      .status,
    404,
  );
  assert.equal(
    (await req("/appointments/" + bookingId, "DELETE", undefined, clientCookie))
      .status,
    200,
  );
  assert.equal(
    (await req("/appointments", "POST", { slot_id: slotId }, otherCookie))
      .status,
    201,
  );
  assert.equal((await req("/content", "POST", {}, clientCookie)).status, 403);
  const draft = service.saveContent({
    title: "Private draft",
    category: "Recipe",
    description: "Draft example",
    ingredients: "",
    instructions: "",
    duration: 10,
    calories: 0,
    image: "https://example.com/a.jpg",
    video_url: "",
    published: 0,
  });
  assert.equal(
    (await req("/content", "GET", undefined, clientCookie)).body.some(
      (x) => x.id === draft.id,
    ),
    false,
  );

  // Dynamic client avatar and gender updates by admin & client self-profile
  const adminClientsRes = await req("/clients", "GET", undefined, coachCookie);
  assert.equal(adminClientsRes.status, 200);
  const firstClient = adminClientsRes.body.find((c) => c.email === "client@test.com");
  assert.ok(firstClient, "Expected client@test.com in admin clients list");

  const sampleAvatarDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const adminPatchRes = await req(
    "/clients/" + firstClient.id,
    "PATCH",
    { gender: "Male", avatar: sampleAvatarDataUrl },
    coachCookie,
  );
  assert.equal(adminPatchRes.status, 200);

  const clientsAfterAdminPatch = await req("/clients", "GET", undefined, coachCookie);
  const updatedClient = clientsAfterAdminPatch.body.find((c) => c.id === firstClient.id);
  assert.equal(updatedClient.gender, "Male");
  assert.equal(updatedClient.avatar, sampleAvatarDataUrl);

  const profilePatchRes = await req(
    "/profile",
    "PATCH",
    { name: "Bharath V", gender: "Male", avatar: "/images/avatar-bharath.jpg" },
    clientCookie,
  );
  assert.equal(profilePatchRes.status, 200);
  assert.equal(profilePatchRes.body.gender, "Male");
  assert.equal(profilePatchRes.body.avatar, "/images/avatar-bharath.jpg");

  const meAfterProfile = await req("/auth/me", "GET", undefined, clientCookie);
  assert.equal(meAfterProfile.status, 200);
  assert.equal(meAfterProfile.body.avatar, "/images/avatar-bharath.jpg");

  await req("/auth/logout", "POST", undefined, clientCookie);
  assert.equal(
    (await req("/auth/me", "GET", undefined, clientCookie)).status,
    401,
  );
});
