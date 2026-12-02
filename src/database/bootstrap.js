import { constants, copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { config } from "../configuration/index.js";

/**
 * Ensures the SQLite directory exists and copies the baseline seed DB
 * to a newly mounted persistent volume ONLY when the target file does not exist yet.
 * Never overwrites an existing database.
 */
export function ensureDatabaseStorage() {
  if (!config.database || config.database === ":memory:") return;
  mkdirSync(path.dirname(config.database), { recursive: true });

  const isTest =
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.env.NODE_ENV === "test" ||
    process.env.SKIP_SEED_COPY === "1";
  if (isTest || !config.isPersistentStorage) return;

  const targetResolved = path.resolve(config.database);
  if (
    targetResolved !== config.seedDatabase &&
    !existsSync(targetResolved) &&
    existsSync(config.seedDatabase)
  ) {
    try {
      copyFileSync(
        config.seedDatabase,
        targetResolved,
        constants.COPYFILE_EXCL,
      );
      console.log(
        `[DB] Initialized persistent SQLite database at ${targetResolved}`,
      );
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
}
