import { randomUUID } from "node:crypto";
import { COLLECTIONS, store } from "../database/firestore.js";

export const HEALTH_CONDITION_CATEGORIES = [
  { key: "pcod", id: "cat-pcod", name: "PCOD / PCOS", aliases: ["pcod", "pcos"] },
  { key: "thyroid", id: "cat-thyroid", name: "Thyroid Imbalance", aliases: ["thyroid"] },
  { key: "diabetes", id: "cat-diabetes", name: "Diabetes / Blood Sugar", aliases: ["diabetes", "blood sugar", "hba1c"] },
  { key: "cholesterol", id: "cat-cholesterol", name: "Cholesterol / Heart", aliases: ["cholesterol", "heart", "lipid"] },
  { key: "fatty_liver", id: "cat-fatty-liver", name: "Fatty Liver", aliases: ["fatty_liver", "fatty liver"] },
  { key: "weight", id: "cat-metabolic", name: "Weight Loss & Metabolic Reset", aliases: ["weight", "stubborn fat", "fat loss", "metabolic"] },
  { key: "gut", id: "cat-gut", name: "Gut Health & Hormone Balance", aliases: ["gut", "bloating", "ibs", "acidity", "hormone"] },
  { key: "fatigue", id: "cat-fatigue", name: "Fatigue / Low Energy", aliases: ["fatigue", "low energy"] },
  { key: "hair_skin", id: "cat-hair-skin", name: "Hair Fall & Skin Concerns", aliases: ["hair_skin", "hair fall", "skin"] },
  { key: "hypertension", id: "cat-hypertension", name: "Hypertension / BP", aliases: ["hypertension", "bp", "blood pressure"] },
  { key: "general", id: "cat-general", name: "None / General Vitality", aliases: ["general", "general vitality"] },
  { key: "other", id: "cat-other", name: "Other Condition", aliases: ["other", "other condition"] },
];

export async function ensureBuiltInDietCategories() {
  const existing = await store.list(COLLECTIONS.DIET_CATEGORIES);
  for (const c of HEALTH_CONDITION_CATEGORIES) {
    const found = existing.find(
      (e) =>
        e.id === c.id ||
        String(e.name || "").toLowerCase() === c.name.toLowerCase(),
    );
    if (!found) {
      await store.set(COLLECTIONS.DIET_CATEGORIES, c.id, {
        id: c.id,
        name: c.name,
      });
    }
  }
}

async function getOrCreateCategoryByName(name) {
  const clean = String(name || "").trim().slice(0, 80);
  if (!clean) return null;
  const all = await store.list(COLLECTIONS.DIET_CATEGORIES);
  const existing = all.find(
    (c) => String(c.name || "").toLowerCase() === clean.toLowerCase(),
  );
  if (existing) return existing.id;
  const id = randomUUID();
  await store.set(COLLECTIONS.DIET_CATEGORIES, id, { id, name: clean });
  return id;
}

function matchConditionEntry(rawToken) {
  const token = String(rawToken || "").trim().toLowerCase();
  if (!token) return null;
  for (const c of HEALTH_CONDITION_CATEGORIES) {
    if (token === c.key || token === c.name.toLowerCase()) return c;
    if (c.aliases.some((a) => token.includes(a))) return c;
  }
  return null;
}

export async function resolveCategoryIdFromAssessment(raw) {
  if (!raw || typeof raw !== "object") return null;
  await ensureBuiltInDietCategories();

  let tokens = [];
  if (Array.isArray(raw.healthConditions)) {
    tokens = raw.healthConditions;
  } else if (typeof raw.healthConditions === "string") {
    tokens = raw.healthConditions.split(/[,;]+/);
  }
  if (
    !tokens.length &&
    typeof raw.otherCondition === "string" &&
    raw.otherCondition.trim()
  ) {
    tokens = ["other"];
  }
  if (!tokens.length) return null;

  const matches = tokens.map(matchConditionEntry).filter(Boolean);
  const specific = matches.find((m) => m.key !== "general" && m.key !== "other");
  const chosen = specific || matches[0];
  if (!chosen) return null;

  if (
    chosen.key === "other" &&
    typeof raw.otherCondition === "string" &&
    raw.otherCondition.trim()
  ) {
    return await getOrCreateCategoryByName(raw.otherCondition.trim());
  }

  const all = await store.list(COLLECTIONS.DIET_CATEGORIES);
  const row = all.find(
    (c) =>
      c.id === chosen.id ||
      String(c.name || "").toLowerCase() === chosen.name.toLowerCase(),
  );
  return row?.id || null;
}

export async function autoAssignMemberFromAssessment(
  userId,
  assessmentData = null,
  overwrite = false,
) {
  if (!userId) return null;
  await ensureBuiltInDietCategories();

  const existingMember = await store.get(COLLECTIONS.DIET_MEMBERS, userId);
  if (!overwrite && existingMember?.category_id) {
    return existingMember.category_id;
  }

  let dataObj = assessmentData;
  if (typeof dataObj === "string") {
    try {
      dataObj = JSON.parse(dataObj);
    } catch {
      dataObj = null;
    }
  }
  if (!dataObj) {
    const row = await store.get(COLLECTIONS.HEALTH_ASSESSMENTS, userId);
    if (row?.data) {
      try {
        dataObj = typeof row.data === "string" ? JSON.parse(row.data) : row.data;
      } catch {}
    }
  }
  if (!dataObj) {
    const u = await store.get(COLLECTIONS.USERS, userId);
    if (u?.email) {
      const emailLower = String(u.email).trim().toLowerCase();
      const pubs = await store.find(
        COLLECTIONS.PUBLIC_ASSESSMENTS,
        (pa) =>
          pa.linked_user_id === userId ||
          String(pa.email || "").trim().toLowerCase() === emailLower,
      );
      pubs.sort((a, b) =>
        String(b.created_at || "").localeCompare(String(a.created_at || "")),
      );
      const pub = pubs[0];
      if (pub?.data) {
        try {
          dataObj = typeof pub.data === "string" ? JSON.parse(pub.data) : pub.data;
        } catch {}
      }
    }
  }

  const categoryId = await resolveCategoryIdFromAssessment(dataObj);
  if (!categoryId) return existingMember?.category_id || null;

  await store.set(COLLECTIONS.DIET_MEMBERS, userId, {
    user_id: userId,
    category_id: categoryId,
  });
  return categoryId;
}

export async function syncAllUnassignedDietMembers() {
  await ensureBuiltInDietCategories();
  const users = await store.list(COLLECTIONS.USERS);
  const members = await store.list(COLLECTIONS.DIET_MEMBERS);
  const memberSet = new Set(members.map((m) => m.user_id));

  const unassigned = users.filter(
    (u) =>
      u.role === "client" &&
      Number(u.enrolled ?? 1) === 1 &&
      !memberSet.has(u.id),
  );
  for (const u of unassigned) {
    await autoAssignMemberFromAssessment(u.id, null, false);
  }
}
