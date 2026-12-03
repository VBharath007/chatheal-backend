import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "chatheal-upload-"));
process.env.DATABASE_PATH = path.join(dir, "test.sqlite");

const { app } = await import("../src/app.js");
const { COLLECTIONS, store } = await import("../src/repositories/portal.repository.js");
const { hashPassword } = await import("../src/shared/password.js");

after(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
});

test("admin media upload + serve + custom exercise ritual_label in content library", async () => {
  await store.set(COLLECTIONS.USERS, "coach-up", {
    id: "coach-up",
    name: "Coach",
    email: "coach-up@example.com",
    password: hashPassword("StrongPass123!"),
    role: "admin",
    goal: 2000,
    active: 1,
    enrolled: 1,
  });
  await store.set(COLLECTIONS.USERS, "client-up", {
    id: "client-up",
    name: "Client",
    email: "client-up@example.com",
    password: hashPassword("StrongPass123!"),
    role: "client",
    goal: 2000,
    active: 1,
    enrolled: 1,
  });

  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const coachLogin = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "coach-up@example.com", password: "StrongPass123!" }),
    });
    const coachCookie = coachLogin.headers.get("set-cookie").split(";")[0];

    const clientLogin = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "client-up@example.com", password: "StrongPass123!" }),
    });
    const clientCookie = clientLogin.headers.get("set-cookie").split(";")[0];

    const samplePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const clientTry = await fetch(`${base}/api/uploads/media`, {
      method: "POST",
      headers: { "Content-Type": "image/png", cookie: clientCookie },
      body: samplePng,
    });
    assert.equal(clientTry.status, 403);

    const imgUpload = await fetch(`${base}/api/uploads/media`, {
      method: "POST",
      headers: { "Content-Type": "image/png", cookie: coachCookie },
      body: samplePng,
    });
    assert.equal(imgUpload.status, 201);
    const { url: imgUrl } = await imgUpload.json();
    assert.match(imgUrl, /^\/api\/uploads\/.+\.png$/);

    const sampleMp4 = Buffer.from("ftypmp42-sample-video-bytes");
    const vidUpload = await fetch(`${base}/api/uploads/media`, {
      method: "POST",
      headers: { "Content-Type": "video/mp4", cookie: coachCookie },
      body: sampleMp4,
    });
    assert.equal(vidUpload.status, 201);
    const { url: vidUrl } = await vidUpload.json();
    assert.match(vidUrl, /^\/api\/uploads\/.+\.mp4$/);

    const servedVid = await fetch(`${base}${vidUrl}`);
    assert.equal(servedVid.status, 200);
    assert.deepEqual(Buffer.from(await servedVid.arrayBuffer()), sampleMp4);

    const created = await fetch(`${base}/api/content`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: coachCookie },
      body: JSON.stringify({
        title: "Mobility Desk Stretch",
        category: "Movement",
        description: "Low-impact thoracic spine rotation and posture reset.",
        instructions: "Rotate gently\nBreathe steadily",
        duration: 12,
        calories: 0,
        image: imgUrl,
        video_url: vidUrl,
        published: 1,
        ritual_label: "Core & Mobility Flow",
      }),
    });
    assert.equal(created.status, 200);
    const row = await created.json();
    assert.equal(row.image, imgUrl);
    assert.equal(row.video_url, vidUrl);
    assert.equal(row.ritual_label, "Core & Mobility Flow");
  } finally {
    server.close();
  }
});
