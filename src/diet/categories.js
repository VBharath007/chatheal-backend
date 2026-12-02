import { randomUUID } from "node:crypto";
import { repo } from "../repositories/portal.repository.js";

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

export function ensureBuiltInDietCategories() {
  for (const c of HEALTH_CONDITION_CATEGORIES) {
    const byIdOrName = repo.one(
      "SELECT id FROM diet_categories WHERE id=? OR LOWER(name)=?",
      c.id,
      c.name.toLowerCase(),
    );
    if (!byIdOrName) {
      repo.run(
        "INSERT OR IGNORE INTO diet_categories(id, name) VALUES (?, ?)",
        c.id,
        c.name,
      );
    }
  }
}

function getOrCreateCategoryByName(name) {
  const clean = String(name || "").trim().slice(0, 80);
  if (!clean) return null;
  const existing = repo.one(
    "SELECT id FROM diet_categories WHERE LOWER(name)=?",
    clean.toLowerCase(),
  );
  if (existing) return existing.id;
  const id = randomUUID();
  repo.run(
    "INSERT OR IGNORE INTO diet_categories(id, name) VALUES (?, ?)",
    id,
    clean,
  );
  return repo.one(
    "SELECT id FROM diet_categories WHERE LOWER(name)=?",
    clean.toLowerCase(),
  )?.id || id;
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

export function resolveCategoryIdFromAssessment(raw) {
  if (!raw || typeof raw !== "object") return null;
  ensureBuiltInDietCategories();

  let tokens = [];
  if (Array.isArray(raw.healthConditions)) {
    tokens = raw.healthConditions;
  } else if (typeof raw.healthConditions === "string") {
    tokens = raw.healthConditions.split(/[,;]+/);
  }
  if (!tokens.length && typeof raw.otherCondition === "string" && raw.otherCondition.trim()) {
    tokens = ["other"];
  }
  if (!tokens.length) return null;

  const matches = tokens.map(matchConditionEntry).filter(Boolean);
  const specific = matches.find((m) => m.key !== "general" && m.key !== "other");
  const chosen = specific || matches[0];
  if (!chosen) return null;

  if (chosen.key === "other" && typeof raw.otherCondition === "string" && raw.otherCondition.trim()) {
    return getOrCreateCategoryByName(raw.otherCondition.trim());
  }

  const row = repo.one(
    "SELECT id FROM diet_categories WHERE id=? OR LOWER(name)=?",
    chosen.id,
    chosen.name.toLowerCase(),
  );
  return row?.id || null;
}

export function autoAssignMemberFromAssessment(userId, assessmentData = null, overwrite = false) {
  if (!userId) return null;
  ensureBuiltInDietCategories();

  const existingMember = repo.one(
    "SELECT category_id FROM diet_members WHERE user_id=?",
    userId,
  );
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
    const row = repo.one(
      "SELECT data FROM health_assessments WHERE user_id=?",
      userId,
    );
    if (row?.data) {
      try {
        dataObj = JSON.parse(row.data);
      } catch {}
    }
  }
  if (!dataObj) {
    const u = repo.one("SELECT email FROM users WHERE id=?", userId);
    const pub = u?.email
      ? repo.one(
          "SELECT data FROM public_assessments WHERE linked_user_id=? OR LOWER(email)=? ORDER BY created_at DESC LIMIT 1",
          userId,
          String(u.email).trim().toLowerCase(),
        )
      : null;
    if (pub?.data) {
      try {
        dataObj = JSON.parse(pub.data);
      } catch {}
    }
  }

  const categoryId = resolveCategoryIdFromAssessment(dataObj);
  if (!categoryId) return existingMember?.category_id || null;

  if (overwrite) {
    repo.run(
      "INSERT INTO diet_members(user_id, category_id) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET category_id=excluded.category_id",
      userId,
      categoryId,
    );
  } else {
    repo.run(
      "INSERT OR IGNORE INTO diet_members(user_id, category_id) VALUES (?, ?)",
      userId,
      categoryId,
    );
  }
  return categoryId;
}

export function syncAllUnassignedDietMembers() {
  ensureBuiltInDietCategories();
  const unassigned = repo.all(
    "SELECT u.id FROM users u LEFT JOIN diet_members m ON m.user_id=u.id WHERE u.role='client' AND u.enrolled=1 AND m.category_id IS NULL",
  );
  for (const u of unassigned) {
    autoAssignMemberFromAssessment(u.id, null, false);
  }
}
