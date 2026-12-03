import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "chatheal-food-"));
process.env.DATABASE_PATH = join(temp, "food.sqlite");

const { app } = await import("../src/app.js");
const { service } = await import("../src/services/portal.service.js");
const { store } = await import("../src/repositories/portal.repository.js");

let server, base, clientCookie;

before(async () => {
  await service.createClient({
    name: "Diet Client",
    email: "diet-lookup@test.com",
    password: "TestPassword123!",
    goal: 2000,
  });
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = "http://127.0.0.1:" + server.address().port + "/api";
  const login = await fetch(base + "/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "diet-lookup@test.com",
      password: "TestPassword123!",
    }),
  });
  clientCookie = login.headers.get("set-cookie").split(";")[0];
});

after(async () => {
  await new Promise((r) => server.close(r));
  await store.clearTestMemory();
  rmSync(temp, { recursive: true, force: true });
});

test("food-lookup works from bundled Indian & global food database without Python", async () => {
  const res = await fetch(base + "/diet/food-lookup", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      cookie: clientCookie,
    },
    body: JSON.stringify({ query: "idli, sambar" }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.ok(body.data.calories > 0);
  assert.match(body.data.foodName.toLowerCase(), /idli/);
});
