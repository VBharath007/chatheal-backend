import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { repo } from "../repositories/portal.repository.js";
import { hashPassword } from "../shared/password.js";
const password = process.env.SEED_PASSWORD;
if (!password || password.length < 12)
  throw new Error(
    "Set SEED_PASSWORD with at least 12 characters before seeding.",
  );
const sample = JSON.parse(
  readFileSync(new URL("./sample-data.json", import.meta.url), "utf8"),
);
repo.transaction(() => {
  for (const [id, name, email, role] of [
    ["coach", "Dr. Ananya Rao", "coach@chatheal.local", "admin"],
    ["client", "Bharath", "client@chatheal.local", "client"],
    ["client2", "Priya Sharma", "priya@chatheal.local", "client"],
  ])
    repo.run(
      "INSERT OR IGNORE INTO users(id,name,email,password,role,goal) VALUES (?,?,?,?,?,?)",
      id,
      name,
      email,
      hashPassword(password),
      role,
      2000,
    );
  for (const c of sample.content)
    repo.run(
      "INSERT OR IGNORE INTO content VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      c.id,
      c.title,
      c.category,
      c.description,
      c.ingredients,
      c.instructions,
      c.duration,
      c.calories,
      c.image,
      c.video_url,
      c.published,
    );
  for (const f of sample.foods)
    repo.run(
      "INSERT OR IGNORE INTO foods VALUES (?,?,?,?,?,?,?)",
      f.id,
      f.name,
      f.calories,
      f.protein,
      f.carbs,
      f.fat,
      f.source,
    );
  for (let day = 1; day <= 7; day++) {
    for (const hour of [10, 14, 16]) {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + day);
      d.setUTCHours(hour, 0, 0, 0);
      repo.run(
        "INSERT OR IGNORE INTO slots VALUES (?,?,?)",
        "slot-" + d.toISOString(),
        d.toISOString(),
        30,
      );
    }
  }
  for (let day = 0; day < 7; day++) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - day);
    const date = d.toISOString().slice(0, 10);
    for (const [food, grams, meal] of [
      ["0", 180, "Breakfast"],
      ["2", 200, "Lunch"],
      ["3", 150, "Lunch"],
      ["4", 100, "Snack"],
    ])
      repo.run(
        "INSERT OR IGNORE INTO food_logs VALUES (?,?,?,?,?,?)",
        "seed-" + day + "-" + food,
        "client",
        food,
        date,
        meal,
        grams + day * 10,
      );
  }
});
console.log(
  "Seed complete. Coach: coach@chatheal.local | Client: client@chatheal.local. Use your SEED_PASSWORD.",
);
