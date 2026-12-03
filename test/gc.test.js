import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const { COLLECTIONS, store } = await import("../src/repositories/portal.repository.js");
const { runGarbageCollection } = await import("../src/services/gc.service.js");
const { hashPassword } = await import("../src/shared/password.js");

before(async () => {
  await store.set(COLLECTIONS.USERS, "c1", {
    id: "c1",
    name: "Client",
    email: "gc@test.com",
    password: hashPassword("TestPassword123!"),
    role: "client",
    goal: 2000,
    active: 1,
    enrolled: 1,
  });
});

after(async () => {
  await store.clearTestMemory();
});

test("auto garbage collector removes live sessions, slots, and appointments >= 1 hour past end", async () => {
  const now = Date.now();
  const oldStart = new Date(now - 120 * 60000).toISOString();
  const recentStart = new Date(now - 50 * 60000).toISOString();
  const futureStart = new Date(now + 60 * 60000).toISOString();

  await store.set(COLLECTIONS.LIVE_SESSIONS, "live-old", {
    id: "live-old",
    title: "Old Session",
    starts_at: oldStart,
    minutes: 30,
    client_id: "c1",
    room: "room-old",
  });
  await store.set(COLLECTIONS.LIVE_SESSIONS, "live-recent", {
    id: "live-recent",
    title: "Recent Session",
    starts_at: recentStart,
    minutes: 30,
    client_id: "c1",
    room: "room-recent",
  });
  await store.set(COLLECTIONS.LIVE_SESSIONS, "live-future", {
    id: "live-future",
    title: "Future Session",
    starts_at: futureStart,
    minutes: 30,
    client_id: "c1",
    room: "room-future",
  });

  await store.set(COLLECTIONS.SLOTS, "slot-old", {
    id: "slot-old",
    starts_at: oldStart,
    minutes: 30,
  });
  await store.set(COLLECTIONS.APPOINTMENTS, "appt-old", {
    id: "appt-old",
    user_id: "c1",
    slot_id: "slot-old",
    status: "confirmed",
    note: "",
  });
  await store.set(COLLECTIONS.SLOTS, "slot-future", {
    id: "slot-future",
    starts_at: futureStart,
    minutes: 30,
  });

  const stats = await runGarbageCollection(true, now);
  assert.equal(stats.deletedLiveSessions, 1);
  assert.equal(stats.deletedSlots, 1);
  assert.equal(stats.deletedAppointments, 1);

  assert.equal(await store.get(COLLECTIONS.LIVE_SESSIONS, "live-old"), null);
  assert.ok(await store.get(COLLECTIONS.LIVE_SESSIONS, "live-recent"));
  assert.ok(await store.get(COLLECTIONS.LIVE_SESSIONS, "live-future"));
  assert.equal(await store.get(COLLECTIONS.SLOTS, "slot-old"), null);
  assert.ok(await store.get(COLLECTIONS.SLOTS, "slot-future"));
});
