import { COLLECTIONS, store } from "../database/firestore.js";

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
export async function runGarbageCollection(force = false, nowMs = Date.now()) {
  if (!force && nowMs - lastRunMs < 10 * 60 * 1000) {
    return null;
  }
  lastRunMs = nowMs;

  let deletedLiveSessions = 0;
  let deletedSlots = 0;
  let deletedAppointments = 0;
  let deletedSessions = 0;

  try {
    const liveRows = await store.list(COLLECTIONS.LIVE_SESSIONS);
    for (const s of liveRows) {
      if (isPastByOneHour(s.starts_at, s.minutes, nowMs)) {
        await store.removeWhere(
          COLLECTIONS.LIVE_SESSION_RECIPIENTS,
          (r) => r.session_id === s.id,
        );
        if (await store.remove(COLLECTIONS.LIVE_SESSIONS, s.id)) {
          deletedLiveSessions += 1;
        }
      }
    }

    const slotRows = await store.list(COLLECTIONS.SLOTS);
    for (const sl of slotRows) {
      if (isPastByOneHour(sl.starts_at, sl.minutes, nowMs)) {
        deletedAppointments += await store.removeWhere(
          COLLECTIONS.APPOINTMENTS,
          (a) => a.slot_id === sl.id,
        );
        if (await store.remove(COLLECTIONS.SLOTS, sl.id)) {
          deletedSlots += 1;
        }
      }
    }

    deletedSessions += await store.removeWhere(
      COLLECTIONS.SESSIONS,
      (s) => Number(s.expires || 0) < nowMs,
    );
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

export function startGarbageCollector(intervalMs = 15 * 60 * 1000) {
  const bootTimer = setTimeout(() => runGarbageCollection(true), 60 * 1000);
  if (typeof bootTimer.unref === "function") bootTimer.unref();
  const timer = setInterval(() => runGarbageCollection(true), intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}
