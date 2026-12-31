import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "indb-test-"));
process.env.DATABASE_PATH = join(temp, "indb.sqlite");

const { app } = await import("../src/app.js");
const { COLLECTIONS, store } = await import("../src/repositories/portal.repository.js");
const { hashPassword } = await import("../src/shared/password.js");
const { todayIST } = await import("../src/diet/routes.js");
const {
  calculateCustomRecipe,
  calculateSingleFood,
  getIndbFoodById,
  getIndbRecipeById,
  getIndbRetentionFactors,
  getIndbUnits,
  resolveMealTextNutrition,
  searchIndbFoods,
} = await import("../src/nutrition/nutritionEngine.js");
const { convertIngredientToGrams } = await import("../src/nutrition/indbParser.js");

let server;
let base;
let cookies = {};

const today = todayIST();
const dt = new Date(today + "T00:00:00Z");
const dayIdx = (dt.getUTCDay() + 6) % 7;
dt.setUTCDate(dt.getUTCDate() - dayIdx);
const week = dt.toISOString().slice(0, 10);

async function reqJson(path, method = "GET", body, who = "coach") {
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(cookies[who] ? { cookie: cookies[who] } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  for (const id of ["coach", "alice"]) {
    await store.set(COLLECTIONS.USERS, id, {
      id,
      name: id === "coach" ? "Coach Sujitha" : "Alice",
      email: `${id}@indb-test.local`,
      password: hashPassword("TestingPassword123!"),
      role: id === "coach" ? "admin" : "client",
      goal: 2000,
      active: 1,
      enrolled: 1,
    });
  }
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = "http://127.0.0.1:" + server.address().port + "/api";

  for (const id of ["coach", "alice"]) {
    const login = await fetch(base + "/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `${id}@indb-test.local`,
        password: "TestingPassword123!",
      }),
    });
    cookies[id] = login.headers.get("set-cookie").split(";")[0];
  }
});

after(async () => {
  await new Promise((r) => server.close(r));
  await store.clearTestMemory();
  rmSync(temp, { recursive: true, force: true });
});

test("1 & 11. Verified INDB food & recipe counts and exact spreadsheet nutrient fidelity", async () => {
  const allFoods = await searchIndbFoods({ limit: 100 });
  assert.equal(allFoods.total, 1095);

  const ashGourd = await getIndbFoodById("D001");
  assert.ok(ashGourd);
  assert.equal(ashGourd.foodCode, "D001");
  assert.match(ashGourd.foodName, /Ash gourd/i);
  assert.equal(ashGourd.nutrients.energy_kcal, 17.447);
  assert.equal(ashGourd.nutrients.protein_g, 0.79);
  assert.equal(ashGourd.nutrients.fibre_g, 3.37);

  const tea = await getIndbRecipeById("ASC001");
  assert.ok(tea);
  assert.equal(tea.recipeCode, "ASC001");
  assert.equal(tea.ingredients.length, 4);

  const factors = await getIndbRetentionFactors();
  assert.equal(factors.length, 270);
});

test("2. Single food nutrition calculation scales accurately for 50g, 100g, and 200g", async () => {
  const r50 = await calculateSingleFood({ foodIdOrCode: "A001", amount: 50, unit: "g" });
  const r100 = await calculateSingleFood({ foodIdOrCode: "A001", amount: 100, unit: "g" });
  const r200 = await calculateSingleFood({ foodIdOrCode: "A001", amount: 200, unit: "g" });

  assert.equal(r100.nutrients.protein_g, 14.59);
  assert.ok(Math.abs(r50.nutrients.protein_g - 7.295) < 1e-6);
  assert.ok(Math.abs(r200.nutrients.protein_g - 29.18) < 1e-6);
  assert.ok(Math.abs(r200.nutrients.energy_kcal - r100.nutrients.energy_kcal * 2) < 1e-6);
});

test("3, 4, 5, 6, 7. Multi-ingredient recipe calculation, servings, and weight recalculation", async () => {
  const recipe2Servings = await calculateCustomRecipe({
    recipeName: "Amaranth & Milk Porridge",
    numberOfServings: 2,
    ingredients: [
      { foodCode: "A001", foodName: "Amaranth seed, black", amount: 100, unit: "g" },
      { foodCode: "L002", foodName: "Milk, whole, Cow", amount: 200, unit: "ml" },
    ],
  });

  const a001 = await getIndbFoodById("A001");
  const l002 = await getIndbFoodById("L002");
  const expectedTotalPro = a001.nutrients.protein_g + (l002.nutrients.protein_g * 200) / 100;

  assert.equal(recipe2Servings.totalRawWeightGrams, 300);
  assert.ok(Math.abs(recipe2Servings.totalRawNutrition.protein_g - expectedTotalPro) < 1e-4);
  assert.ok(Math.abs(recipe2Servings.nutritionPerServingRaw.protein_g - expectedTotalPro / 2) < 1e-4);

  // Change serving count from 2 -> 4
  const recipe4Servings = await calculateCustomRecipe({
    recipeName: "Amaranth & Milk Porridge",
    numberOfServings: 4,
    ingredients: [
      { foodCode: "A001", foodName: "Amaranth seed, black", amount: 100, unit: "g" },
      { foodCode: "L002", foodName: "Milk, whole, Cow", amount: 200, unit: "ml" },
    ],
  });
  assert.ok(
    Math.abs(
      recipe4Servings.nutritionPerServingRaw.protein_g -
        recipe2Servings.nutritionPerServingRaw.protein_g / 2,
    ) < 1e-4,
  );

  // Change ingredient weight (100g -> 150g A001)
  const recipeHeavy = await calculateCustomRecipe({
    recipeName: "Amaranth & Milk Porridge",
    numberOfServings: 2,
    ingredients: [
      { foodCode: "A001", foodName: "Amaranth seed, black", amount: 150, unit: "g" },
      { foodCode: "L002", foodName: "Milk, whole, Cow", amount: 200, unit: "ml" },
    ],
  });
  assert.equal(recipeHeavy.totalRawWeightGrams, 350);
  assert.ok(recipeHeavy.totalRawNutrition.energy_kcal > recipe2Servings.totalRawNutrition.energy_kcal);
});

test("8. Unit conversions respect SI, INDB.do category rules, and Units.xlsx without blindly 1ml=1g", async () => {
  const units = await getIndbUnits();
  assert.equal(convertIngredientToGrams(2, "kg", "A001", "Amaranth", units).grams, 2000);
  assert.equal(convertIngredientToGrams(500, "mg", "A001", "Amaranth", units).grams, 0.5);
  assert.equal(convertIngredientToGrams(1, "liter", "K505", "Water", units).grams, 1000);

  // Sugar 1 tsp = 4.2g from Units.xlsx; Groundnut oil 1 tbsp = 14.175g from Units.xlsx; generic category T = 13.5g from INDB.do
  assert.equal(convertIngredientToGrams(2, "tsp", "I502", "Sugar, white", units).grams, 8.4);
  assert.equal(convertIngredientToGrams(1, "tbsp", "T001", "Groundnut oil", units).grams, 14.175);
  assert.equal(convertIngredientToGrams(1, "tbsp", "T999", "Unspecified cooking fat", units).grams, 13.5);
  assert.equal(convertIngredientToGrams(1, "piece", "M001", "Egg", units).grams, 50);

  // Dry solid A001 in ml must NOT assume 1 ml = 1 g
  assert.equal(convertIngredientToGrams(100, "ml", "A001", "Amaranth seed, black", units), null);

  // Fruit/vegetable juice (even category D ash gourd) in ml & liter uses aqueous density
  const juiceConv = convertIngredientToGrams(400, "ml", "D001", "Ash gourd (Benincasa hispida)", units, "White Pumkin Juice");
  assert.equal(juiceConv.grams, 400);
  const juiceRes = await resolveMealTextNutrition("White Pumkin Juice", 400, "ml");
  assert.ok(juiceRes && Math.abs(juiceRes.calories - 69.79) < 0.05);

  // Piece counts & multi-item South Indian combo (e.g. 3 piece Idli + 150 ml Sambar)
  const idliPiece = convertIngredientToGrams(3, "piece", "ASC144", "Idli", units, "Idli");
  assert.equal(idliPiece.grams, 135);
  const combo = await resolveMealTextNutrition("3 piece Idli + 150 ml Sambar", 3, "piece");
  assert.ok(combo && combo.matchedFoods.length === 2);
  assert.ok(combo.calories > 300 && combo.calories < 360);
});

test("9 & 10. Cooking retention factors apply only to supported micronutrients and preserve missing values as null", async () => {
  const egg = await getIndbFoodById("M001"); // Egg, poultry, whole, raw -> has NA for vitd2_ug, chromium_mg, vitk1_ug
  assert.ok(egg);
  const rawCalc = await calculateSingleFood({
    foodIdOrCode: "M001",
    amount: 100,
    unit: "g",
    applyRetention: false,
  });
  // Verify missing nutrient (NA) stays null, never 0
  assert.equal(rawCalc.nutrients.vitd2_ug, null);
  assert.ok(rawCalc.unknownNutrients.includes("vitd2_ug"));

  // Apply retention code 151 (Amla / Fruit) or 1 (Cheese baked: vitc 65%, vitb1 75%)
  const amla = await getIndbFoodById("E507");
  assert.ok(amla.retentionFactorCode);
  const amlaRaw = await calculateSingleFood({
    foodIdOrCode: "E507",
    amount: 100,
    unit: "g",
    applyRetention: false,
  });
  const amlaCooked = await calculateSingleFood({
    foodIdOrCode: "E507",
    amount: 100,
    unit: "g",
    applyRetention: true,
  });
  assert.equal(amlaCooked.retentionApplied, true);
  // Macronutrients untouched
  assert.equal(amlaCooked.nutrients.protein_g, amlaRaw.nutrients.protein_g);
  assert.equal(amlaCooked.nutrients.energy_kcal, amlaRaw.nutrients.energy_kcal);
  // Missing nutrients remain null even after retention
  if (amlaRaw.nutrients.vitd2_ug === null) {
    assert.equal(amlaCooked.nutrients.vitd2_ug, null);
  }
});

test("12. End-to-end User Website & Admin Panel meal flow (White Pumkin Juice 500g)", async () => {
  const cat = (await reqJson("/diet/categories", "POST", { name: "Gut Balance" })).body;
  await reqJson("/diet/members/alice", "PUT", { category_id: cat.id });

  const planRes = await reqJson("/diet/plans", "POST", {
    category_id: cat.id,
    week,
    title: "Week 1 Gut Plan",
    items: [
      {
        id: "item-pumpkin",
        day: dayIdx,
        meal: "Empty Stomach",
        food: "White Pumkin Juice",
        planned: "",
        source: "White Pumkin Juice",
      },
    ],
  });
  assert.equal(planRes.status, 200);
  await reqJson(`/diet/plans/${planRes.body.id}/publish`, "POST", {});

  // User logs "As planned", 500, g (exactly matching user screenshot)
  const reportRes = await reqJson(
    "/diet/report",
    "PUT",
    {
      date: today,
      plan_id: planRes.body.id,
      submit: true,
      entries: [
        {
          id: "item-pumpkin",
          status: "planned",
          quantity: 500,
          unit: "g",
          note: "",
        },
      ],
      extras: [],
    },
    "alice",
  );
  assert.equal(reportRes.status, 200);

  // Admin panel fetches /diet/reports and receives INDB-calculated macros for 500g Ash gourd (D001)
  const adminReports = await reqJson(`/diet/reports?date=${today}&user_id=alice`);
  assert.equal(adminReports.status, 200);
  const entry = adminReports.body[0].entries[0];
  // 500g of D001 (17.447 kcal/100g) = 87.24 kcal
  assert.ok(Math.abs(entry.calories - 87.24) < 0.1, `Expected ~87.24 kcal, got ${entry.calories}`);
  assert.ok(Math.abs(entry.protein - 3.95) < 0.05);
  assert.ok(Math.abs(entry.carbs - 14.2) < 0.05);
  assert.ok(Math.abs(entry.fiber - 16.85) < 0.05);

  // Direct API calculation endpoint check
  const calcRes = await reqJson(
    "/nutrition/calculate/food",
    "POST",
    { foodIdOrCode: "D001", amount: 500, unit: "g" },
    "alice",
  );
  assert.equal(calcRes.status, 200);
  assert.ok(Math.abs(calcRes.body.nutrients.energy_kcal - 87.235) < 0.01);
});

test("13. Tamil/Tanglish Indian juice dataset autocomplete & nutrition calculation per 100 ml", async () => {
  const allJuicesRes = await reqJson("/nutrition/juices?limit=100", "GET", undefined, "alice");
  assert.equal(allJuicesRes.status, 200);
  assert.equal(allJuicesRes.body.total, 254);

  // Tamil script search (இளநீர் -> Elaneer Juice / Tender Coconut Water)
  const tamilRes = await reqJson(
    `/nutrition/juices?q=${encodeURIComponent("இளநீர்")}&limit=5`,
    "GET",
    undefined,
    "alice",
  );
  assert.equal(tamilRes.status, 200);
  assert.ok(
    tamilRes.body.items.some(
      (i) => i.foodName === "Elaneer Juice" || i.foodName === "Tender Coconut Water",
    ),
  );

  // Tanglish search (vellai poosani -> Ash Gourd Juice)
  const tanglishRes = await reqJson(
    "/nutrition/foods?q=vellai%20poosani&limit=5",
    "GET",
    undefined,
    "alice",
  );
  assert.equal(tanglishRes.status, 200);
  assert.ok(tanglishRes.body.items.some((i) => i.foodName === "Ash Gourd Juice"));

  // Per 100 ml scaling for Aam Panna (J001: 48 kcal/100ml) -> 200 ml = 96 kcal
  const aamRes = await reqJson(
    "/nutrition/resolve-meal",
    "POST",
    { foodText: "Aam Panna", quantity: 200, unit: "ml" },
    "alice",
  );
  assert.equal(aamRes.status, 200);
  assert.equal(aamRes.body.matched, true);
  assert.equal(aamRes.body.nutrition.calories, 96);

  // Tamil query resolution directly via resolve-meal
  const ilaneerRes = await reqJson(
    "/nutrition/resolve-meal",
    "POST",
    { foodText: "இளநீர்", quantity: 400, unit: "ml" },
    "alice",
  );
  assert.equal(ilaneerRes.status, 200);
  assert.equal(ilaneerRes.body.matched, true);
  // Tender Coconut Water: 19 kcal/100ml * 400ml = 76 kcal
  assert.equal(ilaneerRes.body.nutrition.calories, 76);
});
