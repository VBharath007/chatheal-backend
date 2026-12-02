import { repo } from "../repositories/portal.repository.js";

const ONE_HOUR_MS = 60 * 60 * 1000;

function isPastByOneHour(startsAtIso, minutes = 0, nowMs = Date.now()) {
  const startMs = Date.parse(String(startsAtIso || ""));
  if (!Number.isFinite(startMs)) return false;
  const durationMs = Math.max(0, Number(minutes) || 0) * 60000;
  return nowMs - (startMs + durationMs) >= ONE_HOUR_MS;
}

let lastRunMs = 0;

/**
 * Automatically deletes expired live sessions, slots, appointments,
 * and auth sessions whose scheduled time + duration passed >= 1 hour ago.
 */
export function runGarbageCollection(force = false, nowMs = Date.now()) {
  if (!force && nowMs - lastRunMs < 15000) {
    return null;
  }
  lastRunMs = nowMs;

  let deletedLiveSessions = 0;
  let deletedSlots = 0;
  let deletedAppointments = 0;
  let deletedSessions = 0;

  try {
    repo.transaction(() => {
      const liveRows = repo.all(
        "SELECT id, starts_at, minutes FROM live_sessions",
      );
      for (const s of liveRows) {
        if (isPastByOneHour(s.starts_at, s.minutes, nowMs)) {
          const r = repo.run("DELETE FROM live_sessions WHERE id=?", s.id);
          deletedLiveSessions += Number(r?.changes || 0);
        }
      }

      const slotRows = repo.all("SELECT id, starts_at, minutes FROM slots");
      for (const sl of slotRows) {
        if (isPastByOneHour(sl.starts_at, sl.minutes, nowMs)) {
          const ap = repo.run("DELETE FROM appointments WHERE slot_id=?", sl.id);
          deletedAppointments += Number(ap?.changes || 0);
          const sr = repo.run("DELETE FROM slots WHERE id=?", sl.id);
          deletedSlots += Number(sr?.changes || 0);
        }
      }

      const sessRes = repo.run("DELETE FROM sessions WHERE expires<?", nowMs);
      deletedSessions += Number(sessRes?.changes || 0);
    });
  } catch (err) {
    console.error("[GC] Garbage collection failed:", err?.message || err);
  }

  if (
    deletedLiveSessions > 0 ||
    deletedSlots > 0 ||
    deletedAppointments > 0
  ) {
    console.log(
      `[GC] Auto-cleaned expired records (>=1h past): live_sessions=${deletedLiveSessions}, slots=${deletedSlots}, appointments=${deletedAppointments}`,
    );
  }

  return {
    deletedLiveSessions,
    deletedSlots,
    deletedAppointments,
    deletedSessions,
  };
}

export function startGarbageCollector(intervalMs = 60 * 1000) {
  runGarbageCollection(true);
  const timer = setInterval(() => runGarbageCollection(true), intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}
