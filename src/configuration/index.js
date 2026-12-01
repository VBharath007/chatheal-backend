import { existsSync } from "node:fs";
if (existsSync(".env") && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(".env");
}

export const config = {
  port: Number(process.env.PORT || 4000),
  database: process.env.DATABASE_PATH || "./data/chatheal.sqlite",
  origins: (
    process.env.CLIENT_ORIGINS || "http://localhost:3000,http://localhost:3001,http://localhost:3002"
  ).split(","),
  production: process.env.NODE_ENV === "production",
  usdaKey: process.env.USDA_API_KEY || "",
  jitsiDomain: process.env.JITSI_DOMAIN || "meet.jit.si",
};
