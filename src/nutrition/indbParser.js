import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_INDB_DIR = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "Indian-Nutrient-Databank-INDB",
);

export const INDB_NUTRIENT_UNITS = {
  energy_kj: "kJ",
  energy_kcal: "kcal",
  carb_g: "g",
  protein_g: "g",
  fat_g: "g",
  freesugar_g: "g",
  fibre_g: "g",
  sfa_mg: "mg",
  mufa_mg: "mg",
  pufa_mg: "mg",
  cholesterol_mg: "mg",
  calcium_mg: "mg",
  phosphorus_mg: "mg",
  magnesium_mg: "mg",
  sodium_mg: "mg",
  potassium_mg: "mg",
  iron_mg: "mg",
  copper_mg: "mg",
  selenium_ug: "µg",
  chromium_mg: "mg",
  manganese_mg: "mg",
  molybdenum_mg: "mg",
  zinc_mg: "mg",
  vita_ug: "µg",
  vite_mg: "mg",
  vitd2_ug: "µg",
  vitd3_ug: "µg",
  vitk1_ug: "µg",
  vitk2_ug: "µg",
  folate_ug: "µg",
  vitb1_mg: "mg",
  vitb2_mg: "mg",
  vitb3_mg: "mg",
  vitb5_mg: "mg",
  vitb6_mg: "mg",
  vitb7_ug: "µg",
  vitb9_ug: "µg",
  vitc_mg: "mg",
  carotenoids_ug: "µg",
};

export const INDB_NUTRIENT_KEYS = Object.keys(INDB_NUTRIENT_UNITS);

export const INDB_CATEGORY_BY_PREFIX = {
  A: "Cereals and millets",
  B: "Grain legumes",
  C: "Green leafy vegetables",
  D: "Other vegetables",
  E: "Fruits",
  F: "Roots and tubers",
  G: "Condiments and spices",
  H: "Nuts and oil seeds",
  I: "Sugars",
  J: "Mushrooms",
  K: "Miscellaneous foods & beverages",
  L: "Milk and milk products",
  M: "Egg and egg products",
  N: "Poultry",
  O: "Animal meat",
  P: "Marine fish",
  Q: "Marine shellfish",
  R: "Marine mollusks",
  S: "Freshwater fish and shellfish",
  T: "Oil and oil products",
  U: "Spices & herbs (supplementary)",
  V: "Beverages & juices",
  W: "Sauces & condiments",
  X: "Prepared sauces & mixes",
};

/**
 * Map USDA_nrf.xlsx column names to INDB nutrient keys (matching INDB.do).
 */
export const USDA_NRF_TO_INDB_KEY = {
  usda_rf_calcium: "calcium_mg",
  usda_rf_iron: "iron_mg",
  usda_rf_magnesium: "magnesium_mg",
  usda_rf_phosphorus: "phosphorus_mg",
  usda_rf_potassium: "potassium_mg",
  usda_rf_sodium: "sodium_mg",
  usda_rf_zinc: "zinc_mg",
  usda_rf_copper: "copper_mg",
  usda_rf_vitc: "vitc_mg",
  usda_rf_vitb1: "vitb1_mg",
  usda_rf_vitb2: "vitb2_mg",
  usda_rf_vitb3: "vitb3_mg",
  usda_rf_vitb6: "vitb6_mg",
  usda_rf_vitb9: "vitb9_ug",
  usda_rf_folate_total: "folate_ug",
  usda_rf_vita_re: "vita_ug",
  usda_rf_carotene_beta: "carotenoids_ug",
};

export function unwrapCell(cell) {
  if (!cell) return null;
  const v = cell.value;
  if (v === null || v === undefined) return null;
  if (typeof v === "object") {
    if ("result" in v && v.result !== undefined) return v.result;
    if ("richText" in v && Array.isArray(v.richText)) {
      return v.richText.map((r) => r.text || "").join("");
    }
    if ("text" in v && typeof v.text === "string") return v.text;
    return cell.text || null;
  }
  return v;
}

function cleanStr(val) {
  if (val === null || val === undefined) return "";
  return String(val).trim();
}

function parseNutrientValue(raw) {
  if (raw === null || raw === undefined) {
    return { value: null, qualifier: "NA" };
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw)
      ? { value: raw, qualifier: null }
      : { value: null, qualifier: "NA" };
  }
  const s = String(raw).trim();
  if (!s || s.toUpperCase() === "NA") {
    return { value: null, qualifier: "NA" };
  }
  if (s === "N") {
    return { value: null, qualifier: "N" };
  }
  if (s === "Tr" || s.toLowerCase() === "tr") {
    return { value: 0, qualifier: "Tr" };
  }
  const n = Number(s);
  if (Number.isFinite(n)) {
    return { value: n, qualifier: null };
  }
  return { value: null, qualifier: "NA" };
}

function extractScientificName(foodName) {
  const m = String(foodName || "").match(/\(([A-Z][a-z]+(?:\s+[a-z]+){1,2})\s*\)/);
  return m ? m[1].trim() : null;
}

function buildSearchTokens(...parts) {
  const raw = parts
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ");
  return [...new Set(raw.split(/\s+/).filter((t) => t.length >= 2))].slice(0, 40);
}

function readHeaderMap(ws) {
  const map = new Map();
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, col) => {
    const key = cleanStr(unwrapCell(cell));
    if (key) map.set(key, col);
  });
  return map;
}

async function parseFctSheet(filePath, defaultSource) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const ws = wb.worksheets[0];
  const headers = readHeaderMap(ws);
  const rows = [];

  const get = (row, colName) => {
    const col = headers.get(colName);
    return col ? unwrapCell(row.getCell(col)) : null;
  };

  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const foodCode = cleanStr(get(row, "food_code"));
    const foodName = cleanStr(get(row, "food_name"));
    if (!foodCode || !foodName) continue;

    const originalFoodCode = cleanStr(get(row, "food_code_org")) || foodCode;
    const primarySource = cleanStr(get(row, "primarysource")) || defaultSource;
    const secondarySource = cleanStr(get(row, "secondarysource")) || null;
    const prefix = foodCode[0]?.toUpperCase() || "";
    const category =
      cleanStr(get(row, "food_group_nin")) ||
      INDB_CATEGORY_BY_PREFIX[prefix] ||
      "Other ingredients";
    const retentionRaw = get(row, "retention_factor");
    const retentionFactorCode =
      retentionRaw !== null && cleanStr(retentionRaw) !== ""
        ? cleanStr(retentionRaw)
        : null;

    const nutrients = {};
    const nutrientQualifiers = {};
    for (const key of INDB_NUTRIENT_KEYS) {
      const parsed = parseNutrientValue(get(row, key));
      nutrients[key] = parsed.value;
      if (parsed.qualifier) {
        nutrientQualifiers[key] = parsed.qualifier;
      }
    }

    const scientificName = extractScientificName(foodName);
    const now = new Date().toISOString();

    rows.push({
      id: `indb_${foodCode}`,
      foodId: `indb_${foodCode}`,
      foodCode,
      originalFoodCode,
      foodName,
      name: foodName,
      category,
      subCategory: prefix || null,
      scientificName,
      referenceBasis: "per 100g",
      nutrients,
      nutrientUnits: INDB_NUTRIENT_UNITS,
      nutrientQualifiers,
      retentionFactorCode,
      calories: nutrients.energy_kcal,
      protein: nutrients.protein_g,
      carbs: nutrients.carb_g,
      fat: nutrients.fat_g,
      fiber: nutrients.fibre_g,
      searchTokens: buildSearchTokens(foodCode, originalFoodCode, foodName, category),
      source: {
        dataset: "INDB",
        primary: primarySource,
        secondary: secondarySource,
        file: path.basename(filePath),
      },
      createdAt: now,
      updatedAt: now,
    });
  }
  return rows;
}

function parseCookingAndProcessing(description) {
  const d = String(description || "").toUpperCase();
  const cookingMethods = [
    ["BAKED", "Baking"],
    ["BROILED", "Broiling"],
    ["BOILED", "Boiling"],
    ["STEAMED", "Steaming"],
    ["FRIED", "Frying"],
    ["ROASTED", "Roasting"],
    ["SIMMERED", "Simmering"],
    ["BRAISED", "Braising"],
    ["STEWED", "Stewing"],
    ["MICROWAVED", "Microwaving"],
    ["POACHED", "Poaching"],
    ["SAUTEED", "Sauteing"],
    ["REHEATED", "Reheating"],
    ["COOKED", "Cooking"],
    ["RAW", "Raw"],
  ];
  let cookingMethod = "General cooking";
  for (const [token, label] of cookingMethods) {
    if (d.includes(token)) {
      cookingMethod = label;
      break;
    }
  }
  const processingMethod = d.includes("DRAINED")
    ? "Drained"
    : d.includes("UNPEELED")
      ? "Unpeeled"
      : d.includes("PEELED")
        ? "Peeled"
        : d.includes("DRY HEAT")
          ? "Dry heat"
          : d.includes("MOIST HEAT")
            ? "Moist heat"
            : null;
  return { cookingMethod, processingMethod };
}

async function parseNutrientFactors(filePath) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const ws = wb.worksheets[0];
  const headers = readHeaderMap(ws);
  const factors = [];

  const get = (row, colName) => {
    const col = headers.get(colName);
    return col ? unwrapCell(row.getCell(col)) : null;
  };

  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const code = cleanStr(get(row, "retention_factor"));
    if (!code) continue;
    const description = cleanStr(get(row, "Retention Description"));
    const { cookingMethod, processingMethod } = parseCookingAndProcessing(description);

    const retentionFactors = {};
    for (const [colName, indbKey] of Object.entries(USDA_NRF_TO_INDB_KEY)) {
      const pct = Number(get(row, colName));
      if (Number.isFinite(pct)) {
        retentionFactors[indbKey] = Math.round((pct / 100) * 10000) / 10000;
      }
    }

    factors.push({
      id: `nrf_${code}`,
      factorId: `nrf_${code}`,
      retentionCode: code,
      description,
      nutrientName: "Multi-micronutrient USDA Release 6 profile",
      retentionFactor: retentionFactors,
      retentionFactors,
      processingMethod,
      cookingMethod,
      source: "USDA Table of Nutrient Retention Factors, Release 6 (2007)",
      reference:
        "https://agdatacommons.nal.usda.gov/articles/dataset/USDA_Table_of_Nutrient_Retention_Factors_Release_6_2007_/24660888",
    });
  }
  return factors;
}

function parseUnitExpression(expr) {
  const s = cleanStr(expr);
  if (!s) return null;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([a-zA-Z]+(?:\s+[a-zA-Z]+)?)/);
  if (!m) return null;
  return {
    value: Number(m[1]),
    unit: m[2].trim().toLowerCase(),
  };
}

function normalizeUnitAbbr(u) {
  const s = cleanStr(u).toLowerCase();
  if (s === "c" || s === "cup" || s === "cups") return "cup";
  if (s === "tbsp" || s === "tbs" || s === "tablespoon" || s === "tablespoons") return "tbsp";
  if (s === "tsp" || s === "teaspoon" || s === "teaspoons") return "tsp";
  if (s === "g" || s === "gm" || s === "gms" || s === "gram" || s === "grams") return "g";
  if (s === "kg" || s === "kilogram" || s === "kilograms") return "kg";
  if (s === "mg" || s === "milligram" || s === "milligrams") return "mg";
  if (s === "ml" || s === "millilitre" || s === "milliliter") return "ml";
  if (s === "l" || s === "liter" || s === "liters" || s === "litre" || s === "litres") return "liter";
  if (s === "no" || s === "nos" || s === "piece" || s === "pieces" || s === "pcs") return "piece";
  return s;
}

async function parseUnits(filePath) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const ws = wb.worksheets[0];

  const baseUnits = [
    {
      id: "unit_g",
      unitId: "unit_g",
      unitName: "Gram",
      abbreviation: "g",
      conversionFactor: 1,
      baseUnit: "g",
      ingredientSpecific: false,
      source: "SI Mass Standard",
    },
    {
      id: "unit_kg",
      unitId: "unit_kg",
      unitName: "Kilogram",
      abbreviation: "kg",
      conversionFactor: 1000,
      baseUnit: "g",
      ingredientSpecific: false,
      source: "SI Mass Standard",
    },
    {
      id: "unit_mg",
      unitId: "unit_mg",
      unitName: "Milligram",
      abbreviation: "mg",
      conversionFactor: 0.001,
      baseUnit: "g",
      ingredientSpecific: false,
      source: "SI Mass Standard",
    },
    {
      id: "unit_ml",
      unitId: "unit_ml",
      unitName: "Millilitre",
      abbreviation: "ml",
      conversionFactor: 1,
      baseUnit: "ml",
      ingredientSpecific: true,
      remarks: "Requires ingredient density or liquid category; never blindly 1ml=1g for dry solids.",
      source: "INDB / SI Volume Standard",
    },
    {
      id: "unit_liter",
      unitId: "unit_liter",
      unitName: "Litre",
      abbreviation: "liter",
      conversionFactor: 1000,
      baseUnit: "ml",
      ingredientSpecific: true,
      remarks: "1 litre = 1000 ml; gram weight depends on ingredient density.",
      source: "SI Volume Standard",
    },
    {
      id: "unit_tsp",
      unitId: "unit_tsp",
      unitName: "Teaspoon",
      abbreviation: "tsp",
      conversionFactor: 5,
      baseUnit: "ml",
      ingredientSpecific: true,
      remarks: "Weight in grams varies by food category (INDB.do & Units.xlsx: 0.5g spices, 2g dry herbs, 4g oil/sugar, 5g liquid/dairy).",
      source: "INDB.do & Units.xlsx",
    },
    {
      id: "unit_tbsp",
      unitId: "unit_tbsp",
      unitName: "Tablespoon",
      abbreviation: "tbsp",
      conversionFactor: 15,
      baseUnit: "ml",
      ingredientSpecific: true,
      remarks: "Weight in grams varies by food category (INDB.do & Units.xlsx: 5g spices, 7g dry herbs/legumes, 12g sugar, 13.5g oil, 15g dairy, 40g potato).",
      source: "INDB.do & Units.xlsx",
    },
    {
      id: "unit_cup",
      unitId: "unit_cup",
      unitName: "Cup",
      abbreviation: "cup",
      conversionFactor: 240,
      baseUnit: "ml",
      ingredientSpecific: true,
      remarks: "1 standard cup = 240 ml (water/milk = 240g, sugar = 200g per INDB.do).",
      source: "INDB.do & Units.xlsx",
    },
    {
      id: "unit_piece",
      unitId: "unit_piece",
      unitName: "Piece",
      abbreviation: "piece",
      conversionFactor: 1,
      baseUnit: "piece",
      ingredientSpecific: true,
      remarks: "Gram weight is strictly ingredient-specific (e.g. 1 egg = 50g, 1 bread slice = 30g, 1 green chili = 3.33g).",
      source: "Units.xlsx",
    },
  ];

  const ingredientUnits = [];
  let lastFoodItem = "";
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const col1 = cleanStr(unwrapCell(row.getCell(1)));
    const col2 = cleanStr(unwrapCell(row.getCell(2)));
    const col3 = cleanStr(unwrapCell(row.getCell(3)));
    const remarks = cleanStr(unwrapCell(row.getCell(4))) || null;
    const source = cleanStr(unwrapCell(row.getCell(5))) || "INDB Units.xlsx";
    if (!col1 && !col2 && !col3) continue;

    if (col1) lastFoodItem = col1;
    const lhs = parseUnitExpression(col2);
    const rhs = parseUnitExpression(col3);
    if (!lhs || !rhs || lhs.value <= 0) continue;

    const unitAbbr = normalizeUnitAbbr(lhs.unit);
    const rhsUnit = normalizeUnitAbbr(rhs.unit);
    const factorPerUnit = Math.round((rhs.value / lhs.value) * 10000) / 10000;
    const slug = `${lastFoodItem}_${unitAbbr}_${r}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "");

    ingredientUnits.push({
      id: `ing_unit_${slug}`,
      unitId: `ing_unit_${slug}`,
      unitName: `${lastFoodItem} (${col2})`,
      abbreviation: unitAbbr,
      conversionFactor: factorPerUnit,
      baseUnit: rhsUnit,
      ingredientSpecific: {
        foodItem: lastFoodItem,
        rawMeasure: col2,
        equivalentMeasure: col3,
      },
      remarks,
      source,
    });
  }

  return [...baseUnits, ...ingredientUnits];
}

const LIQUID_BEVERAGE_PATTERN =
  /\b(water|juice|milk|buttermilk|lassi|tea|coffee|chai|oil|ghee|vinegar|broth|soup|rasam|sambar|sharbat|sarbath|smoothie|shake|drink|kanji|decoction|kashayam|panna|chaas|koozh|paanagam|panakam|thandai|jigarthanda|elaneer|ilaneer|poosani|nellikkai|karumbu|soda|lemonade|malt)\b/i;
const OIL_LIQUID_PATTERN = /\b(oil|ghee|butter)\b/i;

const COMMON_PIECE_WEIGHTS = [
  { pattern: /\begg\s*yolk\b/i, grams: 16, source: "Units.xlsx (Egg yolk: 1 no = 16g)" },
  { pattern: /\begg\s*white\b/i, grams: 34, source: "Units.xlsx (Egg white: 1 no = 34g)" },
  { pattern: /\begg\b/i, grams: 50, source: "Units.xlsx (Egg: 1 no = 50g)" },
  { pattern: /\bidl[iy]\b/i, grams: 45, source: "Standard South Indian Idli piece (45g)" },
  { pattern: /\bmedu\s*vad[ai]\b|\bvad[ai]\b/i, grams: 45, source: "Standard Indian Vada piece (45g)" },
  { pattern: /\bdosa[i]?\b/i, grams: 80, source: "Standard South Indian Dosa piece (80g)" },
  { pattern: /\butt?app?am\b/i, grams: 95, source: "Standard Uttapam piece (95g)" },
  { pattern: /\badai\b/i, grams: 85, source: "Standard Adai piece (85g)" },
  { pattern: /\bappam\b/i, grams: 60, source: "Standard Appam piece (60g)" },
  { pattern: /\bchapati\b|\broti\b|\bphulka\b/i, grams: 40, source: "Standard Indian Roti piece (40g)" },
  { pattern: /\bparath?a\b|\bparotta\b/i, grams: 65, source: "Standard Indian Paratha piece (65g)" },
  { pattern: /\bpoor?i\b/i, grams: 25, source: "Standard Indian Poori piece (25g)" },
  { pattern: /\bbread\b/i, grams: 30, source: "Units.xlsx (Bread: 1 slice = 30g)" },
  { pattern: /\bapple\b/i, grams: 150, source: "Standard medium Apple (150g)" },
  { pattern: /\bbanana\b/i, grams: 110, source: "Standard medium Banana edible (110g)" },
  { pattern: /\bguava\b/i, grams: 100, source: "Standard medium Guava (100g)" },
  { pattern: /\borange\b/i, grams: 130, source: "Standard medium Orange edible (130g)" },
  { pattern: /\bdate\b|\bdates\b|\bkhajoor\b/i, grams: 10, source: "Standard Date piece (10g)" },
  { pattern: /\balmond\b|\bbadam\b/i, grams: 1.2, source: "Standard Almond piece (1.2g)" },
  { pattern: /\bwalnut\b/i, grams: 4, source: "Standard Walnut half (4g)" },
  { pattern: /\bcashew\b|\bkaju\b/i, grams: 1.5, source: "Standard Cashew piece (1.5g)" },
];

/**
 * Resolve ingredient amount to grams using exact INDB.do + Units.xlsx logic.
 */
export function convertIngredientToGrams(
  amount,
  unit,
  foodCode,
  foodName,
  ingredientUnitList = [],
  mealContext = "",
) {
  const qty = Number(amount);
  if (!Number.isFinite(qty) || qty <= 0) return null;
  const u = normalizeUnitAbbr(unit);
  const rawU = cleanStr(unit).toLowerCase();
  const fcStr = cleanStr(foodCode).toUpperCase();
  const isJuiceCode = /^J\d+$/i.test(fcStr);
  const cat = fcStr[0] || "";
  const fname = cleanStr(foodName).toLowerCase();
  const textToInspect = `${fname} ${cleanStr(mealContext).toLowerCase()}`.trim();

  if (u === "g") return { grams: qty, source: "Direct gram weight" };
  if (u === "kg") return { grams: qty * 1000, source: "SI kg to g" };
  if (u === "mg") return { grams: qty * 0.001, source: "SI mg to g" };

  // Check ingredient-specific entries from Units.xlsx (exact gram equivalents)
  for (const iu of ingredientUnitList) {
    if (!iu.ingredientSpecific) continue;
    const targetName = String(iu.ingredientSpecific.foodItem || "").toLowerCase();
    if (!targetName || iu.baseUnit !== "g") continue;
    if (iu.abbreviation === u && (fname === targetName || fname.includes(targetName) || targetName.includes(fname))) {
      return {
        grams: qty * iu.conversionFactor,
        source: `Units.xlsx (${iu.ingredientSpecific.foodItem}: ${iu.ingredientSpecific.rawMeasure} = ${iu.ingredientSpecific.equivalentMeasure})`,
      };
    }
  }

  // Exact INDB.do category conversion rules (prepared drinks J001+ use aqueous liquid measures)
  if (u === "tsp") {
    if (isJuiceCode) return { grams: qty * 5, source: "Indian Juice Dataset liquid tsp=5ml" };
    if (["G", "H", "B", "U", "D", "V"].includes(cat)) return { grams: qty * 2, source: `INDB.do category ${cat} tsp=2g` };
    if (cat === "A") return { grams: qty * 2.5, source: "INDB.do category A tsp=2.5g" };
    if (["M", "L", "K", "E"].includes(cat)) return { grams: qty * 5, source: `INDB.do category ${cat} tsp=5g` };
    if (cat === "T") return { grams: qty * 4, source: "INDB.do category T (oils/ghee) tsp=4g" };
    if (["X", "W"].includes(cat)) return { grams: qty * 6, source: `INDB.do category ${cat} sauce tsp=6g` };
    if (cat === "I") return { grams: qty * 4, source: "INDB.do category I (sugar) tsp=4g" };
    if (cat === "C") return { grams: qty * 0.5, source: "INDB.do category C (spices/leafy) tsp=0.5g" };
  }

  if (u === "tbsp") {
    if (isJuiceCode) return { grams: qty * 15, source: "Indian Juice Dataset liquid tbsp=15ml" };
    if (["D", "G", "H", "B", "U", "A"].includes(cat)) return { grams: qty * 7, source: `INDB.do category ${cat} tbsp=7g` };
    if (cat === "F") return { grams: qty * 40, source: "INDB.do category F (tubers) tbsp=40g" };
    if (cat === "T") return { grams: qty * 13.5, source: "INDB.do category T (oils/ghee) tbsp=13.5g" };
    if (["X", "W"].includes(cat)) return { grams: qty * 20, source: `INDB.do category ${cat} sauce tbsp=20g` };
    if (cat === "I") return { grams: qty * 12, source: "INDB.do category I (sugar) tbsp=12g" };
    if (cat === "Z") return { grams: qty * 15, source: "INDB.do category Z (crumbs) tbsp=15g" };
    if (["L", "K", "E"].includes(cat)) return { grams: qty * 15, source: `INDB.do category ${cat} tbsp=15g` };
    if (cat === "C") return { grams: qty * 5, source: "INDB.do category C (spices) tbsp=5g" };
    if (cat === "V") return { grams: qty * 8, source: "INDB.do category V (cocoa/bev) tbsp=8g" };
  }

  if (u === "cup" || rawU === "c") {
    if (isJuiceCode) return { grams: qty * 240, source: "Indian Juice Dataset cup=240ml" };
    if (cat === "I") return { grams: qty * 200, source: "INDB.do category I (sugar) cup=200g" };
    if (["L", "K", "E", "V"].includes(cat)) return { grams: qty * 240, source: `INDB.do category ${cat} cup=240g` };
    return { grams: qty * 240, source: "INDB.do cup=240g" };
  }

  if (u === "ml") {
    if (isJuiceCode) {
      return { grams: qty, source: "Indian Juice Dataset (per 100 ml prepared drink)" };
    }
    if (["G", "H", "I", "V", "X", "L", "T", "K", "E"].includes(cat)) {
      return { grams: qty, source: `INDB.do liquid ml=1g (${cat})` };
    }
    if (LIQUID_BEVERAGE_PATTERN.test(textToInspect)) {
      const density = OIL_LIQUID_PATTERN.test(textToInspect) ? 0.92 : 1;
      return {
        grams: qty * density,
        source:
          density === 1
            ? "Aqueous beverage/juice liquid density (1.0 g/ml)"
            : "Oil/fat liquid density (0.92 g/ml)",
      };
    }
    return null;
  }

  if (u === "liter") {
    if (isJuiceCode) {
      return { grams: qty * 1000, source: "Indian Juice Dataset (1 liter = 1000 ml)" };
    }
    if (["K", "E", "L", "V"].includes(cat)) {
      return { grams: qty * 1000, source: `SI liquid liter=1000g (${cat})` };
    }
    if (LIQUID_BEVERAGE_PATTERN.test(textToInspect)) {
      const density = OIL_LIQUID_PATTERN.test(textToInspect) ? 0.92 : 1;
      return {
        grams: qty * 1000 * density,
        source:
          density === 1
            ? "SI beverage/juice liter=1000g"
            : "SI oil/fat liter=920g",
      };
    }
    return null;
  }

  if (rawU === "sprig" && ["G", "U", "C", "A"].includes(cat)) {
    return { grams: qty * 2, source: `INDB.do sprig=2g (${cat})` };
  }
  if (rawU === "pinch") {
    return { grams: 0.125 * qty, source: "INDB.do pinch=0.125g" };
  }
  if (rawU === "small" && cat === "G") {
    return { grams: qty * 2, source: "INDB.do small spice=2g" };
  }
  if (fname === "fenugreek leaves") {
    return { grams: qty * 2, source: "INDB.do fenugreek leaves=2g" };
  }

  if (u === "piece") {
    for (const pw of COMMON_PIECE_WEIGHTS) {
      if (pw.pattern.test(textToInspect)) {
        return { grams: qty * pw.grams, source: pw.source };
      }
    }
  }

  return null;
}

function sumNutrients(entries) {
  const result = {};
  const unknownNutrients = [];
  for (const key of INDB_NUTRIENT_KEYS) {
    let sum = 0;
    let knownCount = 0;
    let missingCount = 0;
    for (const item of entries) {
      const v = item.nutrients?.[key];
      if (v === null || v === undefined) {
        missingCount += 1;
      } else {
        sum += (v * item.weightGrams) / 100;
        knownCount += 1;
      }
    }
    if (knownCount === 0) {
      result[key] = null;
      unknownNutrients.push(key);
    } else {
      result[key] = Math.round(sum * 10000) / 10000;
      if (missingCount > 0) unknownNutrients.push(key);
    }
  }
  return { values: result, unknownNutrients };
}

function applyRetentionToFoodNutrients(foodNutrients, retentionFactorCode, factorByCode) {
  const factorDoc = retentionFactorCode ? factorByCode.get(String(retentionFactorCode)) : null;
  const adjusted = {};
  for (const key of INDB_NUTRIENT_KEYS) {
    const val = foodNutrients?.[key];
    if (val === null || val === undefined) {
      adjusted[key] = null;
      continue;
    }
    const rf = factorDoc?.retentionFactors?.[key];
    adjusted[key] = rf !== undefined ? val * rf : val;
  }
  return adjusted;
}

function divideNutrition(nutrientsMap, divisor) {
  if (!divisor || divisor <= 0) return null;
  const out = {};
  for (const key of INDB_NUTRIENT_KEYS) {
    const v = nutrientsMap[key];
    out[key] = v === null || v === undefined ? null : Math.round((v / divisor) * 100) / 100;
  }
  return out;
}

function splitJuiceAliases(raw) {
  return [
    ...new Set(
      String(raw || "")
        .split(/[;,]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

function buildUnicodeSearchTokens(...parts) {
  const raw = parts
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ");
  return [...new Set(raw.split(/\s+/).filter((t) => t.length >= 2))].slice(0, 60);
}

/**
 * Parse the Tamil + Tanglish Indian juice spreadsheets:
 * - indian_juice_dataset_tamil_tanglish_with_nutrition.xlsx (approximate values per 100 ml prepared drink)
 * - indian_juice_dataset_tamil_tanglish_autocomplete.xlsx (search aliases)
 */
export async function parseJuiceDatasets(indbDir = DEFAULT_INDB_DIR) {
  const nutritionFile = path.join(
    indbDir,
    "indian_juice_dataset_tamil_tanglish_with_nutrition.xlsx",
  );
  const autoFile = path.join(
    indbDir,
    "indian_juice_dataset_tamil_tanglish_autocomplete.xlsx",
  );

  const byKey = new Map();
  const orderedKeys = [];
  const now = new Date().toISOString();

  const upsertRow = (rawName, rawAliases, nutrition = null) => {
    const name = cleanStr(rawName);
    if (!name) return;
    const key = name.toLowerCase();
    const aliases = splitJuiceAliases(rawAliases);
    if (!byKey.has(key)) {
      orderedKeys.push(key);
      byKey.set(key, {
        name,
        aliasSet: new Set(aliases),
        nutrition,
      });
    } else {
      const existing = byKey.get(key);
      aliases.forEach((a) => existing.aliasSet.add(a));
      if (nutrition) existing.nutrition = nutrition;
    }
  };

  if (existsSync(nutritionFile)) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(nutritionFile);
    const ws = wb.worksheets[0];
    const h = readHeaderMap(ws);
    const get = (row, colName) => {
      const col = h.get(colName);
      return col ? unwrapCell(row.getCell(col)) : null;
    };
    const toNum = (v) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };

    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const name = get(row, "juice_name");
      if (!name) continue;
      const aliases = get(row, "search_aliases") || "";
      upsertRow(name, aliases, {
        calories: toNum(get(row, "calories_kcal_per_100ml")),
        protein: toNum(get(row, "protein_g_per_100ml")),
        carbs: toNum(get(row, "carbs_g_per_100ml")),
        fat: toNum(get(row, "fat_g_per_100ml")),
        fiber: toNum(get(row, "fiber_g_per_100ml")),
      });
    }
  }

  if (existsSync(autoFile)) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(autoFile);
    const ws = wb.worksheets[0];
    const h = readHeaderMap(ws);
    const get = (row, colName) => {
      const col = h.get(colName);
      return col ? unwrapCell(row.getCell(col)) : null;
    };

    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const name = get(row, "juice_name");
      if (!name) continue;
      const aliases = get(row, "search_aliases") || "";
      upsertRow(name, aliases, null);
    }
  }

  const juices = [];
  orderedKeys.forEach((key, idx) => {
    const entry = byKey.get(key);
    const codeNum = String(idx + 1).padStart(3, "0");
    const foodCode = `J${codeNum}`;
    const foodId = `juice_${codeNum}`;
    const aliases = [...entry.aliasSet];

    const nutrients = {};
    for (const nk of INDB_NUTRIENT_KEYS) {
      nutrients[nk] = null;
    }
    if (entry.nutrition) {
      nutrients.energy_kcal = entry.nutrition.calories;
      nutrients.protein_g = entry.nutrition.protein;
      nutrients.carb_g = entry.nutrition.carbs;
      nutrients.fat_g = entry.nutrition.fat;
      nutrients.fibre_g = entry.nutrition.fiber;
    }

    juices.push({
      id: foodId,
      foodId,
      foodCode,
      originalFoodCode: foodCode,
      foodName: entry.name,
      name: entry.name,
      category: "Juices & Drinks",
      subCategory: "Indian Juice & Wellness Drinks",
      scientificName: null,
      referenceBasis: "per 100ml",
      searchAliases: aliases,
      searchTokens: buildUnicodeSearchTokens(foodCode, entry.name, ...aliases),
      nutrients,
      nutrientUnits: INDB_NUTRIENT_UNITS,
      retentionFactorCode: null,
      calories: nutrients.energy_kcal,
      protein: nutrients.protein_g,
      carbs: nutrients.carb_g,
      fat: nutrients.fat_g,
      fiber: nutrients.fibre_g,
      source: {
        dataset: "INDIAN_JUICE_DATASET",
        primary: "indian_juice_dataset_tamil_tanglish_with_nutrition",
        file: "indian_juice_dataset_tamil_tanglish_with_nutrition.xlsx",
        note: "Approximate values per 100 ml prepared drink (verify clinic recipes if modified)",
      },
      createdAt: now,
      updatedAt: now,
    });
  });

  return juices;
}

export async function parseAllIndbDatasets(indbDir = DEFAULT_INDB_DIR) {
  const [ninFoods, ukFoods, usFoods, factors, units, juices] = await Promise.all([
    parseFctSheet(path.join(indbDir, "NIN_fct.xlsx"), "ifct"),
    parseFctSheet(path.join(indbDir, "UK_fct.xlsx"), "ukfct"),
    parseFctSheet(path.join(indbDir, "US_fct.xlsx"), "usda"),
    parseNutrientFactors(path.join(indbDir, "USDA_nrf.xlsx")),
    parseUnits(path.join(indbDir, "Units.xlsx")),
    parseJuiceDatasets(indbDir),
  ]);

  // Merge FCT tables without duplicate foodCode (priority: NIN > UK > US)
  const foodByCode = new Map();
  const duplicateFoodCodes = [];
  for (const f of [...ninFoods, ...ukFoods, ...usFoods]) {
    if (foodByCode.has(f.foodCode)) {
      duplicateFoodCodes.push(f.foodCode);
      continue;
    }
    foodByCode.set(f.foodCode, f);
  }
  const foods = Array.from(foodByCode.values());
  const factorByCode = new Map(factors.map((f) => [f.retentionCode, f]));

  // Parse recipes_names.xlsx
  const wbNames = new ExcelJS.Workbook();
  await wbNames.xlsx.readFile(path.join(indbDir, "recipes_names.xlsx"));
  const wsNames = wbNames.worksheets[0];
  const hNames = readHeaderMap(wsNames);
  const nameByRecipe = new Map();
  for (let r = 2; r <= wsNames.rowCount; r++) {
    const row = wsNames.getRow(r);
    const rc = cleanStr(unwrapCell(row.getCell(hNames.get("recipe_code"))));
    if (!rc) continue;
    nameByRecipe.set(rc, {
      recipeCodeOrg: cleanStr(unwrapCell(row.getCell(hNames.get("recipe_code_org")))) || null,
      recipeName: cleanStr(unwrapCell(row.getCell(hNames.get("recipe_name")))),
      originalName: cleanStr(unwrapCell(row.getCell(hNames.get("recipe_name_org")))) || null,
      primarySource: cleanStr(unwrapCell(row.getCell(hNames.get("primarysource")))) || "INDB",
    });
  }

  // Parse recipes_servingsize.xlsx
  const wbServ = new ExcelJS.Workbook();
  await wbServ.xlsx.readFile(path.join(indbDir, "recipes_servingsize.xlsx"));
  const wsServ = wbServ.worksheets[0];
  const hServ = readHeaderMap(wsServ);
  const servByRecipe = new Map();
  for (let r = 2; r <= wsServ.rowCount; r++) {
    const row = wsServ.getRow(r);
    const rc = cleanStr(unwrapCell(row.getCell(hServ.get("recipe_code"))));
    if (!rc) continue;
    const rawNum = unwrapCell(row.getCell(hServ.get("no_of_servings")));
    const rawSize = unwrapCell(row.getCell(hServ.get("size_of_servings")));
    const nServ = rawNum !== null && rawNum !== "" && Number.isFinite(Number(rawNum)) ? Number(rawNum) : null;
    const sSize = rawSize !== null && rawSize !== "" && Number.isFinite(Number(rawSize)) ? Number(rawSize) : null;
    const sUnit = cleanStr(unwrapCell(row.getCell(hServ.get("servings_unit")))) || null;
    servByRecipe.set(rc, {
      numberOfServings: nServ,
      servingSize: sSize !== null || sUnit ? { value: sSize, unit: sUnit } : null,
    });
  }

  // Parse recipes.xlsx
  const wbRec = new ExcelJS.Workbook();
  await wbRec.xlsx.readFile(path.join(indbDir, "recipes.xlsx"));
  const wsRec = wbRec.worksheets[0];
  const hRec = readHeaderMap(wsRec);
  const rawIngredientsByRecipe = new Map();
  let droppedMissingFoodCodeCount = 0;

  for (let r = 2; r <= wsRec.rowCount; r++) {
    const row = wsRec.getRow(r);
    const rc = cleanStr(unwrapCell(row.getCell(hRec.get("recipe_code"))));
    if (!rc) continue;
    const fc = cleanStr(unwrapCell(row.getCell(hRec.get("food_code"))));
    if (!fc) {
      droppedMissingFoodCodeCount += 1;
      continue;
    }
    const amtRaw = unwrapCell(row.getCell(hRec.get("amount")));
    const amt = amtRaw !== null && amtRaw !== "" && Number.isFinite(Number(amtRaw)) ? Number(amtRaw) : null;
    const unit = cleanStr(unwrapCell(row.getCell(hRec.get("unit"))));
    const foodName = cleanStr(unwrapCell(row.getCell(hRec.get("food_name"))));
    const ingOrg = cleanStr(unwrapCell(row.getCell(hRec.get("ingredient_name_org"))));
    const conv = amt !== null ? convertIngredientToGrams(amt, unit, fc, foodName, units) : null;

    if (!rawIngredientsByRecipe.has(rc)) rawIngredientsByRecipe.set(rc, []);
    rawIngredientsByRecipe.get(rc).push({
      foodId: `indb_${fc}`,
      foodCode: fc,
      foodName,
      ingredientNameOrg: ingOrg || null,
      amount: amt,
      unit: unit || null,
      weightGrams: conv ? Math.round(conv.grams * 10000) / 10000 : null,
      unitConversionSource: conv ? conv.source : null,
    });
  }

  const now = new Date().toISOString();
  const recipes = [];
  for (const [rc, meta] of nameByRecipe.entries()) {
    const ingredients = rawIngredientsByRecipe.get(rc) || [];
    const serv = servByRecipe.get(rc) || { numberOfServings: null, servingSize: null };

    const validEntriesRaw = [];
    const validEntriesCooked = [];
    const ingredientWeights = {};
    let totalRawWeightGrams = 0;

    for (const ing of ingredients) {
      const f = foodByCode.get(ing.foodCode);
      if (ing.weightGrams != null) {
        totalRawWeightGrams += ing.weightGrams;
        ingredientWeights[ing.foodCode] =
          (ingredientWeights[ing.foodCode] || 0) + ing.weightGrams;
        if (f) {
          validEntriesRaw.push({
            weightGrams: ing.weightGrams,
            nutrients: f.nutrients,
          });
          validEntriesCooked.push({
            weightGrams: ing.weightGrams,
            nutrients: applyRetentionToFoodNutrients(
              f.nutrients,
              f.retentionFactorCode,
              factorByCode,
            ),
          });
        }
      }
    }

    const rawTotals = sumNutrients(validEntriesRaw);
    const cookedTotals = sumNutrients(validEntriesCooked);
    const factor100 = totalRawWeightGrams > 0 ? totalRawWeightGrams / 100 : null;
    const nutritionPer100g = factor100 ? divideNutrition(rawTotals.values, factor100) : null;
    const cookedNutritionPer100g = factor100 ? divideNutrition(cookedTotals.values, factor100) : null;
    const nutritionPerServing = serv.numberOfServings
      ? divideNutrition(rawTotals.values, serv.numberOfServings)
      : null;
    const cookedNutritionPerServing = serv.numberOfServings
      ? divideNutrition(cookedTotals.values, serv.numberOfServings)
      : null;

    recipes.push({
      id: `indb_${rc}`,
      recipeId: `indb_${rc}`,
      recipeCode: rc,
      originalRecipeCode: meta.recipeCodeOrg,
      recipeName: meta.recipeName || meta.originalName || rc,
      originalName: meta.originalName,
      ingredients,
      ingredientWeights,
      totalRawWeightGrams: Math.round(totalRawWeightGrams * 100) / 100,
      servingSize: serv.servingSize,
      numberOfServings: serv.numberOfServings,
      totalNutrition: rawTotals.values,
      cookedTotalNutrition: cookedTotals.values,
      nutritionPer100g,
      cookedNutritionPer100g,
      nutritionPerServing,
      cookedNutritionPerServing,
      unknownNutrients: rawTotals.unknownNutrients,
      preparationMethod: rc.startsWith("ASC")
        ? "Art & Science of Cooking standardized recipe"
        : rc.startsWith("BFP")
          ? "Basic Food Preparation standardized recipe"
          : "Open Source Indian Recipe",
      calories: nutritionPer100g?.energy_kcal ?? null,
      protein: nutritionPer100g?.protein_g ?? null,
      carbs: nutritionPer100g?.carb_g ?? null,
      fat: nutritionPer100g?.fat_g ?? null,
      fiber: nutritionPer100g?.fibre_g ?? null,
      searchTokens: buildSearchTokens(rc, meta.recipeName, meta.originalName),
      source: {
        dataset: "INDB",
        primary: meta.primarySource,
      },
      createdAt: now,
      updatedAt: now,
    });
  }

  return {
    foods,
    juices,
    recipes,
    units,
    nutrientFactors: factors,
    stats: {
      ninCount: ninFoods.length,
      ukCount: ukFoods.length,
      usCount: usFoods.length,
      totalFoods: foods.length,
      totalJuices: juices.length,
      duplicateFoodCodes,
      totalRecipes: recipes.length,
      totalUnits: units.length,
      totalNutrientFactors: factors.length,
      droppedMissingFoodCodeCount,
    },
  };
}
