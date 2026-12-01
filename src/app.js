import express from "express";
import cors from "cors";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { config } from "./configuration/index.js";
import { routes } from "./routes/index.js";
import { errorHandler } from "./middleware/errors.js";
export const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    hsts: { maxAge: 31536000, includeSubDomains: true },
  }),
);
app.use(cors({ origin: config.origins, credentials: true }));
app.use(express.json({ limit: "6mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb" }));
app.use("/api", rateLimit({ windowMs: 60000, limit: 250 }));
app.use((req, res, next) => {
  if (
    !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
    req.headers.origin &&
    !config.origins.includes(req.headers.origin)
  )
    return res.status(403).json({ error: "Origin not allowed" });
  next();
});
app.get("/health", (req, res) => res.json({ status: "ok" }));
app.use("/api", routes);
app.use(errorHandler);
