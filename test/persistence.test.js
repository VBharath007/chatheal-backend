import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const backendDir = fileURLToPath(new URL("..", import.meta.url));

test("RAILWAY_VOLUME_MOUNT_PATH initializes once and never overwrites client data", () => {
  const volumeDir = mkdtempSync(join(tmpdir(), "chatheal-volume-"));
  const dbFile = join(volumeDir, "chatheal.sqlite");
  const env = { ...process.env, RAILWAY_VOLUME_MOUNT_PATH: volumeDir };
  delete env.DATABASE_PATH;
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_ENV;

  try {
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import assert from "node:assert/strict";
        import { config } from "./src/configuration/index.js";
        import { ensureDatabaseStorage } from "./src/database/bootstrap.js";
        assert.equal(config.isPersistentStorage, true);
        ensureDatabaseStorage();
        `,
      ],
      { cwd: backendDir, env, stdio: "pipe" },
    );
    assert.equal(existsSync(dbFile), true);

    const db = new DatabaseSync(dbFile);
    db.prepare(
      "INSERT INTO users(id,name,email,password,role,goal) VALUES (?,?,?,?,?,?)",
    ).run("priya-test", "Priya", "priya@gmail.com", "hash", "client", 2000);
    db.close();

    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { ensureDatabaseStorage } from "./src/database/bootstrap.js";
        ensureDatabaseStorage();
        `,
      ],
      { cwd: backendDir, env, stdio: "pipe" },
    );

    const dbAfter = new DatabaseSync(dbFile);
    const row = dbAfter
      .prepare("SELECT email FROM users WHERE email=?")
      .get("priya@gmail.com");
    dbAfter.close();
    assert.equal(row?.email, "priya@gmail.com");
  } finally {
    rmSync(volumeDir, { recursive: true, force: true });
  }
});
