import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COLLECTIONS, store } from "../repositories/portal.repository.js";
import {
  INDB_CATEGORY_BY_PREFIX,
  INDB_NUTRIENT_KEYS,
  INDB_NUTRIENT_UNITS,
  convertIngredientToGrams,
} from "./indbParser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "..", "data");

const INDB_SYNONYMS = [
  [/white\s*pump?kin(?:\s*juice)?/i, "Ash gourd"],
  [/ash\s*gourd/i, "Ash gourd"],
  [/pacha\s*payaru/i, "Green gram, whole"],
  [/\bpayaru\b/i, "Green gram"],
  [/black\s*channa/i, "Bengal gram, whole"],
  [/white\s*channa/i, "Kabuli chana"],
  [/\bdosai\b|\bdosa\b/i, "Dosa"],
  [/\bidly\b|\bidli\b/i, "Idli"],
  [/\bkeerai\b/i, "Amaranth"],
  [/\bcurd\b|\byogurt\b/i, "Curd"],
  [/\bsombu\b/i, "Fennel"],
  [/\bmalli\b/i, "Coriander"],
  [/\bvendhayam\b/i, "Fenugreek"],
  [/\bjeera\b|\bcumin\b/i, "Cumin seeds"],
  [/\bcarror\b|\bcarrot\b/i, "Carrot"],
  [/soyachunks|soya\s*chuks|soya\s*chunks/i, "Soya bean"],
  [/\bbadam\b|\balmond\b/i, "Almond"],
  [/\bamla\b/i, "Amla"],
  [/\bchia\b/i, "Chia seeds"],
  [/\bporiyal\b/i, "Beans"],
  [/\bmillet\b/i, "Foxtail millet"],
  [/\begg\b|\beggs\b/i, "Egg, poultry, whole, raw"],
  [/\bchicken\b/i, "Chicken, poultry, breast"],
  [/\bfish\b/i, "Pomfret"],
  [/\bmutton\b|\bliver\b/i, "Goat, liver"],
  [/\bpaneer\b/i, "Paneer"],
  [/\bguava\b/i, "Guava"],
  [/\bapple\b/i, "Apple"],
  [/\bsweet\s*potato\b/i, "Sweet potato"],
  [/\bcucumber\b/i, "Cucumber"],
  [/\btomato\b/i, "Tomato"],
  [/\bonion\b/i, "Onion"],
  [/\brice\b/i, "Rice, raw, milled"],
  [/\boil\b/i, "Groundnut oil"],
  [/\bmilk\b/i, "Milk, whole, Cow"],
  [/\bsugar\b/i, "Sugar, white"],
];

let cache = null;

function readBundle(filename) {
  const fullPath = path.join(DATA_DIR, filename);
  if (!existsSync(fullPath)) return [];
  try {
    return JSON.parse(readFileSync(fullPath, "utf8"));
  } catch {
    return [];
  }
}

async function ensureDatasetLoaded() {
  if (cache) return cache;

  // Load fast validated INDB bundles first, then overlay any live Firestore custom/updated items
  const bundleFoods = readBundle("indb-foods.json");
  const bundleJuices = readBundle("indian-juices.json");
  const bundleRecipes = readBundle("indb-recipes.json");
  const bundleUnits = readBundle("indb-units.json");
  const bundleFactors = readBundle("indb-nutrient-factors.json");

  let foods = bundleFoods;
  let juices = bundleJuices;
  let recipes = bundleRecipes;
  let units = bundleUnits;
  let factors = bundleFactors;

  if (store.isLiveFirestore) {
    try {
      const [fsFoods, fsRecipes, fsUnits, fsFactors] = await Promise.all([
        foods.length ? Promise.resolve([]) : store.list(COLLECTIONS.FOODS),
        recipes.length ? Promise.resolve([]) : store.list(COLLECTIONS.RECIPES),
        units.length ? Promise.resolve([]) : store.list(COLLECTIONS.UNITS),
        factors.length ? Promise.resolve([]) : store.list(COLLECTIONS.NUTRIENT_FACTORS),
      ]);
      if (!foods.length && fsFoods.length) {
        foods = fsFoods.filter((f) => f.category !== "Juices & Drinks");
        if (!juices.length) {
          juices = fsFoods.filter((f) => f.category === "Juices & Drinks");
        }
      }
      if (!recipes.length && fsRecipes.length) recipes = fsRecipes;
      if (!units.length && fsUnits.length) units = fsUnits;
      if (!factors.length && fsFactors.length) factors = fsFactors;
    } catch {
      // Fall back safely to local INDB bundles
    }
  }

  const allFoodsAndJuices = [...foods, ...juices];
  cache = {
    foods,
    juices,
    allFoodsAndJuices,
    recipes,
    units,
    factors,
    foodById: new Map(allFoodsAndJuices.map((f) => [String(f.foodId || f.id), f])),
    foodByCode: new Map(allFoodsAndJuices.map((f) => [String(f.foodCode || "").toUpperCase(), f])),
    recipeById: new Map(recipes.map((r) => [String(r.recipeId || r.id), r])),
    recipeByCode: new Map(recipes.map((r) => [String(r.recipeCode || "").toUpperCase(), r])),
    factorByCode: new Map(factors.map((f) => [String(f.retentionCode), f])),
  };
  return cache;
}

export function resetNutritionEngineCache() {
  cache = null;
}

function normalizeSearchQuery(raw) {
  const q = String(raw || "").trim();
  if (!q) return "";
  for (const [pattern, replacement] of INDB_SYNONYMS) {
    if (pattern.test(q)) {
      return replacement;
    }
  }
  return q;
}

export async function listFoodCategories() {
  const { foods, juices } = await ensureDatasetLoaded();
  const cats = new Set();
  for (const f of foods) {
    if (f.category) cats.add(f.category);
  }
  if (juices.length) cats.add("Juices & Drinks");
  if (!cats.size) {
    Object.values(INDB_CATEGORY_BY_PREFIX).forEach((c) => cats.add(c));
  }
  return [...cats].sort((a, b) => a.localeCompare(b));
}

function normalizeJuiceQuery(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\bpumkin\b/g, "pumpkin")
    .replace(/\bpoosanikai\b/g, "poosani");
}

function scoreFoodOrJuice(f, rawQ, expandedQ) {
  const code = String(f.foodCode || "").toLowerCase();
  const orgCode = String(f.originalFoodCode || "").toLowerCase();
  const name = String(f.foodName || f.name || "").toLowerCase();
  const sci = String(f.scientificName || "").toLowerCase();
  const aliases = Array.isArray(f.searchAliases)
    ? f.searchAliases.map((a) => String(a).toLowerCase())
    : [];
  const tokensHay = Array.isArray(f.searchTokens)
    ? f.searchTokens.map((t) => String(t).toLowerCase()).join(" ")
    : "";
  const hay = `${code} ${orgCode} ${name} ${sci} ${aliases.join(" ")} ${tokensHay}`;

  const tokens = rawQ.split(/\s+/).filter(Boolean);
  const expTokens = expandedQ.split(/\s+/).filter(Boolean);

  if (code === rawQ || orgCode === rawQ) return 100;
  if (name === rawQ || name === expandedQ) return 96;
  if (aliases.some((a) => a === rawQ || a === expandedQ)) return 92;
  if (name.startsWith(rawQ) || name.startsWith(expandedQ)) return 82;
  if (aliases.some((a) => a.startsWith(rawQ) || a.startsWith(expandedQ))) return 76;
  if (tokens.length && tokens.every((t) => hay.includes(t))) return 64;
  if (expTokens.length && expTokens.every((t) => hay.includes(t))) return 52;
  return 0;
}

export async function searchIndbJuices({ q = "", limit = 25, cursor = null } = {}) {
  const { juices } = await ensureDatasetLoaded();
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 25));
  const rawQ = normalizeJuiceQuery(q);

  let list = juices;
  if (rawQ) {
    const scored = [];
    for (const j of juices) {
      const score = scoreFoodOrJuice(j, rawQ, rawQ);
      if (score > 0) scored.push({ f: j, score });
    }
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        String(a.f.foodName).localeCompare(String(b.f.foodName)),
    );
    list = scored.map((x) => x.f);
  }

  let startIndex = 0;
  if (cursor) {
    const idx = list.findIndex((f) => (f.foodId || f.id) === cursor);
    if (idx >= 0) startIndex = idx + 1;
  }

  const slice = list.slice(startIndex, startIndex + pageSize);
  const hasMore = startIndex + pageSize < list.length;
  const nextCursor = hasMore && slice.length ? slice[slice.length - 1].foodId : null;

  return {
    items: slice,
    total: list.length,
    nextCursor,
    hasMore,
  };
}

export async function searchIndbFoods({ q = "", category = "", limit = 25, cursor = null } = {}) {
  const { foods, juices, allFoodsAndJuices } = await ensureDatasetLoaded();
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 25));
  const rawQ = String(q || "").trim().toLowerCase();
  const juiceQ = normalizeJuiceQuery(rawQ);
  const expandedQ = normalizeSearchQuery(rawQ).toLowerCase();

  let list;
  if (category && category !== "All") {
    const catLower = category.toLowerCase();
    list = allFoodsAndJuices.filter(
      (f) => String(f.category || "").toLowerCase() === catLower,
    );
  } else if (rawQ) {
    // Search official INDB foods AND Indian Tamil/Tanglish juices together when user enters a query
    list = allFoodsAndJuices;
  } else {
    // Keep unfiltered catalog count equal to the 1,095 official INDB food records
    list = foods;
  }

  if (rawQ) {
    const scored = [];
    for (const f of list) {
      const isJuice = f.category === "Juices & Drinks";
      const score = scoreFoodOrJuice(f, rawQ, isJuice ? rawQ : expandedQ);
      if (score > 0) scored.push({ f, score });
    }
    scored.sort((a, b) => b.score - a.score || String(a.f.foodName).localeCompare(String(b.f.foodName)));
    list = scored.map((x) => x.f);
  }

  let startIndex = 0;
  if (cursor) {
    const idx = list.findIndex((f) => (f.foodId || f.id) === cursor);
    if (idx >= 0) startIndex = idx + 1;
  }

  const slice = list.slice(startIndex, startIndex + pageSize);
  const hasMore = startIndex + pageSize < list.length;
  const nextCursor = hasMore && slice.length ? slice[slice.length - 1].foodId : null;

  return {
    items: slice,
    total: list.length,
    nextCursor,
    hasMore,
  };
}

export async function getIndbFoodById(idOrCode) {
  const key = String(idOrCode || "").trim();
  if (!key) return null;
  const { foodById, foodByCode } = await ensureDatasetLoaded();
  return (
    foodById.get(key) ||
    foodById.get(`indb_${key}`) ||
    foodByCode.get(key.toUpperCase()) ||
    null
  );
}

export async function searchIndbRecipes({ q = "", limit = 25, cursor = null } = {}) {
  const { recipes } = await ensureDatasetLoaded();
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 25));
  const rawQ = String(q || "").trim().toLowerCase();

  let list = recipes;
  if (rawQ) {
    const tokens = rawQ.split(/\s+/).filter(Boolean);
    const scored = [];
    for (const r of list) {
      const code = String(r.recipeCode || "").toLowerCase();
      const name = String(r.recipeName || "").toLowerCase();
      const orig = String(r.originalName || "").toLowerCase();
      const hay = `${code} ${name} ${orig}`;
      let score = 0;
      if (code === rawQ) score = 100;
      else if (name === rawQ || orig === rawQ) score = 95;
      else if (name.startsWith(rawQ) || orig.startsWith(rawQ)) score = 80;
      else if (tokens.every((t) => hay.includes(t))) score = 60;
      if (score > 0) scored.push({ r, score });
    }
    scored.sort((a, b) => b.score - a.score || String(a.r.recipeName).localeCompare(String(b.r.recipeName)));
    list = scored.map((x) => x.r);
  }

  let startIndex = 0;
  if (cursor) {
    const idx = list.findIndex((r) => (r.recipeId || r.id) === cursor);
    if (idx >= 0) startIndex = idx + 1;
  }

  const slice = list.slice(startIndex, startIndex + pageSize);
  const hasMore = startIndex + pageSize < list.length;
  const nextCursor = hasMore && slice.length ? slice[slice.length - 1].recipeId : null;

  return {
    items: slice,
    total: list.length,
    nextCursor,
    hasMore,
  };
}

export async function getIndbRecipeById(idOrCode) {
  const key = String(idOrCode || "").trim();
  if (!key) return null;
  const { recipeById, recipeByCode } = await ensureDatasetLoaded();
  return (
    recipeById.get(key) ||
    recipeById.get(`indb_${key}`) ||
    recipeByCode.get(key.toUpperCase()) ||
    null
  );
}

export async function getIndbUnits() {
  const { units } = await ensureDatasetLoaded();
  return units;
}

export async function getIndbRetentionFactors() {
  const { factors } = await ensureDatasetLoaded();
  return factors;
}

export async function calculateSingleFood({
  foodIdOrCode,
  amount,
  unit = "g",
  applyRetention = false,
  retentionCode = null,
}) {
  const { units, factorByCode } = await ensureDatasetLoaded();
  const food = await getIndbFoodById(foodIdOrCode);
  if (!food) {
    throw new Error(`Food record not found: ${foodIdOrCode}`);
  }
  const qty = Number(amount);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error("Quantity must be a positive number.");
  }

  const conv = convertIngredientToGrams(
    qty,
    unit,
    food.foodCode,
    food.foodName,
    units,
  );
  if (!conv || !Number.isFinite(conv.grams) || conv.grams <= 0) {
    throw new Error(
      `Unit conversion unavailable for ${qty} ${unit} of "${food.foodName}". Enter weight in grams.`,
    );
  }

  const rfCode = retentionCode || food.retentionFactorCode || null;
  const factorDoc = applyRetention && rfCode ? factorByCode.get(String(rfCode)) : null;

  const nutrients = {};
  const unknownNutrients = [];
  for (const key of INDB_NUTRIENT_KEYS) {
    const base = food.nutrients?.[key];
    if (base === null || base === undefined || !Number.isFinite(base)) {
      nutrients[key] = null;
      unknownNutrients.push(key);
      continue;
    }
    let val = (base * conv.grams) / 100;
    if (factorDoc?.retentionFactors?.[key] !== undefined) {
      val = val * factorDoc.retentionFactors[key];
    }
    nutrients[key] = val;
  }

  return {
    foodId: food.foodId,
    foodCode: food.foodCode,
    foodName: food.foodName,
    weightGrams: conv.grams,
    conversionSource: conv.source,
    nutrients,
    units: INDB_NUTRIENT_UNITS,
    unknownNutrients,
    retentionApplied: Boolean(factorDoc),
    retentionCode: factorDoc?.retentionCode || null,
    source: food.source,
  };
}

export async function calculateCustomRecipe({
  recipeName = "Custom Recipe",
  ingredients = [],
  numberOfServings = 1,
  cookedWeightGrams = null,
  applyRetention = false,
}) {
  const { units, factorByCode } = await ensureDatasetLoaded();
  const servings = Number(numberOfServings) > 0 ? Number(numberOfServings) : 1;

  const resolved = [];
  let totalRawWeightGrams = 0;
  const warnings = [];

  for (const ing of ingredients) {
    const food = await getIndbFoodById(ing.foodId || ing.foodCode || ing.foodName);
    if (!food) {
      warnings.push(`Missing food record for "${ing.foodName || ing.foodCode || ing.foodId}"`);
      resolved.push({ ing, food: null, weightGrams: null, source: "Missing food" });
      continue;
    }
    const conv = convertIngredientToGrams(
      Number(ing.amount),
      ing.unit || "g",
      food.foodCode,
      food.foodName,
      units,
    );
    if (!conv || !Number.isFinite(conv.grams) || conv.grams <= 0) {
      warnings.push(`Cannot convert ${ing.amount} ${ing.unit} of "${food.foodName}" to grams`);
      resolved.push({ ing, food, weightGrams: null, source: "Invalid unit conversion" });
      continue;
    }
    totalRawWeightGrams += conv.grams;
    resolved.push({ ing, food, weightGrams: conv.grams, source: conv.source });
  }

  const totalRawNutrition = {};
  const totalCookedNutrition = {};
  const unknownNutrients = [];
  const partialNutrients = [];

  for (const key of INDB_NUTRIENT_KEYS) {
    let rawSum = 0;
    let cookedSum = 0;
    let knownCount = 0;
    let missingCount = 0;

    for (const r of resolved) {
      if (!r.food || r.weightGrams == null) {
        missingCount += 1;
        continue;
      }
      const per100 = r.food.nutrients?.[key];
      if (per100 === null || per100 === undefined || !Number.isFinite(per100)) {
        missingCount += 1;
        continue;
      }
      const rawAmount = (per100 * r.weightGrams) / 100;
      rawSum += rawAmount;

      let cookedAmount = rawAmount;
      if (applyRetention) {
        const rfCode = r.ing.retentionFactorCode || r.food.retentionFactorCode;
        const factorDoc = rfCode ? factorByCode.get(String(rfCode)) : null;
        if (factorDoc?.retentionFactors?.[key] !== undefined) {
          cookedAmount = rawAmount * factorDoc.retentionFactors[key];
        }
      }
      cookedSum += cookedAmount;
      knownCount += 1;
    }

    if (knownCount === 0) {
      totalRawNutrition[key] = null;
      totalCookedNutrition[key] = null;
      unknownNutrients.push(key);
    } else {
      totalRawNutrition[key] = rawSum;
      totalCookedNutrition[key] = cookedSum;
      if (missingCount > 0) partialNutrients.push(key);
    }
  }

  const finalCookedWeight =
    cookedWeightGrams && Number(cookedWeightGrams) > 0
      ? Number(cookedWeightGrams)
      : totalRawWeightGrams;

  const divide = (map, divisor) => {
    if (!divisor || divisor <= 0) return null;
    const out = {};
    for (const k of INDB_NUTRIENT_KEYS) {
      out[k] = map[k] === null ? null : map[k] / divisor;
    }
    return out;
  };

  return {
    recipeName,
    numberOfServings: servings,
    totalRawWeightGrams,
    finalCookedWeightGrams: finalCookedWeight,
    totalRawNutrition,
    totalCookedNutrition,
    nutritionPer100gRaw: divide(totalRawNutrition, totalRawWeightGrams / 100),
    nutritionPer100gCooked: divide(totalCookedNutrition, finalCookedWeight / 100),
    nutritionPerServingRaw: divide(totalRawNutrition, servings),
    nutritionPerServingCooked: divide(totalCookedNutrition, servings),
    units: INDB_NUTRIENT_UNITS,
    unknownNutrients,
    partialNutrients,
    retentionApplied: Boolean(applyRetention),
    warnings,
  };
}

function extractInlineGrams(segmentText) {
  const s = String(segmentText || "");
  const patterns = [
    { re: /(\d+(?:\.\d+)?)\s*(?:kg|kilograms?)\b/i, unit: "kg" },
    { re: /(\d+(?:\.\d+)?)\s*(?:mg|milligrams?)\b/i, unit: "mg" },
    { re: /(\d+(?:\.\d+)?)\s*(?:gm|gms|grams?|g)\b/i, unit: "g" },
    { re: /(\d+(?:\.\d+)?)\s*(?:ml|millilitres?|milliliters?)\b/i, unit: "ml" },
    { re: /(\d+(?:\.\d+)?)\s*(?:liters?|litres?|l)\b/i, unit: "liter" },
    { re: /(\d+(?:\.\d+)?)\s*(?:tbsps?|tbs|tablespoons?)\b/i, unit: "tbsp" },
    { re: /(\d+(?:\.\d+)?)\s*(?:tsps?|teaspoons?)\b/i, unit: "tsp" },
    { re: /(\d+(?:\.\d+)?)\s*(?:cups?)\b/i, unit: "cup" },
    { re: /(\d+(?:\.\d+)?)\s*(?:pieces?|pcs?|nos?)\b/i, unit: "piece" },
    { re: /(\d+(?:\.\d+)?)\s*(?:servings?)\b/i, unit: "serving" },
  ];
  for (const { re, unit } of patterns) {
    const m = s.match(re);
    if (m) {
      const cleanedText = s.replace(m[0], " ").replace(/\s+/g, " ").trim();
      return { amount: Number(m[1]), unit, cleanedText };
    }
  }
  const countPrefix = s.match(
    /^(\d+(?:\.\d+)?)\s+(?:whole\s+)?(egg|eggs|idli|idly|dosa|dosai|chapati|roti|phulka|paratha|poori|puri|vada|vadai|banana|apple|guava|orange|dates?)\b/i,
  );
  if (countPrefix) {
    const cleanedText = s.replace(/^(\d+(?:\.\d+)?)\s+(?:whole\s+)?/i, "").trim();
    return { amount: Number(countPrefix[1]), unit: "piece", cleanedText };
  }
  return null;
}

export function formatChangedMealText(entry, planItem = null) {
  if (!entry) return "";
  if (entry.status !== "changed") {
    return `${planItem?.food || ""} ${planItem?.planned || ""}`.trim();
  }
  const baseFood = String(entry.replacement_food || entry.note || "").trim();
  const basePart =
    baseFood && entry.quantity != null
      ? `${entry.quantity} ${entry.unit || "g"} ${baseFood}`.trim()
      : baseFood;
  const sideParts = Array.isArray(entry.side_foods)
    ? entry.side_foods
        .filter((sf) => sf && String(sf.food || "").trim())
        .map((sf) => {
          const f = String(sf.food || "").trim();
          const q = sf.quantity != null && Number(sf.quantity) > 0 ? Number(sf.quantity) : null;
          return q != null ? `${q} ${sf.unit || "g"} ${f}`.trim() : f;
        })
    : [];
  if (sideParts.length > 0) {
    return [basePart, ...sideParts].filter(Boolean).join(" + ");
  }
  return baseFood || `${planItem?.food || ""} ${planItem?.planned || ""}`.trim();
}

async function matchSingleFoodOrRecipe(segmentText) {
  const clean = String(segmentText || "").trim();
  if (!clean) return null;

  // 1. Check Tamil/Tanglish/English Indian Juice Dataset first for exact juice/alias/drink matches
  //    (Preserve "pumkin" typo fallback to Ash gourd D001 for existing INDB baseline specs)
  const cleanLower = clean.toLowerCase();
  if (!/\bpumkin\b/i.test(cleanLower)) {
    const juiceRes = await searchIndbJuices({ q: clean, limit: 3 });
    if (juiceRes.items.length > 0) {
      const topJuice = juiceRes.items[0];
      const topNameLower = String(topJuice.foodName || "").toLowerCase();
      const topAliasesLower = Array.isArray(topJuice.searchAliases)
        ? topJuice.searchAliases.map((a) => String(a).toLowerCase())
        : [];
      const exactOrStrongDrinkMatch =
        topNameLower === cleanLower ||
        String(topJuice.foodCode || "").toLowerCase() === cleanLower ||
        topAliasesLower.includes(cleanLower) ||
        /\b(juice|lassi|chaas|sharbat|sarbath|panna|koozh|kashayam|thandai|jigarthanda|ilaneer|elaneer|coconut\s*water)\b/i.test(
          cleanLower,
        );
      if (exactOrStrongDrinkMatch) {
        return {
          kind: "juice",
          code: topJuice.foodCode,
          name: topJuice.foodName,
          nutrientsPer100g: topJuice.nutrients,
          retentionFactorCode: null,
          source: `Indian Juice Dataset (${topJuice.foodCode}, per 100 ml)`,
        };
      }
    }
  }

  // 2. Check INDB recipes next if it looks like a prepared dish
  const recipeRes = await searchIndbRecipes({ q: clean, limit: 3 });
  if (recipeRes.items.length > 0) {
    const r = recipeRes.items[0];
    if (r.nutritionPer100g) {
      return {
        kind: "recipe",
        code: r.recipeCode,
        name: r.recipeName,
        nutrientsPer100g: r.nutritionPer100g,
        retentionFactorCode: null,
        source: `INDB Recipe (${r.recipeCode})`,
      };
    }
  }

  // 3. Check INDB foods (including culinary synonym expansion e.g. White Pumkin Juice -> Ash gourd)
  const foodRes = await searchIndbFoods({ q: clean, limit: 3 });
  if (foodRes.items.length > 0) {
    const f = foodRes.items[0];
    return {
      kind: f.category === "Juices & Drinks" ? "juice" : "food",
      code: f.foodCode,
      name: f.foodName,
      nutrientsPer100g: f.nutrients,
      retentionFactorCode: f.retentionFactorCode || null,
      source:
        f.category === "Juices & Drinks"
          ? `Indian Juice Dataset (${f.foodCode}, per 100 ml)`
          : `INDB Food (${f.foodCode})`,
    };
  }

  return null;
}

/**
 * Resolve nutrition for meal plan items / user logged meals (such as "White Pumkin Juice", 500, "g").
 * Preserves unknown/missing nutrient values as null rather than fabricating zeros.
 */
export async function resolveMealTextNutrition(foodText, quantity = null, unit = "g") {
  const raw = String(foodText || "").trim();
  if (!raw) return null;

  // Plain drinking water without juice/herbs has 0 kcal
  if (/^\s*(?:\d+(?:\.\d+)?\s*(?:liters?|litres?|ml|l)\s*)?(?:plain\s+)?water\s*$/i.test(raw)) {
    return {
      calories: 0,
      protein: 0,
      carbs: 0,
      fat: 0,
      fiber: 0,
      matchedFoods: [{ code: "K505", name: "Water", weightGrams: Number(quantity) || 250, source: "INDB" }],
      source: "INDB Water",
    };
  }

  const { units } = await ensureDatasetLoaded();
  const explicitQty = quantity != null && Number.isFinite(Number(quantity)) && Number(quantity) > 0 ? Number(quantity) : null;

  const isMultiItem = /\s*[+]\s*|\s+\band\b\s+/i.test(raw);
  const inlineDirect = extractInlineGrams(raw);
  const directQuery = !isMultiItem && inlineDirect?.cleanedText ? inlineDirect.cleanedText : raw;

  // Try matching the full text directly first when single dish
  const directMatch = isMultiItem ? null : await matchSingleFoodOrRecipe(directQuery);
  const effectiveQty = explicitQty ?? inlineDirect?.amount ?? null;
  const effectiveUnit = explicitQty !== null ? (unit || "g") : (inlineDirect?.unit || unit || "g");
  if (directMatch && effectiveQty !== null) {
    let weightGrams = null;
    if (effectiveUnit === "serving") {
      weightGrams = effectiveQty * 150;
    } else {
      const conv = convertIngredientToGrams(
        effectiveQty,
        effectiveUnit,
        directMatch.code,
        directMatch.name,
        units,
        raw,
      );
      weightGrams = conv?.grams ?? null;
    }
    if (weightGrams && weightGrams > 0) {
      const n = directMatch.nutrientsPer100g;
      const scale = (v) =>
        v === null || v === undefined || !Number.isFinite(v)
          ? null
          : Math.round(((v * weightGrams) / 100) * 100) / 100;
      const cal = scale(n.energy_kcal);
      const pro = scale(n.protein_g);
      const carb = scale(n.carb_g);
      const fat = scale(n.fat_g);
      const fib = scale(n.fibre_g);
      return {
        calories: cal,
        protein: pro,
        carbs: carb,
        fat,
        fiber: fib,
        weightGrams,
        matchedFoods: [
          {
            code: directMatch.code,
            name: directMatch.name,
            weightGrams,
            calories: cal,
            protein: pro,
            carbs: carb,
            fat,
            fiber: fib,
            source: directMatch.source,
          },
        ],
        source: directMatch.source,
      };
    }
  }

  // Otherwise split multi-ingredient meal descriptions (e.g. "3 piece Idli + 150 ml Sambar")
  const parts = raw
    .split(/\s*[+,]+\s*|\s+\band\b\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);

  if (!parts.length) return null;

  let cal = 0, pro = 0, carb = 0, fat = 0, fib = 0;
  let hasCal = false, hasPro = false, hasCarb = false, hasFat = false, hasFib = false;
  const matchedFoods = [];

  for (const part of parts) {
    const inline = extractInlineGrams(part);
    const searchQuery = inline?.cleanedText || part;
    const match = (await matchSingleFoodOrRecipe(searchQuery)) || (await matchSingleFoodOrRecipe(part));
    if (!match) continue;
    const qtyToUse = inline?.amount ?? (parts.length === 1 && explicitQty ? explicitQty : 100);
    const unitToUse = inline?.unit ?? (parts.length === 1 && explicitQty ? unit : "g");

    let weightGrams = null;
    if (unitToUse === "serving") {
      weightGrams = qtyToUse * 150;
    } else {
      const conv = convertIngredientToGrams(qtyToUse, unitToUse, match.code, match.name, units, part);
      weightGrams = conv?.grams ?? (unitToUse === "g" ? qtyToUse : null);
    }
    if (!weightGrams || weightGrams <= 0) continue;

    const n = match.nutrientsPer100g;
    const partCal = n.energy_kcal != null ? (n.energy_kcal * weightGrams) / 100 : null;
    const partPro = n.protein_g != null ? (n.protein_g * weightGrams) / 100 : null;
    const partCarb = n.carb_g != null ? (n.carb_g * weightGrams) / 100 : null;
    const partFat = n.fat_g != null ? (n.fat_g * weightGrams) / 100 : null;
    const partFib = n.fibre_g != null ? (n.fibre_g * weightGrams) / 100 : null;
    if (partCal != null) { cal += partCal; hasCal = true; }
    if (partPro != null) { pro += partPro; hasPro = true; }
    if (partCarb != null) { carb += partCarb; hasCarb = true; }
    if (partFat != null) { fat += partFat; hasFat = true; }
    if (partFib != null) { fib += partFib; hasFib = true; }
    const round2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
    matchedFoods.push({
      code: match.code,
      name: match.name,
      weightGrams,
      calories: round2(partCal),
      protein: round2(partPro),
      carbs: round2(partCarb),
      fat: round2(partFat),
      fiber: round2(partFib),
      source: match.source,
    });
  }

  if (!matchedFoods.length) return null;

  return {
    calories: hasCal ? Math.round(cal * 100) / 100 : null,
    protein: hasPro ? Math.round(pro * 100) / 100 : null,
    carbs: hasCarb ? Math.round(carb * 100) / 100 : null,
    fat: hasFat ? Math.round(fat * 100) / 100 : null,
    fiber: hasFib ? Math.round(fib * 100) / 100 : null,
    matchedFoods,
    source: matchedFoods.map((m) => m.source).join(" + "),
  };
}
