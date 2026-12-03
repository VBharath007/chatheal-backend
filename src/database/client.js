import { DatabaseSync } from "node:sqlite";
import { config } from "../configuration/index.js";
import { ensureDatabaseStorage } from "./bootstrap.js";
import { hashPassword } from "../shared/password.js";
ensureDatabaseStorage();
export const db = new DatabaseSync(config.database);
db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
db.exec(`
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,password TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('admin','client')),goal INTEGER NOT NULL DEFAULT 2000,active INTEGER NOT NULL DEFAULT 1,enrolled INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS content(id TEXT PRIMARY KEY,title TEXT NOT NULL,category TEXT NOT NULL,description TEXT NOT NULL,ingredients TEXT NOT NULL DEFAULT '',instructions TEXT NOT NULL DEFAULT '',duration INTEGER NOT NULL DEFAULT 10,calories INTEGER NOT NULL DEFAULT 0,image TEXT NOT NULL,video_url TEXT NOT NULL DEFAULT '',published INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS foods(id TEXT PRIMARY KEY,name TEXT NOT NULL,calories REAL NOT NULL,protein REAL NOT NULL,carbs REAL NOT NULL,fat REAL NOT NULL,source TEXT NOT NULL DEFAULT 'Illustrative seed');
CREATE TABLE IF NOT EXISTS food_logs(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),food_id TEXT NOT NULL REFERENCES foods(id),date TEXT NOT NULL,meal TEXT NOT NULL,grams REAL NOT NULL CHECK(grams>0));
CREATE TABLE IF NOT EXISTS slots(id TEXT PRIMARY KEY,starts_at TEXT NOT NULL UNIQUE,minutes INTEGER NOT NULL DEFAULT 30);
CREATE TABLE IF NOT EXISTS appointments(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),slot_id TEXT NOT NULL REFERENCES slots(id),status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status IN ('confirmed','completed','cancelled')),note TEXT NOT NULL DEFAULT '');
CREATE UNIQUE INDEX IF NOT EXISTS slot_one_booking ON appointments(slot_id) WHERE status='confirmed';
CREATE TABLE IF NOT EXISTS live_sessions(id TEXT PRIMARY KEY,title TEXT NOT NULL,starts_at TEXT NOT NULL,minutes INTEGER NOT NULL,client_id TEXT NOT NULL REFERENCES users(id),room TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS live_session_recipients(session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,PRIMARY KEY(session_id,user_id));
CREATE TABLE IF NOT EXISTS health_assessments(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,data TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS public_assessments(id TEXT PRIMARY KEY,name TEXT NOT NULL,email TEXT NOT NULL,phone TEXT NOT NULL,data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted','reviewed','paid')),owner_message TEXT NOT NULL DEFAULT '',recommended_package TEXT NOT NULL DEFAULT '',selected_package TEXT NOT NULL DEFAULT '',amount INTEGER NOT NULL DEFAULT 0,payment_ref TEXT NOT NULL DEFAULT '',paid_at TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS public_assessments_email ON public_assessments(email);
CREATE INDEX IF NOT EXISTS logs_user_date ON food_logs(user_id,date);
`);
for (const col of [
  "ALTER TABLE live_sessions ADD COLUMN category_id TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE live_sessions ADD COLUMN category_name TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE live_sessions ADD COLUMN meeting_url TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE public_assessments ADD COLUMN linked_user_id TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE content ADD COLUMN ritual_label TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE appointments ADD COLUMN cancel_reason TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE appointments ADD COLUMN cancelled_at TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE appointments ADD COLUMN cancelled_by TEXT NOT NULL DEFAULT ''",
]) {
  try {
    db.exec(col);
  } catch {}
}

// One-time idempotent migration: provision Coach Sujitha's admin login and remove legacy demo coach logins
const isTestEnv =
  Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === "test";
if (!isTestEnv) {
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS app_migrations(key TEXT PRIMARY KEY, applied_at TEXT NOT NULL);",
    );
    const alreadyMigrated = db
      .prepare("SELECT 1 AS ok FROM app_migrations WHERE key=?")
      .get("coach_sujitha_v1");
    if (!alreadyMigrated) {
      db.exec("BEGIN");
      try {
        const targetEmail = "sujitha@gmail.com";
        const targetHash = hashPassword("sujitha@chat heal");
        const existingTarget = db
          .prepare("SELECT id FROM users WHERE LOWER(email)=?")
          .get(targetEmail);
        const existingCoach = db
          .prepare("SELECT id FROM users WHERE id='coach'")
          .get();

        let primaryAdminId = existingTarget?.id || existingCoach?.id || "coach";
        if (existingTarget) {
          db.prepare(
            "UPDATE users SET name=?, email=?, password=?, role='admin', active=1 WHERE id=?",
          ).run("Sujitha C.", targetEmail, targetHash, existingTarget.id);
        } else if (existingCoach) {
          db.prepare(
            "UPDATE users SET name=?, email=?, password=?, role='admin', active=1 WHERE id='coach'",
          ).run("Sujitha C.", targetEmail, targetHash);
        } else {
          db.prepare(
            "INSERT INTO users(id,name,email,password,role,goal,active,enrolled) VALUES (?,?,?,?,?,?,?,?)",
          ).run("coach", "Sujitha C.", targetEmail, targetHash, "admin", 2000, 1, 1);
        }

        const oldAdmins = db
          .prepare(
            "SELECT id FROM users WHERE id!=? AND (LOWER(email) IN ('coach@chatheal.local','coach@example.com') OR id='coach-default') AND role='admin'",
          )
          .all(primaryAdminId);

        for (const old of oldAdmins) {
          try {
            db.prepare("UPDATE diet_plans SET created_by=? WHERE created_by=?").run(
              primaryAdminId,
              old.id,
            );
          } catch {}
          db.prepare("DELETE FROM sessions WHERE user_id=?").run(old.id);
          db.prepare("DELETE FROM users WHERE id=?").run(old.id);
        }

        db.prepare(
          "INSERT INTO app_migrations(key, applied_at) VALUES (?,?)",
        ).run("coach_sujitha_v1", new Date().toISOString());
        db.exec("COMMIT");
      } catch (migrationErr) {
        try {
          db.exec("ROLLBACK");
        } catch {}
        throw migrationErr;
      }
    }
  } catch (err) {
    console.error("[DB] Coach credential migration error:", err);
  }
}

const hasEnrolledCol = db
  .prepare("SELECT 1 AS ok FROM pragma_table_info('users') WHERE name='enrolled'")
  .get();
if (!hasEnrolledCol) {
  db.exec("ALTER TABLE users ADD COLUMN enrolled INTEGER NOT NULL DEFAULT 1");
  db.exec(`
    UPDATE users SET enrolled=0
    WHERE role='client'
      AND id NOT IN ('client', 'client2')
      AND EXISTS (
        SELECT 1 FROM public_assessments pa
        WHERE LOWER(pa.email)=LOWER(users.email) OR pa.linked_user_id=users.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public_assessments pa2
        WHERE (LOWER(pa2.email)=LOWER(users.email) OR pa2.linked_user_id=users.id)
          AND pa2.status='paid'
      )
  `);
}
