import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "chatheal-gc-"));
process.env.DATABASE_PATH = join(temp, "gc.sqlite");

const { db } = await import("../src/database/client.js");
const { repo } = await import("../src/repositories/portal.repository.js");
const { runGarbageCollection } = await import("../src/services/gc.service.js");
const { hashPassword } = await import("../src/shared/password.js");

before(() => {
  repo.run(
    "INSERT INTO users(id,name,email,password,role) VALUES (?,?,?,?,?)",
    "c1",
    "Client",
    "gc@test.com",
    hashPassword("TestPassword123!"),
    "client",
  );
});

after(() => {
  db.close();
  rmSync(temp, { recursive: true, force: true });
});

test("auto garbage collector removes live sessions, slots, and appointments >= 1 hour past end", () => {
  const now = Date.now();
  // Session ended 90 mins ago (starts_at 2h ago, 30 min duration) -> SHOULD be deleted
  const oldStart = new Date(now - 120 * 60000).toISOString();
  // Session ended 20 mins ago (starts_at 50m ago, 30 min duration) -> MUST remain until 1h past end
  const recentStart = new Date(now - 50 * 60000).toISOString();
  // Future session -> MUST remain
  const futureStart = new Date(now + 60 * 60000).toISOString();

  repo.run(
    "INSERT INTO live_sessions(id,title,starts_at,minutes,client_id,room) VALUES (?,?,?,?,?,?)",
    "live-old",
    "Old Session",
    oldStart,
    30,
    "c1",
    "room-old",
  );
  repo.run(
    "INSERT INTO live_sessions(id,title,starts_at,minutes,client_id,room) VALUES (?,?,?,?,?,?)",
    "live-recent",
    "Recent Session",
    recentStart,
    30,
    "c1",
    "room-recent",
  );
  repo.run(
    "INSERT INTO live_sessions(id,title,starts_at,minutes,client_id,room) VALUES (?,?,?,?,?,?)",
    "live-future",
    "Future Session",
    futureStart,
    30,
    "c1",
    "room-future",
  );

  repo.run("INSERT INTO slots VALUES (?,?,?)", "slot-old", oldStart, 30);
  repo.run(
    "INSERT INTO appointments(id,user_id,slot_id,status,note) VALUES (?,?,?,?,?)",
    "appt-old",
    "c1",
    "slot-old",
    "confirmed",
    "",
  );
  repo.run("INSERT INTO slots VALUES (?,?,?)", "slot-future", futureStart, 30);

  const stats = runGarbageCollection(true, now);
  assert.equal(stats.deletedLiveSessions, 1);
  assert.equal(stats.deletedSlots, 1);
  assert.equal(stats.deletedAppointments, 1);

  assert.equal(repo.one("SELECT id FROM live_sessions WHERE id=?", "live-old"), undefined);
  assert.ok(repo.one("SELECT id FROM live_sessions WHERE id=?", "live-recent"));
  assert.ok(repo.one("SELECT id FROM live_sessions WHERE id=?", "live-future"));
  assert.equal(repo.one("SELECT id FROM slots WHERE id=?", "slot-old"), undefined);
  assert.ok(repo.one("SELECT id FROM slots WHERE id=?", "slot-future"));
});
