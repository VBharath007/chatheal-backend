import express from "express";
import cors from "cors";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { config } from "./configuration/index.js";
import { routes } from "./routes/index.js";
import { errorHandler } from "./middleware/errors.js";
function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (config.origins.includes(origin)) return true;
  if (/^https:\/\/([a-z0-9-]+\.)?chatheal[a-z0-9-]*\.(vercel\.app|pages\.dev|netlify\.app)$/i.test(origin))
    return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  return false;
}

export const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    hsts: { maxAge: 31536000, includeSubDomains: true },
  }),
);
app.use(
  cors({
    origin: (origin, cb) => cb(null, isAllowedOrigin(origin)),
    credentials: true,
  }),
);
app.use(express.json({ limit: "6mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb" }));
app.use("/api", rateLimit({ windowMs: 60000, limit: 250 }));
app.use((req, res, next) => {
  if (
    !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
    req.headers.origin &&
    !isAllowedOrigin(req.headers.origin)
  )
    return res.status(403).json({ error: "Origin not allowed" });
  next();
});
app.get("/health", (req, res) =>
  res.json({
    status: "ok",
    storage: config.isPersistentStorage ? "persistent" : "ephemeral",
  }),
);
app.use("/api", routes);
app.use(errorHandler);
