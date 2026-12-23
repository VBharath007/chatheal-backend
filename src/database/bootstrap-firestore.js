import { readFileSync } from "node:fs";
import { COLLECTIONS, store } from "./firestore.js";
import { hashPassword } from "../shared/password.js";
import { ensureBuiltInDietCategories } from "../diet/categories.js";

/**
 * Ensures Coach Sujitha's admin login, built-in diet categories,
 * and initial foods/library_content exist in Firestore on startup.
 */
export async function ensureFirestoreBootstrap() {
  if (!store.isLiveFirestore) return;

  try {
    const migrated = await store.get(
      COLLECTIONS.APP_MIGRATIONS,
      "coach_sujitha_v1",
    );
    if (!migrated) {
      const targetEmail = "sujitha@gmail.com";
      const targetHash = hashPassword("sujitha@chat heal");
      const users = await store.list(COLLECTIONS.USERS);
      const existingTarget = users.find(
        (u) => String(u.email || "").trim().toLowerCase() === targetEmail,
      );
      const existingCoach = users.find((u) => u.id === "coach");
      const primaryAdminId = existingTarget?.id || existingCoach?.id || "coach";

      if (existingTarget) {
        await store.update(COLLECTIONS.USERS, existingTarget.id, {
          name: "Sujitha C.",
          email: targetEmail,
          password: targetHash,
          role: "admin",
          active: 1,
          enrolled: 1,
        });
      } else if (existingCoach) {
        await store.update(COLLECTIONS.USERS, "coach", {
          name: "Sujitha C.",
          email: targetEmail,
          password: targetHash,
          role: "admin",
          active: 1,
          enrolled: 1,
        });
      } else {
        await store.set(COLLECTIONS.USERS, "coach", {
          id: "coach",
          name: "Sujitha C.",
          email: targetEmail,
          password: targetHash,
          role: "admin",
          goal: 2000,
          active: 1,
          enrolled: 1,
        });
      }

      const oldAdmins = users.filter(
        (u) =>
          u.id !== primaryAdminId &&
          u.role === "admin" &&
          (["coach@chatheal.local", "coach@example.com"].includes(
            String(u.email || "").trim().toLowerCase(),
          ) ||
            u.id === "coach-default"),
      );
      for (const old of oldAdmins) {
        await store.removeWhere(
          COLLECTIONS.SESSIONS,
          (s) => s.user_id === old.id,
        );
        await store.remove(COLLECTIONS.USERS, old.id);
      }

      await store.set(COLLECTIONS.APP_MIGRATIONS, "coach_sujitha_v1", {
        key: "coach_sujitha_v1",
        applied_at: new Date().toISOString(),
      });
    }

    await ensureBuiltInDietCategories();

    const seedDone = await store.get(
      COLLECTIONS.APP_MIGRATIONS,
      "initial_seed_v1",
    );
    if (!seedDone) {
      const [hasLibrary, hasFoods] = await Promise.all([
        store.hasAny(COLLECTIONS.LIBRARY),
        store.hasAny(COLLECTIONS.FOODS),
      ]);

      if (!hasLibrary || !hasFoods) {
        const sample = JSON.parse(
          readFileSync(new URL("./sample-data.json", import.meta.url), "utf8"),
        );
        if (!hasLibrary && Array.isArray(sample.content)) {
          for (const c of sample.content) {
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
        if (!hasFoods && Array.isArray(sample.foods)) {
          for (const f of sample.foods) {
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
      }

      await store.set(COLLECTIONS.APP_MIGRATIONS, "initial_seed_v1", {
        key: "initial_seed_v1",
        applied_at: new Date().toISOString(),
      });
    }

    console.log(
      `[DB] Connected to Firebase Firestore project: ${store.db?._settings?.projectId || "chathealproject"}`,
    );
  } catch (err) {
    console.error("[DB] Firestore bootstrap error:", err);
  }
}
