import {
  randomBytes,
  scryptSync,
  timingSafeEqual,
  createHash,
} from "node:crypto";
export function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  return salt + ":" + scryptSync(password, salt, 64).toString("hex");
}
export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, key] = stored.split(":");
  if (!salt || !key) return false;
  const keyBuf = Buffer.from(key, "hex");
  const derived = scryptSync(password, salt, 64);
  return keyBuf.length === derived.length && timingSafeEqual(keyBuf, derived);
}
export const tokenHash = (token) =>
  createHash("sha256").update(token).digest("hex");

/**
 * Privacy-preserving k-anonymity check against Have I Been Pwned.
 * Sends only the first 5 hex chars of SHA-1(password); never sends the password.
 */
export async function isPasswordBreached(password) {
  if (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === "test") {
    return false;
  }
  try {
    const sha1 = createHash("sha1")
      .update(String(password || ""))
      .digest("hex")
      .toUpperCase();
    const prefix = sha1.slice(0, 5);
    const suffix = sha1.slice(5);
    const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { "Add-Padding": "true" },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return false;
    const text = await res.text();
    return text.split(/\r?\n/).some((line) => line.startsWith(suffix + ":"));
  } catch {
    return false;
  }
}
