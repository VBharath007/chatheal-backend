import { z } from "zod";
export const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (s) =>
      !Number.isNaN(Date.parse(s)) &&
      new Date(s).toISOString().slice(0, 10) === s,
    "Invalid date",
  );
const https = z.string().refine((s) => {
  try {
    return new URL(s).protocol === "https:";
  } catch {
    return false;
  }
}, "Use an HTTPS URL");
const mediaUrl = z.string().refine((s) => {
  const val = String(s || "").trim();
  if (!val) return false;
  if (val.startsWith("/api/uploads/") || val.startsWith("/images/") || val.startsWith("data:image/")) {
    return true;
  }
  try {
    return new URL(val).protocol === "https:";
  } catch {
    return false;
  }
}, "Upload a local image or provide a valid HTTPS URL");
const avatarUrl = z
  .string()
  .max(450000, "Avatar image is too large (please choose an image under 320 KB).")
  .refine((s) => {
    const val = String(s || "").trim();
    if (!val) return true;
    if (
      val.startsWith("/api/uploads/") ||
      val.startsWith("/images/") ||
      /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(val)
    ) {
      return true;
    }
    try {
      return new URL(val).protocol === "https:";
    } catch {
      return false;
    }
  }, "Upload a JPG, PNG, or WebP image, or provide a valid HTTPS/preset path");
const genderOption = z.enum(["", "Male", "Female", "Other"]);
const videoMediaUrl = z.string().refine((s) => {
  const val = String(s || "").trim();
  if (!val) return true;
  if (val.startsWith("/api/uploads/") || val.startsWith("data:video/")) {
    return true;
  }
  try {
    return new URL(val).protocol === "https:";
  } catch {
    return false;
  }
}, "Upload a local video or provide a valid HTTPS URL");
const BLOCKED_WEAK_PASSWORDS = new Set([
  "admin123",
  "admin@123",
  "password123",
  "password@123",
  "12345678",
  "1234567890",
  "chatheal@2026",
  "chatheal123",
  "qwerty123",
  "welcome123",
]);

export const strongPassword = z
  .string()
  .min(10, "Password must be at least 10 characters.")
  .max(128)
  .refine(
    (s) => /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s) && /[^A-Za-z0-9]/.test(s),
    "Password must include uppercase, lowercase, a number, and a special character (e.g. @, #, !, $).",
  )
  .refine(
    (s) => !BLOCKED_WEAK_PASSWORDS.has(s.trim().toLowerCase()),
    "This password is too common and flagged in data breaches. Generate or enter a unique password.",
  );

export const schemas = {
  login: z.object({
    email: z.email().transform((s) => s.trim().toLowerCase()),
    password: z.string().min(1).max(200),
  }),
  register: z.object({
    name: z.string().trim().min(2).max(100),
    email: z.email().transform((s) => s.trim().toLowerCase()),
    password: strongPassword,
  }),
  changePassword: z.object({
    currentPassword: z.string().min(1).max(200),
    newPassword: strongPassword,
  }),
  forgotPassword: z.object({
    email: z.email().transform((s) => s.trim().toLowerCase()),
  }),
  resetPassword: z.object({
    email: z.email().transform((s) => s.trim().toLowerCase()),
    code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit reset code."),
    newPassword: strongPassword,
  }),
  adminResetPassword: z.object({
    newPassword: strongPassword,
  }),
  socialLogin: z.object({
    idToken: z.string().min(10).max(10000),
    provider: z.enum(["google", "facebook", "apple"]).default("google"),
  }),
  client: z.object({
    name: z.string().min(2).max(100),
    email: z.email().transform((s) => s.toLowerCase()),
    password: z.string().min(12).max(128),
    goal: z.coerce.number().int().min(800).max(6000).default(2000),
    gender: genderOption.optional(),
    avatar: avatarUrl.optional(),
  }),
  profile: z.object({
    name: z.string().min(2).max(100),
    avatar: avatarUrl.optional(),
    gender: genderOption.optional(),
  }),
  clientUpdate: z.object({
    goal: z.coerce.number().int().min(800).max(6000).optional(),
    active: z.coerce.number().int().min(0).max(1).optional(),
    avatar: avatarUrl.optional(),
    gender: genderOption.optional(),
  }),
  log: z.object({
    food_id: z.string(),
    date,
    meal: z.enum(["Breakfast", "Lunch", "Dinner", "Snack"]),
    grams: z.coerce.number().positive().max(5000),
  }),
  content: z.object({
    title: z.string().min(3).max(150),
    category: z.enum(["Recipe", "Wellness", "Movement", "Mindfulness"]),
    description: z.string().min(5).max(3000),
    ingredients: z.string().max(5000).default(""),
    instructions: z.string().max(5000).default(""),
    duration: z.coerce.number().int().min(1).max(300),
    calories: z.coerce.number().int().min(0).max(5000).default(0),
    image: mediaUrl,
    video_url: videoMediaUrl.default(""),
    published: z.coerce.number().int().min(0).max(1).default(1),
    ritual_label: z.string().max(80).default(""),
  }),
  slot: z.object({
    starts_at: z.iso.datetime(),
    minutes: z.coerce.number().int().min(15).max(120),
  }),
  appointment: z.object({
    slot_id: z.string(),
    note: z.string().max(1000).default(""),
  }),
  cancelAppointment: z.object({
    reason: z.string().trim().max(500).optional().default(""),
  }),
  coachLeave: z.object({
    date,
    message: z
      .string()
      .trim()
      .max(400)
      .optional()
      .default(
        "Coach is on leave on this day. Bookings will resume on the next available date.",
      ),
  }),
  live: z.object({
    title: z.string().min(3).max(150),
    starts_at: z.iso.datetime(),
    minutes: z.coerce.number().int().min(10).max(180),
    client_id: z.string().optional().default(""),
    category_id: z.string().optional().default(""),
    category_name: z.string().max(150).optional().default(""),
    meeting_url: z.union([z.literal(""), https]).optional().default(""),
  }),
  notification: z.object({
    scope: z.enum(["all", "client"]).default("all"),
    target_user_id: z.string().trim().max(100).optional().default(""),
    target_user_ids: z.array(z.string().trim().max(100)).max(200).optional(),
    title: z.string().trim().min(1).max(140),
    message: z.string().trim().min(1).max(1200),
    type: z
      .enum([
        "coach_message",
        "diet_plan",
        "coach_leave",
        "appointment",
        "assessment",
      ])
      .optional()
      .default("coach_message"),
  }),
};
