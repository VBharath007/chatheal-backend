import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "../configuration/index.js";
mkdirSync(dirname(config.database), { recursive: true });
export const db = new DatabaseSync(config.database);
db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
db.exec(`
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,password TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('admin','client')),goal INTEGER NOT NULL DEFAULT 2000,active INTEGER NOT NULL DEFAULT 1);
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
]) {
  try {
    db.exec(col);
  } catch {}
}
