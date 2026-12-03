import { existsSync } from "node:fs";
import path from "node:path";
if (existsSync(".env") && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(".env");
}

const seedDatabase = path.resolve("./data/chatheal.sqlite");
const railwayVolumeMountPath = String(
  process.env.RAILWAY_VOLUME_MOUNT_PATH || "",
).trim();
const rawExplicitDb = String(process.env.DATABASE_PATH || "").trim();
const explicitDatabase =
  rawExplicitDb &&
  (rawExplicitDb === ":memory:" || path.resolve(rawExplicitDb) !== seedDatabase)
    ? rawExplicitDb
    : "";

const database = explicitDatabase
  ? explicitDatabase === ":memory:"
    ? ":memory:"
    : path.resolve(explicitDatabase)
  : railwayVolumeMountPath
    ? path.join(path.resolve(railwayVolumeMountPath), "chatheal.sqlite")
    : seedDatabase;

export const config = {
  port: Number(process.env.PORT || 4000),
  database,
  seedDatabase,
  railwayVolumeMountPath,
  isPersistentStorage: Boolean(explicitDatabase || railwayVolumeMountPath),
  origins: (
    process.env.CLIENT_ORIGINS || "http://localhost:3000,http://localhost:3001,http://localhost:3002"
  ).split(","),
  production: process.env.NODE_ENV === "production",
  usdaKey: process.env.USDA_API_KEY || "",
  jitsiDomain: process.env.JITSI_DOMAIN || "meet.jit.si",
  firebase: {
    projectId: String(process.env.FIREBASE_PROJECT_ID || "").trim(),
    clientEmail: String(process.env.FIREBASE_CLIENT_EMAIL || "").trim(),
    privateKey: String(process.env.FIREBASE_PRIVATE_KEY || "")
      .replace(/\\n/g, "\n")
      .trim(),
  },
};
