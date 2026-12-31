import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COLLECTIONS, store } from "../database/firestore.js";
import {
  DEFAULT_INDB_DIR,
  INDB_NUTRIENT_KEYS,
  parseAllIndbDatasets,
} from "../nutrition/indbParser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "..", "data");

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has("--dry-run");
const EXPORT_ONLY = args.has("--export-only");
const SKIP_EXISTING = args.has("--skip-existing");

function validateDatasets(parsed) {
  const errors = [];
  const foodIds = new Set();
  const foodCodes = new Set();

  for (const f of parsed.foods) {
    if (!f.foodId || !f.foodCode || !f.foodName) {
      errors.push(`Invalid food record: ${JSON.stringify(f).slice(0, 120)}`);
      continue;
    }
    if (foodIds.has(f.foodId) || foodCodes.has(f.foodCode)) {
      errors.push(`Duplicate food detected: ${f.foodCode}`);
    }
    foodIds.add(f.foodId);
    foodCodes.add(f.foodCode);

    for (const k of INDB_NUTRIENT_KEYS) {
      const v = f.nutrients[k];
      if (v !== null && (!Number.isFinite(v) || v < 0)) {
        errors.push(`Invalid nutrient ${k}=${v} on food ${f.foodCode}`);
      }
    }
  }

  const recipeIds = new Set();
  for (const r of parsed.recipes) {
    if (!r.recipeId || !r.recipeCode || !r.recipeName) {
      errors.push(`Invalid recipe record: ${r?.recipeCode}`);
      continue;
    }
    if (recipeIds.has(r.recipeId)) {
      errors.push(`Duplicate recipe detected: ${r.recipeCode}`);
    }
    recipeIds.add(r.recipeId);
    if (r.numberOfServings !== null && r.numberOfServings <= 0) {
      errors.push(`Invalid numberOfServings=${r.numberOfServings} on recipe ${r.recipeCode}`);
    }
  }

  const unitIds = new Set();
  for (const u of parsed.units) {
    if (!u.unitId || !u.unitName || !Number.isFinite(u.conversionFactor) || u.conversionFactor <= 0) {
      errors.push(`Invalid unit record: ${u?.unitId}`);
      continue;
    }
    if (unitIds.has(u.unitId)) {
      errors.push(`Duplicate unit detected: ${u.unitId}`);
    }
    unitIds.add(u.unitId);
  }

  const factorIds = new Set();
  for (const nf of parsed.nutrientFactors) {
    if (!nf.factorId || !nf.retentionCode) {
      errors.push(`Invalid nutrient factor record: ${nf?.factorId}`);
      continue;
    }
    if (factorIds.has(nf.factorId)) {
      errors.push(`Duplicate retention factor detected: ${nf.factorId}`);
    }
    factorIds.add(nf.factorId);
    for (const [nk, rv] of Object.entries(nf.retentionFactors || {})) {
      if (!Number.isFinite(rv) || rv < 0 || rv > 2) {
        errors.push(`Invalid retention value ${nk}=${rv} on factor ${nf.retentionCode}`);
      }
    }
  }

  return errors;
}

async function batchWriteCollection(collectionName, docs, idField = "id") {
  if (!store.isLiveFirestore || !store.db) {
    let written = 0;
    for (const doc of docs) {
      const id = String(doc[idField]);
      if (SKIP_EXISTING && (await store.get(collectionName, id))) continue;
      await store.set(collectionName, id, doc);
      written += 1;
    }
    return { written, skipped: docs.length - written, mode: "memory" };
  }

  const db = store.db;
  let existingIds = new Set();
  if (SKIP_EXISTING) {
    const snap = await db.collection(collectionName).select().get();
    existingIds = new Set(snap.docs.map((d) => d.id));
  }

  const pending = SKIP_EXISTING
    ? docs.filter((d) => !existingIds.has(String(d[idField])))
    : docs;

  const MAX_DOCS = 300;
  const MAX_BYTES = 2_000_000;
  let written = 0;
  let idx = 0;
  while (idx < pending.length) {
    const batch = db.batch();
    let count = 0;
    let bytes = 0;
    while (idx < pending.length && count < MAX_DOCS) {
      const item = pending[idx];
      const estBytes = Buffer.byteLength(JSON.stringify(item), "utf8");
      if (count > 0 && bytes + estBytes > MAX_BYTES) break;
      const id = String(item[idField]);
      const ref = db.collection(collectionName).doc(id);
      batch.set(ref, { ...item, id }, { merge: true });
      bytes += estBytes;
      count += 1;
      idx += 1;
    }
    await batch.commit();
    written += count;
    console.log(`  [${collectionName}] committed ${written}/${pending.length}`);
  }

  return {
    written,
    skipped: docs.length - pending.length,
    mode: "firestore",
  };
}

async function main() {
  console.log(`[INDB Importer] Reading original spreadsheets from: ${DEFAULT_INDB_DIR}`);
  const parsed = await parseAllIndbDatasets(DEFAULT_INDB_DIR);
  console.log("[INDB Importer] Parse stats:", JSON.stringify(parsed.stats, null, 2));

  const validationErrors = validateDatasets(parsed);
  if (validationErrors.length > 0) {
    console.error(`[INDB Importer] Validation failed with ${validationErrors.length} error(s):`);
    validationErrors.slice(0, 20).forEach((e) => console.error("  -", e));
    process.exit(1);
  }
  console.log("[INDB Importer] Validation passed (0 errors).");

  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(
    path.join(DATA_DIR, "indb-foods.json"),
    JSON.stringify(parsed.foods),
    "utf8",
  );
  writeFileSync(
    path.join(DATA_DIR, "indb-recipes.json"),
    JSON.stringify(parsed.recipes),
    "utf8",
  );
  writeFileSync(
    path.join(DATA_DIR, "indb-units.json"),
    JSON.stringify(parsed.units),
    "utf8",
  );
  writeFileSync(
    path.join(DATA_DIR, "indb-nutrient-factors.json"),
    JSON.stringify(parsed.nutrientFactors),
    "utf8",
  );
  if (Array.isArray(parsed.juices) && parsed.juices.length > 0) {
    writeFileSync(
      path.join(DATA_DIR, "indian-juices.json"),
      JSON.stringify(parsed.juices),
      "utf8",
    );
  }
  console.log(`[INDB Importer] Exported validated JSON bundles to ${DATA_DIR}`);

  if (EXPORT_ONLY || DRY_RUN) {
    console.log(
      `[INDB Importer] ${DRY_RUN ? "Dry run" : "Export-only"} complete. No Firestore writes performed.`,
    );
    process.exit(0);
  }

  if (!store.isLiveFirestore) {
    console.error(
      "[INDB Importer] Live Firestore credentials are not configured. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY in backend/.env.",
    );
    process.exit(1);
  }

  console.log("[INDB Importer] Importing into live Firestore (preserving existing non-INDB docs)...");
  const foodsRes = await batchWriteCollection(
    COLLECTIONS.FOODS,
    [...parsed.foods, ...(parsed.juices || [])],
    "foodId",
  );
  const recipesRes = await batchWriteCollection("recipes", parsed.recipes, "recipeId");
  const unitsRes = await batchWriteCollection("units", parsed.units, "unitId");
  const factorsRes = await batchWriteCollection("nutrient_factors", parsed.nutrientFactors, "factorId");

  console.log("[INDB Importer] Import complete:", {
    foods: foodsRes,
    recipes: recipesRes,
    units: unitsRes,
    nutrient_factors: factorsRes,
  });
  process.exit(0);
}

main().catch((err) => {
  console.error("[INDB Importer] Fatal error:", err);
  process.exit(1);
});
