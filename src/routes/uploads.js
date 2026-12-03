import { Router } from "express";
import express from "express";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { auth, admin } from "../middleware/auth.js";
import { config } from "../configuration/index.js";

const MIME_TO_EXT = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/ogg": ".ogv",
};

export function getUploadDir() {
  const base =
    !config.database || config.database === ":memory:"
      ? path.join(tmpdir(), "chatheal-uploads")
      : path.join(path.dirname(path.resolve(config.database)), "uploads");
  mkdirSync(base, { recursive: true });
  return base;
}

export const uploadRoutes = Router();

uploadRoutes.post(
  "/uploads/media",
  auth,
  admin,
  express.raw({
    type: (req) => {
      const ct = String(req.headers["content-type"] || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      return Boolean(MIME_TO_EXT[ct]);
    },
    limit: "50mb",
  }),
  (req, res) => {
    const contentType = String(req.headers["content-type"] || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const ext = MIME_TO_EXT[contentType];
    if (!ext) {
      return res.status(415).json({
        error:
          "Unsupported file format. Upload JPG, PNG, WebP, GIF, SVG, MP4, WebM, or MOV.",
      });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: "Empty media file payload." });
    }
    const dir = getUploadDir();
    const filename = `${randomUUID()}${ext}`;
    writeFileSync(path.join(dir, filename), req.body);
    return res.status(201).json({
      url: `/api/uploads/${filename}`,
      mimeType: contentType,
      size: req.body.length,
    });
  },
);

uploadRoutes.get("/uploads/:filename", (req, res) => {
  const raw = String(req.params.filename || "");
  if (!/^[a-zA-Z0-9._-]+$/.test(raw)) {
    return res.status(400).json({ error: "Invalid filename." });
  }
  const dir = getUploadDir();
  const fullPath = path.join(dir, raw);
  if (!existsSync(fullPath)) {
    return res.status(404).json({ error: "Media file not found." });
  }
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (raw.toLowerCase().endsWith(".svg")) {
    res.setHeader(
      "Content-Security-Policy",
      "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    );
  }
  return res.sendFile(raw, { root: dir });
});
