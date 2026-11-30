import crypto from "node:crypto";

const COOKIE_NAME = "sp_portal_admin";
const MAX_AGE_MS = 1000 * 60 * 60 * 12;

function getSecret() {
  return process.env.SESSION_SECRET || process.env.ADMIN_PASSWORD || "sp-portal-dev-secret-change-in-prod";
}

export function verifyPassword(inputPassword) {
  const expected = process.env.ADMIN_PASSWORD || "";
  if (!expected || !inputPassword) return false;
  const a = Buffer.from(String(inputPassword));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function createSessionToken() {
  const exp = Date.now() + MAX_AGE_MS;
  const nonce = crypto.randomBytes(16).toString("hex");
  const payload = `${exp}.${nonce}`;
  const sig = crypto.createHmac("sha256", getSecret()).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

export function isValidSessionToken(token) {
  if (!token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  const expectedSig = crypto
    .createHmac("sha256", getSecret())
    .update(`${expStr}.${nonce}`)
    .digest("hex");
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function setAdminCookie(res) {
  const token = createSessionToken();
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: MAX_AGE_MS,
    path: "/"
  });
}

export function clearAdminCookie(res) {
  res.clearCookie(COOKIE_NAME, { path: "/" });
}

export function requireAdmin(req, res, next) {
  const token = req.cookies?.[COOKIE_NAME];
  if (!isValidSessionToken(token)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  next();
}
