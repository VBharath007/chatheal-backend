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
  CARE_WEIGHTS: "care_weights",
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

// Read-through / write-through in-memory cache for live Firestore so repeated
// requests do not exhaust Spark daily read quotas (50k reads/day).
const STATIC_COLLECTIONS = new Set([
  COLLECTIONS.FOODS,
  COLLECTIONS.RECIPES,
  COLLECTIONS.UNITS,
  COLLECTIONS.NUTRIENT_FACTORS,
]);
const listCache = new Map(); // col -> { items: Map<id, doc>, ts: number }
const docCache = new Map(); // col -> Map<id, { data: doc | null, ts: number }>
const whereCache = new Map(); // col -> Map<key, { items: doc[], ts: number }>
const inFlightList = new Map();
const inFlightDoc = new Map();

function ttlFor(col) {
  return STATIC_COLLECTIONS.has(col) ? 30 * 60 * 1000 : 60 * 1000;
}

function isQuotaError(err) {
  return err?.code === 8 || /RESOURCE_EXHAUSTED|Quota exceeded/i.test(String(err?.message || ""));
}

function cachePutDoc(col, id, payload) {
  if (!docCache.has(col)) docCache.set(col, new Map());
  docCache.get(col).set(id, { data: clone(payload), ts: Date.now() });
  const lc = listCache.get(col);
  if (lc) {
    if (payload == null) lc.items.delete(id);
    else lc.items.set(id, clone(payload));
  }
  whereCache.delete(col);
}

function cacheDeleteDoc(col, id) {
  if (docCache.has(col)) docCache.get(col).set(id, { data: null, ts: Date.now() });
  const lc = listCache.get(col);
  if (lc) lc.items.delete(id);
  whereCache.delete(col);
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

    const now = Date.now();
    const ttl = ttlFor(collection);
    const lc = listCache.get(collection);
    if (lc && now - lc.ts < ttl) {
      const hit = lc.items.get(key);
      return hit ? clone(hit) : null;
    }
    const dc = docCache.get(collection)?.get(key);
    if (dc && now - dc.ts < ttl) {
      return dc.data ? clone(dc.data) : null;
    }

    const flightKey = `${collection}::${key}`;
    if (inFlightDoc.has(flightKey)) {
      return clone(await inFlightDoc.get(flightKey));
    }

    const p = (async () => {
      try {
        const snap = await firestoreDb.collection(collection).doc(key).get();
        const val = snap.exists ? { id: snap.id, ...snap.data() } : null;
        if (!docCache.has(collection)) docCache.set(collection, new Map());
        docCache.get(collection).set(key, { data: val, ts: Date.now() });
        return val;
      } catch (err) {
        if (isQuotaError(err)) {
          if (lc?.items.has(key)) return lc.items.get(key);
          if (dc) return dc.data;
        }
        throw err;
      } finally {
        inFlightDoc.delete(flightKey);
      }
    })();
    inFlightDoc.set(flightKey, p);
    return clone(await p);
  },

  async hasAny(collection) {
    if (!firestoreDb) {
      return getMemCol(collection).size > 0;
    }
    const lc = listCache.get(collection);
    if (lc && lc.items.size > 0) return true;
    try {
      const snap = await firestoreDb.collection(collection).limit(1).get();
      return !snap.empty;
    } catch (err) {
      if (isQuotaError(err)) return true;
      throw err;
    }
  },

  async list(collection) {
    if (!firestoreDb) {
      return Array.from(getMemCol(collection).values()).map(clone);
    }

    const now = Date.now();
    const ttl = ttlFor(collection);
    const lc = listCache.get(collection);
    if (lc && now - lc.ts < ttl) {
      return Array.from(lc.items.values()).map(clone);
    }

    if (inFlightList.has(collection)) {
      return (await inFlightList.get(collection)).map(clone);
    }

    const p = (async () => {
      try {
        const snap = await firestoreDb.collection(collection).get();
        const itemsMap = new Map();
        const rows = [];
        for (const d of snap.docs) {
          const obj = { id: d.id, ...d.data() };
          itemsMap.set(d.id, obj);
          rows.push(obj);
        }
        listCache.set(collection, { items: itemsMap, ts: Date.now() });
        return rows;
      } catch (err) {
        if (isQuotaError(err) && lc) {
          return Array.from(lc.items.values());
        }
        throw err;
      } finally {
        inFlightList.delete(collection);
      }
    })();
    inFlightList.set(collection, p);
    return (await p).map(clone);
  },

  async whereEq(collection, field, value) {
    if (!firestoreDb) {
      return Array.from(getMemCol(collection).values())
        .filter((d) => d[field] === value)
        .map(clone);
    }

    const now = Date.now();
    const ttl = ttlFor(collection);
    const lc = listCache.get(collection);
    if (lc && now - lc.ts < ttl) {
      return Array.from(lc.items.values())
        .filter((d) => d[field] === value)
        .map(clone);
    }

    const wKey = `${field}::${JSON.stringify(value)}`;
    const wc = whereCache.get(collection)?.get(wKey);
    if (wc && now - wc.ts < ttl) {
      return wc.items.map(clone);
    }

    try {
      const snap = await firestoreDb
        .collection(collection)
        .where(field, "==", value)
        .get();
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      if (!whereCache.has(collection)) whereCache.set(collection, new Map());
      whereCache.get(collection).set(wKey, { items: rows, ts: Date.now() });
      return rows.map(clone);
    } catch (err) {
      if (isQuotaError(err)) {
        if (lc) {
          return Array.from(lc.items.values())
            .filter((d) => d[field] === value)
            .map(clone);
        }
        if (wc) return wc.items.map(clone);
      }
      throw err;
    }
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
    cachePutDoc(collection, key, payload);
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
    const existing = await store.get(collection, key);
    if (!existing) return null;
    const updated = { ...existing, ...patch, id: key };
    await firestoreDb.collection(collection).doc(key).set(updated, { merge: true });
    cachePutDoc(collection, key, updated);
    return updated;
  },

  async remove(collection, id) {
    const key = String(id || "").trim();
    if (!key) return false;
    if (!firestoreDb) {
      return getMemCol(collection).delete(key);
    }
    const existing = await store.get(collection, key);
    if (!existing) return false;
    await firestoreDb.collection(collection).doc(key).delete();
    cacheDeleteDoc(collection, key);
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
      cacheDeleteDoc(collection, m.id);
    }
    await batch.commit();
    return matches.length;
  },

  async clearTestMemory() {
    if (!firestoreDb) {
      memoryCollections.clear();
    } else {
      listCache.clear();
      docCache.clear();
      whereCache.clear();
    }
  },
};

export function hasLocalSqliteSeedFile() {
  return existsSync("./data/chatheal.sqlite");
}
