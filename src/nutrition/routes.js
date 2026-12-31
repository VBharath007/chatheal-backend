import { Router } from "express";
import { z } from "zod";
import { COLLECTIONS, store } from "../repositories/portal.repository.js";
import { ensure } from "../shared/errors.js";
import {
  calculateCustomRecipe,
  calculateSingleFood,
  getIndbFoodById,
  getIndbRecipeById,
  getIndbRetentionFactors,
  getIndbUnits,
  listFoodCategories,
  resolveMealTextNutrition,
  searchIndbFoods,
  searchIndbJuices,
  searchIndbRecipes,
} from "./nutritionEngine.js";

export const nutritionRoutes = Router();

nutritionRoutes.get("/categories", async (_req, res, next) => {
  try {
    const categories = await listFoodCategories();
    res.json({ categories });
  } catch (err) {
    next(err);
  }
});

nutritionRoutes.get("/foods", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").slice(0, 120);
    const category = String(req.query.category || "").slice(0, 100);
    const limit = Number(req.query.limit || 25);
    const cursor = req.query.cursor ? String(req.query.cursor) : null;
    const result = await searchIndbFoods({ q, category, limit, cursor });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

nutritionRoutes.get("/juices", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").slice(0, 120);
    const limit = Number(req.query.limit || 25);
    const cursor = req.query.cursor ? String(req.query.cursor) : null;
    const result = await searchIndbJuices({ q, limit, cursor });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

nutritionRoutes.get("/foods/:id", async (req, res, next) => {
  try {
    const food =
      (await getIndbFoodById(req.params.id)) ||
      (await store.get(COLLECTIONS.FOODS, req.params.id));
    ensure(food, 404, "Food not found");
    res.json(food);
  } catch (err) {
    next(err);
  }
});

nutritionRoutes.get("/recipes", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").slice(0, 120);
    const limit = Number(req.query.limit || 25);
    const cursor = req.query.cursor ? String(req.query.cursor) : null;
    const result = await searchIndbRecipes({ q, limit, cursor });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

nutritionRoutes.get("/recipes/:id", async (req, res, next) => {
  try {
    const recipe =
      (await getIndbRecipeById(req.params.id)) ||
      (await store.get(COLLECTIONS.RECIPES, req.params.id));
    ensure(recipe, 404, "Recipe not found");
    res.json(recipe);
  } catch (err) {
    next(err);
  }
});

nutritionRoutes.post("/recipes", async (req, res, next) => {
  try {
    const schema = z.object({
      recipeId: z.string().min(1).max(100),
      recipeCode: z.string().min(1).max(60),
      recipeName: z.string().min(1).max(200),
      ingredients: z.array(z.any()).min(1).max(200),
      numberOfServings: z.number().positive().nullable().optional(),
      servingSize: z.any().optional(),
    });
    const body = schema.parse(req.body);
    const calc = await calculateCustomRecipe({
      recipeName: body.recipeName,
      ingredients: body.ingredients,
      numberOfServings: body.numberOfServings || 1,
      applyRetention: true,
    });
    const now = new Date().toISOString();
    const doc = {
      ...body,
      id: body.recipeId,
      totalRawWeightGrams: calc.totalRawWeightGrams,
      totalNutrition: calc.totalRawNutrition,
      cookedTotalNutrition: calc.totalCookedNutrition,
      nutritionPer100g: calc.nutritionPer100gRaw,
      cookedNutritionPer100g: calc.nutritionPer100gCooked,
      nutritionPerServing: calc.nutritionPerServingRaw,
      cookedNutritionPerServing: calc.nutritionPerServingCooked,
      unknownNutrients: calc.unknownNutrients,
      updatedAt: now,
      createdAt: now,
    };
    await store.set(COLLECTIONS.RECIPES, body.recipeId, doc);
    res.status(201).json(doc);
  } catch (err) {
    next(err);
  }
});

nutritionRoutes.get("/units", async (_req, res, next) => {
  try {
    const items = await getIndbUnits();
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

nutritionRoutes.get("/retention-factors", async (_req, res, next) => {
  try {
    const items = await getIndbRetentionFactors();
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

nutritionRoutes.post("/calculate/food", async (req, res, next) => {
  try {
    const schema = z.object({
      foodIdOrCode: z.string().min(1).max(100),
      amount: z.number().positive().max(100000),
      unit: z.string().min(1).max(30).default("g"),
      applyRetention: z.boolean().default(false),
      retentionCode: z.string().nullable().optional(),
    });
    const body = schema.parse(req.body);
    const result = await calculateSingleFood(body);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

nutritionRoutes.post("/calculate/recipe", async (req, res, next) => {
  try {
    const schema = z.object({
      recipeName: z.string().max(200).optional(),
      numberOfServings: z.number().positive().max(1000).default(1),
      cookedWeightGrams: z.number().positive().max(100000).nullable().optional(),
      applyRetention: z.boolean().default(false),
      ingredients: z
        .array(
          z.object({
            foodId: z.string().optional(),
            foodCode: z.string().optional(),
            foodName: z.string().min(1).max(300),
            amount: z.number().positive().max(100000),
            unit: z.string().min(1).max(30).default("g"),
            retentionFactorCode: z.string().nullable().optional(),
          }),
        )
        .min(1)
        .max(100),
    });
    const body = schema.parse(req.body);
    const result = await calculateCustomRecipe(body);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

nutritionRoutes.post("/resolve-meal", async (req, res, next) => {
  try {
    const schema = z.object({
      foodText: z.string().min(1).max(1000),
      quantity: z.number().positive().max(100000).nullable().optional(),
      unit: z.string().max(30).default("g"),
    });
    const body = schema.parse(req.body);
    const result = await resolveMealTextNutrition(
      body.foodText,
      body.quantity ?? null,
      body.unit,
    );
    res.json({ matched: Boolean(result), nutrition: result });
  } catch (err) {
    next(err);
  }
});
