import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(__dirname, "nutriscan_worker.py");
const DEFAULT_ROOT = path.resolve(__dirname, "..", "..", "..", "NutriScan-main");
const CATALOG_PATH = path.join(__dirname, "indian-foods.json");

const FOOD_CATALOG = fs.existsSync(CATALOG_PATH)
  ? JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"))
  : { foods: [], aliases: {} };

const FOODS_BY_NAME = new Map(
  (FOOD_CATALOG.foods || []).map((f) => [f.name.toLowerCase(), f]),
);

function findCatalogFood(rawTerm) {
  const token = String(rawTerm || "").trim().toLowerCase();
  if (!token) return null;
  const canonical = FOOD_CATALOG.aliases?.[token] || token;
  if (FOODS_BY_NAME.has(canonical)) return FOODS_BY_NAME.get(canonical);
  if (FOODS_BY_NAME.has(token)) return FOODS_BY_NAME.get(token);

  for (const [alias, target] of Object.entries(FOOD_CATALOG.aliases || {})) {
    if (token.includes(alias) || alias.includes(token)) {
      if (FOODS_BY_NAME.has(target)) return FOODS_BY_NAME.get(target);
    }
  }
  let best = null;
  let bestLen = 0;
  for (const f of FOOD_CATALOG.foods || []) {
    const key = f.name.toLowerCase();
    if (key === token) return f;
    if (key.includes(token) || token.includes(key)) {
      if (key.length > bestLen) {
        best = f;
        bestLen = key.length;
      }
    }
  }
  return best;
}

export function lookupFoodInCatalog(query) {
  const parts = String(query || "")
    .split(/[,+&]+|\band\b/i)
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return null;

  const matched = [];
  const seen = new Set();
  let portionGrams = 0;
  let calories = 0;
  let protein = 0;
  let carbs = 0;
  let fat = 0;
  let fiber = 0;

  for (const part of parts) {
    const item = findCatalogFood(part);
    if (!item) continue;
    portionGrams += Number(item.servingG) || 150;
    calories += Number(item.calories) || 0;
    protein += Number(item.protein) || 0;
    carbs += Number(item.carbs) || 0;
    fat += Number(item.fat) || 0;
    fiber += Number(item.fiber) || 0;
    if (!seen.has(item.name)) {
      seen.add(item.name);
      matched.push(item.name);
    }
  }

  if (!matched.length) return null;
  return {
    isFood: true,
    foodName: matched.join(", "),
    portionGrams: Math.round(portionGrams * 10) / 10,
    calories: Math.round(calories * 10) / 10,
    protein: Math.round(protein * 10) / 10,
    carbs: Math.round(carbs * 10) / 10,
    fat: Math.round(fat * 10) / 10,
    fiber: Math.round(fiber * 10) / 10,
    confidence: 0.85,
    assumptions: [`Matched standard serving from NutriScan nutrition database (${matched.join(", ")}).`],
  };
}

export function isNutriScanAvailable() {
  const nutriRoot = process.env.NUTRISCAN_ROOT || DEFAULT_ROOT;
  return fs.existsSync(nutriRoot);
}

function resolvePythonBin(nutriRoot) {
  if (process.env.NUTRISCAN_PYTHON) return process.env.NUTRISCAN_PYTHON;
  const winVenv = path.join(nutriRoot, ".venv", "Scripts", "python.exe");
  if (fs.existsSync(winVenv)) return winVenv;
  const nixVenv = path.join(nutriRoot, ".venv", "bin", "python");
  if (fs.existsSync(nixVenv)) return nixVenv;
  return process.platform === "win32" ? "python" : "python3";
}

let worker = null;
let readyPromise = null;
const pending = new Map();

function resetWorker(err) {
  for (const [, entry] of pending) {
    clearTimeout(entry.timer);
    entry.reject(err || new Error("NutriScan worker stopped unexpectedly."));
  }
  pending.clear();
  worker = null;
  readyPromise = null;
}

function ensureWorker() {
  if (worker && readyPromise) return readyPromise;

  const nutriRoot = process.env.NUTRISCAN_ROOT || DEFAULT_ROOT;
  if (!fs.existsSync(nutriRoot)) {
    return Promise.reject(
      new Error(`NutriScan directory not found at ${nutriRoot}`),
    );
  }

  const pythonBin = resolvePythonBin(nutriRoot);
  const child = spawn(pythonBin, ["-u", WORKER_SCRIPT], {
    cwd: nutriRoot,
    env: { ...process.env, NUTRISCAN_ROOT: nutriRoot },
    stdio: ["pipe", "pipe", "pipe"],
  });
  worker = child;

  readyPromise = new Promise((resolve, reject) => {
    const startupTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      const err = new Error("NutriScan model startup timed out.");
      resetWorker(err);
      reject(err);
    }, 45000);

    let settled = false;
    const rl = readline.createInterface({ input: child.stdout });

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (msg.ready) {
        if (!settled) {
          settled = true;
          clearTimeout(startupTimer);
          resolve();
        }
        return;
      }

      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.data);
        else entry.reject(new Error(msg.error || "NutriScan failed."));
      }
    });

    let stderrTail = "";
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-800);
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(startupTimer);
        reject(err);
      }
      resetWorker(err);
    });

    child.on("exit", (code) => {
      const err = new Error(
        `NutriScan worker exited (code ${code})${stderrTail ? ": " + stderrTail.trim() : ""}`,
      );
      if (!settled) {
        settled = true;
        clearTimeout(startupTimer);
        reject(err);
      }
      resetWorker(err);
    });
  });

  return readyPromise;
}

async function sendWorkerRequest(payload) {
  await ensureWorker();
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("NutriScan analysis timed out."));
    }, 30000);

    pending.set(id, { resolve, reject, timer });
    worker.stdin.write(JSON.stringify({ id, ...payload }) + "\n", (err) => {
      if (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

export function scanFoodWithNutriScan(image) {
  return sendWorkerRequest({ image });
}

export async function lookupFoodWithNutriScan(query) {
  const catalogMatch = lookupFoodInCatalog(query);
  if (catalogMatch) return catalogMatch;

  if (process.env.GEMINI_API_KEY) {
    try {
      const model = process.env.GEMINI_VISION_MODEL || "gemini-2.5-flash";
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  {
                    text: `Estimate standard 1-serving nutrition for this dish or food query: "${query}". Reply ONLY with JSON matching {"isFood":boolean,"foodName":string,"portionGrams":number,"calories":number,"protein":number,"carbs":number,"fat":number,"fiber":number,"confidence":number,"assumptions":string[]}`,
                  },
                ],
              },
            ],
            generationConfig: {
              thinkingConfig: { thinkingBudget: 0 },
              responseMimeType: "application/json",
            },
          }),
        },
      );
      if (res.ok) {
        const json = await res.json().catch(() => ({}));
        const raw = (json?.candidates?.[0]?.content?.parts || [])
          .filter((p) => p?.text && !p?.thought)
          .map((p) => p.text)
          .join("\n")
          .replace(/^```(?:json)?\s*|\s*```$/gi, "")
          .trim();
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.isFood !== false) return parsed;
        }
      }
    } catch {}
  }

  if (isNutriScanAvailable()) {
    return sendWorkerRequest({ action: "lookup", query });
  }
  return { isFood: false };
}
