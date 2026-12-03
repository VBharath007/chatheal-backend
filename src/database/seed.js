import { readFileSync } from "node:fs";
import { COLLECTIONS, store } from "../repositories/portal.repository.js";
import { hashPassword } from "../shared/password.js";
import { ensureBuiltInDietCategories } from "../diet/categories.js";

const password = process.env.SEED_PASSWORD;
if (!password || password.length < 12)
  throw new Error(
    "Set SEED_PASSWORD with at least 12 characters before seeding.",
  );

const sample = JSON.parse(
  readFileSync(new URL("./sample-data.json", import.meta.url), "utf8"),
);

for (const [id, name, email, role] of [
  ["coach", "Sujitha C.", "sujitha@gmail.com", "admin"],
  ["client", "Bharath", "client@chatheal.local", "client"],
  ["client2", "Priya Sharma", "priya@chatheal.local", "client"],
]) {
  if (!(await store.get(COLLECTIONS.USERS, id))) {
    await store.set(COLLECTIONS.USERS, id, {
      id,
      name,
      email,
      password: hashPassword(password),
      role,
      goal: 2000,
      active: 1,
      enrolled: 1,
    });
  }
}

for (const c of sample.content) {
  if (!(await store.get(COLLECTIONS.LIBRARY, c.id))) {
    await store.set(COLLECTIONS.LIBRARY, c.id, {
      id: c.id,
      title: c.title,
      category: c.category,
      description: c.description,
      ingredients: c.ingredients || "",
      instructions: c.instructions || "",
      duration: c.duration || 10,
      calories: c.calories || 0,
      image: c.image,
      video_url: c.video_url || "",
      published: c.published ?? 1,
      ritual_label: c.ritual_label || "",
    });
  }
}

for (const f of sample.foods) {
  if (!(await store.get(COLLECTIONS.FOODS, f.id))) {
    await store.set(COLLECTIONS.FOODS, f.id, {
      id: f.id,
      name: f.name,
      calories: f.calories,
      protein: f.protein,
      carbs: f.carbs,
      fat: f.fat,
      source: f.source || "Illustrative seed",
    });
  }
}

await ensureBuiltInDietCategories();
console.log("Firestore seed complete");
process.exit(0);
