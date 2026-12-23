import { existsSync } from "node:fs";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { config } from "../configuration/index.js";

/**
 * Clean, separate top-level Firestore collections so each domain
 * (clients/users, library content, nutrition, appointments, diet, care)
 * is easy to browse and manage in Firebase Console.
 */
export const COLLECTIONS = {
  USERS: "users",
  SESSIONS: "sessions",
  LIBRARY: "library_content",
  FOODS: "foods",
  RECIPES: "recipes",
  UNITS: "units",
  NUTRIENT_FACTORS: "nutrient_factors",
  FOOD_LOGS: "food_logs",
  SLOTS: "slots",
  APPOINTMENTS: "appointments",
  COACH_LEAVES: "coach_leaves",
  NOTIFICATIONS: "notifications",
  LIVE_SESSIONS: "live_sessions",
  LIVE_SESSION_RECIPIENTS: "live_session_recipients",
  HEALTH_ASSESSMENTS: "health_assessments",
  PUBLIC_ASSESSMENTS: "public_assessments",
  DIET_CATEGORIES: "diet_categories",
  DIET_MEMBERS: "diet_members",
  DIET_PLANS: "diet_plans",
  DIET_RECIPIENTS: "diet_recipients",
  DIET_REPORTS: "diet_reports",
  CARE_PROFILES: "care_profiles",
  CARE_CHARTS: "care_charts",
  CARE_WELLNESS: "care_wellness",
  CARE_FILES: "care_files",
  APP_MIGRATIONS: "app_migrations",
};

const isTestMode =
  Boolean(process.env.NODE_TEST_CONTEXT) ||
  process.env.NODE_ENV === "test" ||
  config.database === ":memory:" ||
  !config.firebase?.projectId ||
  !config.firebase?.clientEmail ||
  !config.firebase?.privateKey;

let firestoreDb = null;
if (!isTestMode) {
  const app = getApps().length
    ? getApps()[0]
    : initializeApp({
        credential: cert({
          projectId: config.firebase.projectId,
          clientEmail: config.firebase.clientEmail,
          privateKey: config.firebase.privateKey,
        }),
      });
  firestoreDb = getFirestore(app);
  firestoreDb.settings({ ignoreUndefinedProperties: true });
}

// Isolated in-memory Firestore-compatible store for automated tests
const memoryCollections = new Map();

function getMemCol(name) {
  if (!memoryCollections.has(name)) {
    memoryCollections.set(name, new Map());
  }
  return memoryCollections.get(name);
}

function clone(obj) {
  return obj == null ? obj : structuredClone(obj);
}

export const store = {
  isLiveFirestore: Boolean(firestoreDb),
  db: firestoreDb,

  async get(collection, id) {
    const key = String(id || "").trim();
    if (!key) return null;
    if (!firestoreDb) {
      const doc = getMemCol(collection).get(key);
      return doc ? clone(doc) : null;
    }
    const snap = await firestoreDb.collection(collection).doc(key).get();
    if (!snap.exists) return null;
    return { id: snap.id, ...snap.data() };
  },

  async list(collection) {
    if (!firestoreDb) {
      return Array.from(getMemCol(collection).values()).map(clone);
    }
    const snap = await firestoreDb.collection(collection).get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  },

  async whereEq(collection, field, value) {
    if (!firestoreDb) {
      return Array.from(getMemCol(collection).values())
        .filter((d) => d[field] === value)
        .map(clone);
    }
    const snap = await firestoreDb
      .collection(collection)
      .where(field, "==", value)
      .get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  },

  async find(collection, predicate) {
    const all = await store.list(collection);
    return all.filter(predicate);
  },

  async findOne(collection, predicate) {
    const all = await store.list(collection);
    return all.find(predicate) || null;
  },

  async set(collection, id, data) {
    const key = String(id || "").trim();
    if (!key) throw new Error(`Missing document id for collection ${collection}`);
    const payload = { ...clone(data), id: key };
    if (!firestoreDb) {
      getMemCol(collection).set(key, payload);
      return clone(payload);
    }
    await firestoreDb.collection(collection).doc(key).set(payload);
    return payload;
  },

  async update(collection, id, patch) {
    const key = String(id || "").trim();
    if (!key) return null;
    if (!firestoreDb) {
      const col = getMemCol(collection);
      const existing = col.get(key);
      if (!existing) return null;
      const updated = { ...existing, ...clone(patch), id: key };
      col.set(key, updated);
      return clone(updated);
    }
    const ref = firestoreDb.collection(collection).doc(key);
    const snap = await ref.get();
    if (!snap.exists) return null;
    const updated = { ...snap.data(), ...patch, id: key };
    await ref.set(updated, { merge: true });
    return updated;
  },

  async remove(collection, id) {
    const key = String(id || "").trim();
    if (!key) return false;
    if (!firestoreDb) {
      return getMemCol(collection).delete(key);
    }
    const ref = firestoreDb.collection(collection).doc(key);
    const snap = await ref.get();
    if (!snap.exists) return false;
    await ref.delete();
    return true;
  },

  async removeWhere(collection, predicate) {
    const matches = await store.find(collection, predicate);
    if (!matches.length) return 0;
    if (!firestoreDb) {
      const col = getMemCol(collection);
      for (const m of matches) col.delete(m.id);
      return matches.length;
    }
    const batch = firestoreDb.batch();
    for (const m of matches) {
      batch.delete(firestoreDb.collection(collection).doc(m.id));
    }
    await batch.commit();
    return matches.length;
  },

  async clearTestMemory() {
    if (!firestoreDb) {
      memoryCollections.clear();
    }
  },
};

export function hasLocalSqliteSeedFile() {
  return existsSync("./data/chatheal.sqlite");
}
