import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(__dirname, "nutriscan_worker.py");
const DEFAULT_ROOT = path.resolve(__dirname, "..", "..", "..", "NutriScan-main");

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

export function lookupFoodWithNutriScan(query) {
  return sendWorkerRequest({ action: "lookup", query });
}
