import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cookieParser from "cookie-parser";
import multer from "multer";
import archiver from "archiver";
import { prisma } from "./db.js";
import {
  ensureTemplateSourceTable,
  makeMatlabSafeFilename,
  personalizeMatlabSource,
  upsertTemplateSource,
  getTemplateSource,
  getTemplateSourceMetaMap,
  deleteTemplateSource
} from "./sourceService.js";
import {
  ensureVerifiedCreditsTable,
  syncExistingOrdersToCredits,
  getStrictPaymentEnabled,
  setStrictPaymentEnabled,
  getWebhookSecret,
  timingSafeEqualStr,
  recordIncomingCredit,
  checkCreditForUnlock,
  claimVerifiedCredit,
  claimVerifiedCreditAtomic,
  listRecentCredits,
  deleteCreditByUtr
} from "./paymentVerifier.js";
import { verifyPassword, setAdminCookie, clearAdminCookie, requireAdmin, isValidSessionToken } from "./auth.js";
import {
  DEFAULT_STAMP_CONFIG,
  normalizeStampConfig,
  generateModuleFilenames,
  normalizeNamingRule,
  stampStudentPdf
} from "./pdfService.js";
import { buildDownloadsWorkbook, buildStudentsExcel } from "./excelService.js";
import { ensureInitialSeed, syncBuiltInExamplesToModule } from "./seed.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "6mb" }));
app.use(cookieParser());
app.use(express.static(PUBLIC_DIR));

app.get(["/Project", "/project"], (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "project.html"));
});

app.get("/api/rcsb/:pdbId", async (req, res) => {
  const id = String(req.params.pdbId || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{4}$/.test(id)) return res.status(400).send("Invalid 4-character PDB ID.");
  try {
    const r = await fetch(`https://files.rcsb.org/download/${id}.pdb`);
    if (!r.ok) return res.status(r.status).send(`RCSB returned HTTP ${r.status}`);
    const pdb = await r.text();
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.send(pdb);
  } catch (err) {
    res.status(502).send(`RCSB upstream error: ${err.message}`);
  }
});

const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 12 },
  fileFilter: (_req, file, cb) => {
    const ok = file.mimetype === "application/pdf" || file.originalname.toLowerCase().endsWith(".pdf");
    cb(ok ? null : new Error("Only PDF files are allowed."), ok);
  }
});

const sourceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 12 },
  fileFilter: (_req, file, cb) => {
    const ok = file.originalname.toLowerCase().endsWith(".m") || file.mimetype === "text/plain" || file.mimetype === "application/octet-stream";
    cb(ok ? null : new Error("Only MATLAB .m source files are allowed."), ok);
  }
});

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = /^image\/(png|jpeg|jpg|webp)$/.test(file.mimetype);
    cb(ok ? null : new Error("Only PNG, JPG, or WebP images are allowed."), ok);
  }
});

const BLOCKED_UTRS = new Set([
  "000000000000", "111111111111", "222222222222", "333333333333",
  "444444444444", "555555555555", "666666666666", "777777777777",
  "888888888888", "999999999999", "123456789012", "987654321098",
  "123456123456", "123123123123", "012345678901", "112233445566"
]);

function isValidUtr(utr) {
  if (!/^\d{12}$/.test(utr)) return false;
  if (BLOCKED_UTRS.has(utr)) return false;
  if (/^(\d)\1{11}$/.test(utr)) return false;
  return true;
}

function slugify(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || `module-${Date.now()}`;
}

function detectDevice(ua) {
  const s = String(ua || "");
  const inApp = /WhatsApp/i.test(s)
    ? "WhatsApp WebView"
    : /Instagram/i.test(s)
    ? "Instagram WebView"
    : /FBAN|FBAV/i.test(s)
    ? "Facebook WebView"
    : "";
  const os = /iPhone|iPad/i.test(s)
    ? "iOS"
    : /Android/i.test(s)
    ? "Android"
    : /Macintosh/i.test(s)
    ? "macOS"
    : /Windows/i.test(s)
    ? "Windows"
    : /Linux/i.test(s)
    ? "Linux"
    : "Other";
  return inApp ? `${os} (${inApp})` : os;
}

async function getNamingRulesMap() {
  const row = await prisma.appSetting.findUnique({ where: { key: "module_naming_rules" } });
  if (!row || !row.value) return {};
  try {
    const parsed = JSON.parse(row.value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function getClientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const raw = xff || String(req.ip || req.socket?.remoteAddress || "").trim();
  return raw.replace(/^::ffff:/i, "") || "unknown";
}

async function ensureStudentIpLogsTable() {
  await prisma.$executeRawUnsafe(
    "CREATE TABLE IF NOT EXISTS student_ip_logs (" +
    "id SERIAL PRIMARY KEY, " +
    "student_name TEXT NOT NULL, " +
    "usn TEXT NOT NULL, " +
    "branch TEXT NOT NULL DEFAULT '', " +
    "section TEXT NOT NULL DEFAULT '', " +
    "class_label TEXT NOT NULL DEFAULT '', " +
    "ip_address TEXT NOT NULL, " +
    "user_agent TEXT NOT NULL DEFAULT '', " +
    "event_type TEXT NOT NULL DEFAULT 'UNLOCK', " +
    "created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()" +
    ")"
  );
  await prisma.$executeRawUnsafe("CREATE INDEX IF NOT EXISTS idx_student_ip_usn ON student_ip_logs (usn)");
  await prisma.$executeRawUnsafe("CREATE INDEX IF NOT EXISTS idx_student_ip_name ON student_ip_logs (student_name)");
}

async function recordStudentIp(req, info, eventType = "UNLOCK_ATTEMPT") {
  try {
    const ip = getClientIp(req);
    const ua = String(req.headers["user-agent"] || "").slice(0, 260);
    const classLabel = info.branch && info.section ? (info.branch + " - Section " + info.section) : "";
    await prisma.$executeRawUnsafe(
      "INSERT INTO student_ip_logs (student_name, usn, branch, section, class_label, ip_address, user_agent, event_type) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      String(info.studentName || "").trim(),
      String(info.usn || "").trim().toUpperCase(),
      String(info.branch || "").trim(),
      String(info.section || "").trim().toUpperCase(),
      classLabel,
      ip,
      ua,
      String(eventType || "UNLOCK_ATTEMPT")
    );
  } catch {}
}

function getIstParts(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  const parts = {};
  for (const p of fmt.formatToParts(d)) parts[p.type] = p.value;
  return {
    day: Number(parts.day),
    month: parts.month,
    year: Number(parts.year),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute)
  };
}

function ordinalDay(n) {
  const v = n % 100;
  if (v >= 11 && v <= 13) return n + "th";
  const last = n % 10;
  if (last === 1) return n + "st";
  if (last === 2) return n + "nd";
  if (last === 3) return n + "rd";
  return n + "th";
}

function getAutoIstDate(offsetDays = 0) {
  const p = getIstParts(offsetDays);
  return ordinalDay(p.day) + " " + p.month + " " + p.year;
}

function getAutoIstLabSlot() {
  const { hour } = getIstParts(0);
  if (hour < 11) return "9:00 AM-11:00 AM";
  if (hour < 12) return "11:00 AM-1:00 PM";
  if (hour < 15) return "1:00 PM-3:00 PM";
  if (hour < 18) return "3:00 PM-5:00 PM";
  return "9:00 AM-11:00 AM";
}

function resolvePortalDate(raw) {
  const v = String(raw || "").trim();
  if (!v || /^auto$/i.test(v)) return getAutoIstDate(0);
  return v;
}

function resolvePortalTime(raw) {
  const v = String(raw || "").trim();
  if (!v || /^auto$/i.test(v)) return getAutoIstLabSlot();
  return v;
}

async function migrateStaleSeedDateTime() {
  try {
    const flag = await prisma.appSetting.findUnique({ where: { key: "auto_datetime_migrated" } });
    if (flag && flag.value === "true") return;
    const curDate = await prisma.appSetting.findUnique({ where: { key: "default_date" } });
    if (!curDate || curDate.value === "25th November 2026" || !curDate.value.trim()) {
      await prisma.appSetting.upsert({
        where: { key: "default_date" },
        update: { value: "AUTO" },
        create: { key: "default_date", value: "AUTO" }
      });
    }
    const curTime = await prisma.appSetting.findUnique({ where: { key: "default_time" } });
    if (!curTime || curTime.value === "9:00 AM-11:00 AM" || !curTime.value.trim()) {
      await prisma.appSetting.upsert({
        where: { key: "default_time" },
        update: { value: "AUTO" },
        create: { key: "default_time", value: "AUTO" }
      });
    }
    await prisma.appSetting.upsert({
      where: { key: "auto_datetime_migrated" },
      update: { value: "true" },
      create: { key: "auto_datetime_migrated", value: "true" }
    });
  } catch {}
}

async function getModuleBadgesMap() {
  const row = await prisma.appSetting.findUnique({ where: { key: "module_badges" } });
  if (!row || !row.value) return {};
  try {
    const parsed = JSON.parse(row.value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function extractVisibleFieldsFromTemplates(templates = []) {
  if (!templates.length) {
    return { name: true, usn: true, branch: true, section: true, date: true, time: true, branchLabel: "Branch" };
  }
  const agg = { name: false, usn: false, branch: false, section: false, date: false, time: false, branchLabel: "Branch" };
  let classCount = 0;
  for (const t of templates) {
    const c = (t && t.stampConfig && typeof t.stampConfig === "object") ? t.stampConfig : {};
    if (c.showName !== false) agg.name = true;
    if (c.showUsn !== false) agg.usn = true;
    if (c.showBranch !== false) agg.branch = true;
    if (c.showSection !== false) agg.section = true;
    if (c.showDate !== false) agg.date = true;
    if (c.showTime !== false) agg.time = true;
    if (c.branchLabel === "Class") classCount += 1;
  }
  if (classCount > 0 && classCount >= templates.length / 2) agg.branchLabel = "Class";
  return agg;
}

async function getSettingsMap() {
  const rows = await prisma.appSetting.findMany();
  const map = {};
  for (const r of rows) map[r.key] = r.value;
  return map;
}

async function pickClassBalancedTemplate(pool, classLabel, moduleId, slotIndex) {
  if (pool.length === 1) return pool[0];

  const recentItems = await prisma.downloadOrderItem.findMany({
    where: {
      slotIndex,
      order: { classLabel, moduleId }
    },
    select: { templateId: true }
  });

  const usage = new Map(pool.map((t) => [t.id, 0]));
  for (const item of recentItems) {
    if (usage.has(item.templateId)) {
      usage.set(item.templateId, usage.get(item.templateId) + 1);
    }
  }

  let minCount = Infinity;
  for (const cnt of usage.values()) {
    if (cnt < minCount) minCount = cnt;
  }

  const leastUsed = pool.filter((t) => usage.get(t.id) === minCount);
  return leastUsed[crypto.randomInt(0, leastUsed.length)];
}

function formatOrderFiles(order, mod) {
  const slotLabels = Array.isArray(mod.slotLabels) ? mod.slotLabels : [];
  return {
    orderToken: order.orderToken,
    zipUrl: order.items.length > 1 ? `/api/download-zip/${order.orderToken}` : null,
    files: order.items.map((item) => ({
      itemId: item.id,
      slotIndex: item.slotIndex,
      slotLabel: slotLabels[item.slotIndex - 1] || `PDF File ${item.slotIndex}`,
      filename: item.generatedFilename,
      downloadUrl: `/api/download/${order.orderToken}/${item.id}`
    }))
  };
}

// ---------- Health & Pages ----------
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.get("/admin", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "admin.html"));
});

// ---------- Public Portal API ----------
app.get("/api/public/qr-download", async (_req, res) => {
  try {
    const settings = await getSettingsMap();
    const raw = String(settings.qr_image_data_url || "").trim();
    let buf = null;
    let mime = "image/png";
    let ext = "png";

    const dataMatch = raw.match(/^data:(image\/(png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (dataMatch) {
      mime = dataMatch[1].toLowerCase() === "image/jpg" ? "image/jpeg" : dataMatch[1].toLowerCase();
      ext = dataMatch[2].toLowerCase() === "jpeg" ? "jpg" : dataMatch[2].toLowerCase();
      buf = Buffer.from(dataMatch[3].replace(/\s+/g, ""), "base64");
    } else {
      const rel = raw.startsWith("/") ? raw.slice(1) : "assets/upi-qr.png";
      const candidate = path.resolve(PUBLIC_DIR, rel);
      const fallback = path.resolve(PUBLIC_DIR, "assets", "upi-qr.png");
      const target = (candidate.startsWith(PUBLIC_DIR) && fs.existsSync(candidate)) ? candidate : fallback;
      if (!fs.existsSync(target)) {
        return res.status(404).send("QR image not configured yet.");
      }
      buf = fs.readFileSync(target);
      if (/\.jpe?g$/i.test(target)) { mime = "image/jpeg"; ext = "jpg"; }
      else if (/\.webp$/i.test(target)) { mime = "image/webp"; ext = "webp"; }
    }

    res.setHeader("Content-Type", mime);
    res.setHeader("Content-Disposition", "attachment; filename=\"SP-UPI-QR." + ext + "\"");
    res.setHeader("Content-Length", String(buf.length));
    res.setHeader("Cache-Control", "no-store");
    res.send(buf);
  } catch {
    res.status(500).send("Could not download QR image.");
  }
});

app.get("/api/public/config", async (_req, res) => {
  try {
    const [settings, modules, moduleBadges] = await Promise.all([
      getSettingsMap(),
      prisma.module.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        include: {
          templates: {
            where: { isActive: true },
            select: { id: true, slotIndex: true, stampConfig: true }
          }
        }
      })
    ,
      getModuleBadgesMap()
    ]);

    const publicModules = modules.map((m) => {
      const slotCounts = {};
      for (let s = 1; s <= m.filesPerDownload; s++) slotCounts[s] = 0;
      for (const t of m.templates) {
        if (slotCounts[t.slotIndex] !== undefined) slotCounts[t.slotIndex] += 1;
      }
      const ready = Object.values(slotCounts).every((c) => c > 0);
      const badge = moduleBadges[m.id] || {};
      const visibleFields = extractVisibleFieldsFromTemplates(m.templates);
      return {
        id: m.id,
        slug: m.slug,
        title: m.title,
        subtitle: m.subtitle,
        description: m.description,
        noticeText: m.noticeText,
        priceInr: m.priceInr,
        accessMode: m.accessMode,
        allowOneTimeCode: m.allowOneTimeCode,
        filesPerDownload: m.filesPerDownload,
        slotLabels: Array.isArray(m.slotLabels) ? m.slotLabels : ["PDF File"],
        slotCounts,
        totalVariants: m.templates.length,
        isOngoing: Boolean(badge.isOngoing),
        badgeLabel: String(badge.label || "ONGOING"),
        isDeadline: Boolean(badge.isDeadline),
        deadlineLabel: String(badge.deadlineLabel || "DEADLINE TODAY"),
        visibleFields,
        ready
      };
    });

    res.json({
      ok: true,
      settings: {
        portalTitle: settings.portal_title || "MATLAB Lab Portal",
      baseTheme: settings.base_theme === "dark" ? "dark" : "light",
      baseThemeVersion: String(settings.base_theme_version || "1"),
        portalSubtitle: settings.portal_subtitle || "",
        upiId: settings.upi_id || "",
        upiName: settings.upi_name || "SP",
        qrImageDataUrl: settings.qr_image_data_url || "/assets/upi-qr.png",
        defaultBranch: settings.default_branch || "CSE-General",
        defaultDate: resolvePortalDate(settings.default_date),
        defaultTime: resolvePortalTime(settings.default_time),
        donationTitle: settings.donation_title || "Support Future Versions",
        donationMessage:
          settings.donation_message ||
          "Please consider donating to help me make further versions, or this will be the last version of this."
      },
      modules: publicModules
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to load portal configuration." });
  }
});

app.post("/api/orders/unlock", async (req, res) => {
  try {
    const studentName = String(req.body?.studentName || "").trim();
    const usn = String(req.body?.usn || "").trim().toUpperCase();
    const branch = String(req.body?.branch || "").trim();
    const section = String(req.body?.section || "").trim().toUpperCase();
    const labDate = String(req.body?.labDate || "").trim() || "-";
    const labTime = String(req.body?.labTime || "").trim() || "-";
    const moduleId = String(req.body?.moduleId || "").trim();
    const requestedMethod = String(req.body?.method || "").trim().toUpperCase();
    const rawUtr = String(req.body?.utrNumber || "").replace(/\D/g, "");
    const rawCode = String(req.body?.accessCode || "").trim().toUpperCase();
    const isPoll = Boolean(req.body?.isPoll);

    if (!studentName || !usn || !branch || !section || !labDate || !labTime || !moduleId) {
      return res.status(400).json({ ok: false, error: "Please fill in all student fields." });
    }
    if (!/^[A-Z0-9]{5,20}$/.test(usn)) {
      return res.status(400).json({ ok: false, error: "Enter a valid alphanumeric USN (5-20 characters)." });
    }
    if (!isPoll) await recordStudentIp(req, { studentName, usn, branch, section }, "UNLOCK_ATTEMPT");

    const mod = await prisma.module.findUnique({
      where: { id: moduleId },
      include: {
        templates: {
          where: { isActive: true },
          select: { id: true, slotIndex: true, label: true }
        }
      }
    });
    if (!mod || !mod.isActive) {
      return res.status(404).json({ ok: false, error: "Selected module is not available." });
    }
    for (let slot = 1; slot <= mod.filesPerDownload; slot++) {
      if (!mod.templates.some((t) => t.slotIndex === slot)) {
        return res.status(400).json({ ok: false, error: "This module is missing PDFs in Slot " + slot + ". Ask admin to upload them." });
      }
    }

    const requiredPrice = Math.max(0, Number(mod.priceInr) || 0);
    const strictOn = await getStrictPaymentEnabled(prisma);
    const classLabel = branch + " - Section " + section;
    const isCodeFlow = mod.accessMode === "PAID_UTR" && requiredPrice > 0 && (requestedMethod === "ONE_TIME_CODE" || (!rawUtr && rawCode));
    const isPaidUtrFlow = mod.accessMode === "PAID_UTR" && requiredPrice > 0 && !isCodeFlow;

    const existingForStudent = await prisma.downloadOrder.findFirst({
      where: { usn, moduleId: mod.id },
      orderBy: { createdAt: "desc" },
      include: { items: { orderBy: { slotIndex: "asc" } } }
    });

    if (existingForStudent && existingForStudent.utrStatus !== "FLAGGED") {
      const freeOrDonation = mod.accessMode === "FREE" || requiredPrice === 0 || mod.accessMode === "DONATION";
      const matchedSameCode = isCodeFlow && existingForStudent.codeUsed && existingForStudent.codeUsed === rawCode;
      const matchedSameUtr = isPaidUtrFlow && isValidUtr(rawUtr) && existingForStudent.utrNumber === rawUtr;

      if (freeOrDonation || matchedSameCode || matchedSameUtr) {
        if (matchedSameUtr && strictOn) {
          const recheck = await checkCreditForUnlock(prisma, rawUtr, requiredPrice);
          if (recheck.credit && Number(recheck.credit.amount_inr) + 0.001 < requiredPrice) {
            return res.status(402).json({
              ok: false,
              error: "Amount mismatch: received Rs." + recheck.credit.amount_inr + " for UTR " + rawUtr + ", but this module requires Rs." + requiredPrice + "."
            });
          }
          if (recheck.status === "READY") {
            await claimVerifiedCredit(prisma, rawUtr, existingForStudent.id, usn);
          }
        }
        await prisma.downloadOrder.update({
          where: { id: existingForStudent.id },
          data: { studentName, branch, section, classLabel, labDate, labTime }
        });
        return res.json({ ok: true, resumed: true, ...formatOrderFiles(existingForStudent, mod) });
      }

      if (isPaidUtrFlow && existingForStudent.utrStatus === "VERIFIED" && isValidUtr(existingForStudent.utrNumber) && Number(existingForStudent.amountPaidInr) >= requiredPrice) {
        return res.status(409).json({
          ok: false,
          error: "USN " + usn + " already unlocked this module with UTR ending in ****" + existingForStudent.utrNumber.slice(-4) + ". Enter that original 12-digit UTR to re-download without paying again."
        });
      }
    }

    let accessMethod = "UPI_UTR";
    let utrNumber = "";
    let codeUsed = "";
    let amountPaidInr = requiredPrice;
    let utrStatus = "ACCEPTED";
    let matchedCodeRecord = null;

    if (mod.accessMode === "FREE" || requiredPrice === 0) {
      accessMethod = "FREE";
      amountPaidInr = 0;
      utrStatus = "VERIFIED";
    } else if (mod.accessMode === "DONATION") {
      if (requestedMethod === "DONATION_PAID") {
        accessMethod = "DONATION_PAID";
        utrNumber = isValidUtr(rawUtr) ? rawUtr : "DONATED";
        amountPaidInr = requiredPrice;
        utrStatus = "ACCEPTED";
      } else {
        accessMethod = "DONATION_SKIP";
        amountPaidInr = 0;
        utrStatus = "VERIFIED";
      }
    } else if (isCodeFlow) {
      if (!mod.allowOneTimeCode) {
        return res.status(403).json({ ok: false, error: "One-time bypass codes are disabled for this module." });
      }
      if (!rawCode) {
        return res.status(400).json({ ok: false, error: "Enter your one-time access code." });
      }
      matchedCodeRecord = await prisma.accessCode.findUnique({ where: { code: rawCode }, include: { redemptions: true } });
      if (!matchedCodeRecord || !matchedCodeRecord.isActive) {
        return res.status(403).json({ ok: false, error: "Invalid or disabled access code." });
      }
      if (matchedCodeRecord.moduleId && matchedCodeRecord.moduleId !== mod.id) {
        return res.status(403).json({ ok: false, error: "This access code is not valid for the selected module." });
      }
      const alreadyByUsn = matchedCodeRecord.redemptions.find((r) => r.usn === usn);
      if (!alreadyByUsn && matchedCodeRecord.usedCount >= matchedCodeRecord.maxUses) {
        return res.status(409).json({ ok: false, error: "This one-time code has already been redeemed." });
      }
      accessMethod = "ONE_TIME_CODE";
      codeUsed = rawCode;
      amountPaidInr = 0;
      utrStatus = "VERIFIED";
    } else {
      if (!isValidUtr(rawUtr)) {
        return res.status(400).json({ ok: false, error: "Enter a valid 12-digit numeric UPI UTR number (no dummy/repeated digits)." });
      }
      const duplicateUtr = await prisma.downloadOrder.findFirst({ where: { utrNumber: rawUtr } });
      if (duplicateUtr) {
        await claimVerifiedCredit(prisma, rawUtr, duplicateUtr.id, duplicateUtr.usn).catch(() => {});
        return res.status(409).json({ ok: false, error: "This UTR number (" + rawUtr + ") has already been used for another order." });
      }
      if (strictOn) {
        const check = await checkCreditForUnlock(prisma, rawUtr, requiredPrice);
        if (check.status === "PENDING") {
          return res.status(202).json({
            ok: false,
            pending: true,
            retryAfterMs: 4000,
            error: "Waiting for bank SMS / Email alert..."
          });
        }
        if (check.status === "ALREADY_CLAIMED") {
          return res.status(409).json({ ok: false, error: "This UTR number has already been claimed by " + (check.credit.claimed_by_usn || "another order") + "." });
        }
        if (check.status === "UNDERPAID") {
          return res.status(402).json({
            ok: false,
            error: "Amount mismatch: received Rs." + check.credit.amount_inr + " for UTR " + rawUtr + ", but this module requires Rs." + requiredPrice + "."
          });
        }
        amountPaidInr = Math.round(Number(check.credit.amount_inr));
      }
      accessMethod = "UPI_UTR";
      utrNumber = rawUtr;
      utrStatus = strictOn ? "VERIFIED" : "ACCEPTED";
    }

    const namingRules = await getNamingRulesMap();
    const generatedNames = generateModuleFilenames(
      { studentName, usn, branch, section, labDate, labTime, moduleTitle: mod.title, moduleSlug: mod.slug },
      mod.filesPerDownload,
      Array.isArray(mod.slotLabels) ? mod.slotLabels : [],
      namingRules[mod.id] || null
    );
    const chosenItems = [];
    for (let slot = 1; slot <= mod.filesPerDownload; slot++) {
      const pool = mod.templates.filter((t) => t.slotIndex === slot);
      const picked = await pickClassBalancedTemplate(pool, classLabel, mod.id, slot);
      chosenItems.push({
        slotIndex: slot,
        templateId: picked.id,
        templateLabel: picked.label,
        generatedFilename: generatedNames[slot - 1]
      });
    }

    const orderToken = crypto.randomBytes(18).toString("hex");
    const ipAddress = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim().replace(/^::ffff:/i, "");
    const userAgent = String(req.headers["user-agent"] || "").slice(0, 260);
    const deviceInfo = detectDevice(userAgent);

    const createdOrder = await prisma.$transaction(async (tx) => {
      if (matchedCodeRecord) {
        const freshCode = await tx.accessCode.findUnique({ where: { id: matchedCodeRecord.id } });
        if (!freshCode || !freshCode.isActive || freshCode.usedCount >= freshCode.maxUses) {
          const e = new Error("This one-time code was just redeemed by someone else.");
          e.statusCode = 409;
          throw e;
        }
        await tx.accessCode.update({ where: { id: freshCode.id }, data: { usedCount: { increment: 1 } } });
      }

      if (accessMethod === "UPI_UTR") {
        const dupInsideTx = await tx.downloadOrder.findFirst({ where: { utrNumber } });
        if (dupInsideTx) {
          const e = new Error("This UTR number has already been used.");
          e.statusCode = 409;
          throw e;
        }
      }

      const ord = await tx.downloadOrder.create({
        data: {
          orderToken,
          studentName,
          usn,
          branch,
          section,
          classLabel,
          labDate,
          labTime,
          moduleId: mod.id,
          moduleTitle: mod.title,
          priceInr: requiredPrice,
          amountPaidInr,
          accessMethod,
          utrNumber,
          codeUsed,
          utrStatus,
          deviceInfo,
          ipAddress,
          userAgent,
          items: { create: chosenItems }
        },
        include: { items: { orderBy: { slotIndex: "asc" } } }
      });

      if (accessMethod === "UPI_UTR" && strictOn) {
        const claimed = await claimVerifiedCreditAtomic(tx, utrNumber, requiredPrice, ord.id, usn);
        if (!claimed.ok) {
          const e = new Error("Payment verification failed: UTR is already claimed or paid amount is less than Rs." + requiredPrice + ".");
          e.statusCode = 409;
          throw e;
        }
      }

      if (matchedCodeRecord) {
        await tx.accessCodeRedemption.create({
          data: { accessCodeId: matchedCodeRecord.id, usn, studentName, moduleId: mod.id, orderId: ord.id }
        });
      }

      for (const item of chosenItems) {
        await tx.pdfTemplate.update({ where: { id: item.templateId }, data: { assignedCount: { increment: 1 } } });
      }

      return ord;
    });

    return res.json({ ok: true, resumed: false, ...formatOrderFiles(createdOrder, mod) });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ ok: false, error: err.message });
    }
    res.status(500).json({ ok: false, error: "Could not unlock download. Please try again." });
  }
});

app.get("/api/download/:orderToken/:itemId", async (req, res) => {
  try {
    const { orderToken, itemId } = req.params;
    const order = await prisma.downloadOrder.findUnique({
      where: { orderToken },
      include: { items: true }
    });
    if (!order) return res.status(404).send("Invalid download link.");

    const item = order.items.find((i) => i.id === itemId);
    if (!item) return res.status(404).send("Requested file not found in this order.");

    const template = await prisma.pdfTemplate.findUnique({ where: { id: item.templateId } });
    if (!template) return res.status(404).send("Template was removed by admin.");

    const stampedBuffer = await stampStudentPdf(
      template.pdfData,
      {
        studentName: order.studentName,
        usn: order.usn,
        branch: order.branch,
        section: order.section,
        labDate: order.labDate,
        labTime: order.labTime,
        moduleTitle: order.moduleTitle,
        generatedFilename: item.generatedFilename
      },
      template.stampEnabled,
      template.stampConfig
    );

    await prisma.$transaction([
      prisma.downloadOrder.update({
        where: { id: order.id },
        data: { downloadCount: { increment: 1 } }
      }),
      prisma.downloadOrderItem.update({
        where: { id: item.id },
        data: { downloadCount: { increment: 1 } }
      })
    ]);

    const safeFilename = item.generatedFilename.replace(/[^a-zA-Z0-9._-]/g, "_");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
    res.setHeader("Content-Length", String(stampedBuffer.length));
    res.setHeader("Cache-Control", "no-store");
    res.send(stampedBuffer);
  } catch (err) {
    res.status(500).send("Error generating personalized PDF.");
  }
});

// Bundle ZIP stream for Set-of-2 / Set-of-N modules
app.get("/api/download-zip/:orderToken", async (req, res) => {
  try {
    const { orderToken } = req.params;
    const order = await prisma.downloadOrder.findUnique({
      where: { orderToken },
      include: { items: { orderBy: { slotIndex: "asc" } } }
    });
    if (!order || order.items.length === 0) return res.status(404).send("Invalid bundle link.");

    const stampedFiles = [];
    for (const item of order.items) {
      const tpl = await prisma.pdfTemplate.findUnique({ where: { id: item.templateId } });
      if (!tpl) continue;
      const buf = await stampStudentPdf(
        tpl.pdfData,
        {
          studentName: order.studentName,
          usn: order.usn,
          branch: order.branch,
          section: order.section,
          labDate: order.labDate,
          labTime: order.labTime,
          moduleTitle: order.moduleTitle,
          generatedFilename: item.generatedFilename
        },
        tpl.stampEnabled,
        tpl.stampConfig
      );
      stampedFiles.push({ item, buf });
    }

    if (stampedFiles.length === 0) return res.status(404).send("No templates available for this bundle.");

    await prisma.$transaction([
      prisma.downloadOrder.update({
        where: { id: order.id },
        data: { downloadCount: { increment: stampedFiles.length } }
      }),
      ...stampedFiles.map(({ item }) =>
        prisma.downloadOrderItem.update({
          where: { id: item.id },
          data: { downloadCount: { increment: 1 } }
        })
      )
    ]);

    const zipFilename = `${order.usn.toLowerCase()}_bundle.zip`;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${zipFilename}"`);
    res.setHeader("Cache-Control", "no-store");

    const archive = archiver("zip", { zlib: { level: 6 } });
    archive.pipe(res);
    for (const { item, buf } of stampedFiles) {
      archive.append(buf, { name: item.generatedFilename.replace(/[^a-zA-Z0-9._-]/g, "_") });
    }
    await archive.finalize();
  } catch (err) {
    res.status(500).send("Error building ZIP bundle.");
  }
});

// ---------- Admin Auth ----------
app.post("/api/admin/login", (req, res) => {
  if (!verifyPassword(req.body?.password)) {
    return res.status(401).json({ ok: false, error: "Invalid admin password." });
  }
  setAdminCookie(res);
  res.json({ ok: true });
});

app.post("/api/admin/logout", (_req, res) => {
  clearAdminCookie(res);
  res.json({ ok: true });
});

app.get("/api/admin/me", (req, res) => {
  res.json({ ok: true, authenticated: isValidSessionToken(req.cookies?.sp_portal_admin) });
});

// ---------- Admin Analytics ----------
app.get("/api/admin/stats", requireAdmin, async (_req, res) => {
  try {
    const [orders, templates] = await Promise.all([
      prisma.downloadOrder.findMany({
        orderBy: { createdAt: "desc" },
        include: { items: { orderBy: { slotIndex: "asc" } } }
      }),
      prisma.pdfTemplate.findMany({
        select: {
          id: true,
          moduleId: true,
          slotIndex: true,
          label: true,
          assignedCount: true,
          module: { select: { title: true } }
        }
      })
    ]);

    const uniqueUsns = new Set();
    let totalRevenue = 0;
    let totalFileDownloads = 0;
    let flaggedCount = 0;
    let codeBypassCount = 0;

    const byClassMap = new Map();
    const byModuleMap = new Map();
    const byDayMap = new Map();

    for (const o of orders) {
      uniqueUsns.add(o.usn);
      totalRevenue += o.amountPaidInr;
      totalFileDownloads += o.downloadCount;
      if (o.utrStatus === "FLAGGED") flaggedCount += 1;
      if (o.accessMethod === "ONE_TIME_CODE") codeBypassCount += 1;

      if (!byClassMap.has(o.classLabel)) {
        byClassMap.set(o.classLabel, {
          classLabel: o.classLabel,
          branch: o.branch,
          section: o.section,
          orders: 0,
          fileDownloads: 0,
          revenue: 0,
          usns: new Set()
        });
      }
      const c = byClassMap.get(o.classLabel);
      c.orders += 1;
      c.fileDownloads += o.downloadCount;
      c.revenue += o.amountPaidInr;
      c.usns.add(o.usn);

      if (!byModuleMap.has(o.moduleId)) {
        byModuleMap.set(o.moduleId, {
          moduleId: o.moduleId,
          moduleTitle: o.moduleTitle,
          orders: 0,
          fileDownloads: 0,
          revenue: 0
        });
      }
      const m = byModuleMap.get(o.moduleId);
      m.orders += 1;
      m.fileDownloads += o.downloadCount;
      m.revenue += o.amountPaidInr;

      const dayKey = new Date(o.createdAt).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
      byDayMap.set(dayKey, (byDayMap.get(dayKey) || 0) + 1);
    }

    const byClass = [...byClassMap.values()]
      .map((c) => ({
        classLabel: c.classLabel,
        branch: c.branch,
        section: c.section,
        orders: c.orders,
        uniqueStudents: c.usns.size,
        fileDownloads: c.fileDownloads,
        revenue: c.revenue
      }))
      .sort((a, b) => b.orders - a.orders);

    const byModule = [...byModuleMap.values()].sort((a, b) => b.orders - a.orders);
    const byDay = [...byDayMap.entries()]
      .map(([date, ordersCount]) => ({ date, orders: ordersCount }))
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-14);

    res.json({
      ok: true,
      summary: {
        totalOrders: orders.length,
        totalFileDownloads,
        uniqueStudents: uniqueUsns.size,
        totalRevenue,
        codeBypassCount,
        flaggedCount
      },
      byClass,
      byModule,
      byDay,
      variantStats: templates.map((t) => ({
        id: t.id,
        moduleTitle: t.module?.title || "",
        slotIndex: t.slotIndex,
        label: t.label,
        assignedCount: t.assignedCount
      })),
      orders: orders.map((o) => ({
        id: o.id,
        createdAt: o.createdAt,
        studentName: o.studentName,
        usn: o.usn,
        branch: o.branch,
        section: o.section,
        classLabel: o.classLabel,
        moduleId: o.moduleId,
        moduleTitle: o.moduleTitle,
        priceInr: o.priceInr,
        amountPaidInr: o.amountPaidInr,
        accessMethod: o.accessMethod,
        utrNumber: o.utrNumber,
        codeUsed: o.codeUsed,
        utrStatus: o.utrStatus,
        downloadCount: o.downloadCount,
        deviceInfo: o.deviceInfo,
        ipAddress: o.ipAddress,
        items: o.items
      }))
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to load analytics." });
  }
});

// ---------- Admin Modules ----------
app.get("/api/admin/modules", requireAdmin, async (_req, res) => {
  try {
    const modules = await prisma.module.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      include: {
        templates: {
          orderBy: [{ slotIndex: "asc" }, { createdAt: "asc" }],
          select: {
            id: true,
            slotIndex: true,
            label: true,
            originalFilename: true,
            fileSize: true,
            stampEnabled: true,
            stampConfig: true,
            isActive: true,
            assignedCount: true,
            createdAt: true
          }
        },
        _count: { select: { orders: true } }
      }
    });
    res.json({ ok: true, modules, defaultStampConfig: DEFAULT_STAMP_CONFIG });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to load modules." });
  }
});

app.post("/api/admin/modules", requireAdmin, async (req, res) => {
  try {
    const title = String(req.body?.title || "").trim();
    const subtitle = String(req.body?.subtitle || "").trim();
    const description = String(req.body?.description || "").trim();
    const noticeText = String(req.body?.noticeText || "").trim();
    const priceInr = Math.max(0, Number.parseInt(req.body?.priceInr ?? 20, 10) || 0);
    const accessMode = ["PAID_UTR", "DONATION", "FREE"].includes(req.body?.accessMode)
      ? req.body.accessMode
      : "PAID_UTR";
    const allowOneTimeCode = req.body?.allowOneTimeCode !== false;
    const filesPerDownload = Math.min(4, Math.max(1, Number.parseInt(req.body?.filesPerDownload ?? 1, 10) || 1));
    const rawLabels = Array.isArray(req.body?.slotLabels) ? req.body.slotLabels : [];
    const slotLabels = Array.from({ length: filesPerDownload }, (_, i) =>
      String(rawLabels[i] || `Slot ${i + 1} PDF`).trim()
    );

    if (!title) return res.status(400).json({ ok: false, error: "Module title is required." });

    const baseSlug = slugify(title);
    const exists = await prisma.module.findUnique({ where: { slug: baseSlug } });
    const slug = exists ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug;
    const count = await prisma.module.count();

    const mod = await prisma.module.create({
      data: {
        slug,
        title,
        subtitle,
        description,
        noticeText,
        priceInr,
        accessMode,
        allowOneTimeCode,
        filesPerDownload,
        slotLabels,
        isActive: true,
        sortOrder: count + 1
      }
    });
    res.json({ ok: true, module: mod });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to create module." });
  }
});

app.patch("/api/admin/modules/:id", requireAdmin, async (req, res) => {
  try {
    const data = {};
    if (req.body?.title !== undefined) {
      const cleanTitle = String(req.body.title).trim();
      if (!cleanTitle) return res.status(400).json({ ok: false, error: "Module name cannot be empty." });
      data.title = cleanTitle;
    }
    if (req.body?.slug !== undefined) {
      const cleanSlug = String(req.body.slug).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      if (cleanSlug) data.slug = cleanSlug;
    }
    if (req.body?.subtitle !== undefined) data.subtitle = String(req.body.subtitle).trim();
    if (req.body?.description !== undefined) data.description = String(req.body.description).trim();
    if (req.body?.noticeText !== undefined) data.noticeText = String(req.body.noticeText).trim();
    if (req.body?.priceInr !== undefined) data.priceInr = Math.max(0, Number.parseInt(req.body.priceInr, 10) || 0);
    if (["PAID_UTR", "DONATION", "FREE"].includes(req.body?.accessMode)) data.accessMode = req.body.accessMode;
    if (req.body?.allowOneTimeCode !== undefined) data.allowOneTimeCode = Boolean(req.body.allowOneTimeCode);
    if (req.body?.filesPerDownload !== undefined) {
      data.filesPerDownload = Math.min(4, Math.max(1, Number.parseInt(req.body.filesPerDownload, 10) || 1));
    }
    if (Array.isArray(req.body?.slotLabels)) data.slotLabels = req.body.slotLabels.map((s) => String(s).trim());
    if (req.body?.isActive !== undefined) data.isActive = Boolean(req.body.isActive);
    if (req.body?.sortOrder !== undefined) data.sortOrder = Number.parseInt(req.body.sortOrder, 10) || 0;

    const mod = await prisma.module.update({ where: { id: req.params.id }, data });
    res.json({ ok: true, module: mod });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to update module." });
  }
});

app.delete("/api/admin/modules/:id", requireAdmin, async (req, res) => {
  try {
    await prisma.module.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to delete module." });
  }
});

// One-click replace/sync the 5 built-in executed Lab-1 Examples PDFs
app.post("/api/admin/modules/:id/sync-seed", requireAdmin, async (req, res) => {
  try {
    const count = await syncBuiltInExamplesToModule(req.params.id, true);
    res.json({ ok: true, count });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to sync built-in PDFs." });
  }
});

// ---------- Admin PDF Templates & Calibrator ----------
app.post("/api/admin/modules/:id/templates", requireAdmin, pdfUpload.array("pdfs", 12), async (req, res) => {
  try {
    const files = req.files || [];
    if (files.length === 0) return res.status(400).json({ ok: false, error: "Attach at least one PDF file." });

    const mod = await prisma.module.findUnique({ where: { id: req.params.id } });
    if (!mod) return res.status(404).json({ ok: false, error: "Module not found." });

    const slotIndex = Math.min(mod.filesPerDownload, Math.max(1, Number.parseInt(req.body?.slotIndex ?? 1, 10) || 1));
    const stampEnabled = req.body?.stampEnabled !== "false";
    const replaceSlot = req.body?.replaceSlot === "true";
    const labelPrefix = String(req.body?.label || "").trim();

    if (replaceSlot) {
      await prisma.pdfTemplate.deleteMany({ where: { moduleId: mod.id, slotIndex } });
    }

    const created = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const baseLabel = labelPrefix
        ? (files.length > 1 ? `${labelPrefix} #${i + 1}` : labelPrefix)
        : f.originalname.replace(/\.pdf$/i, "");

      const tpl = await prisma.pdfTemplate.create({
        data: {
          moduleId: mod.id,
          slotIndex,
          label: baseLabel,
          originalFilename: f.originalname,
          pdfData: f.buffer,
          fileSize: f.size,
          stampEnabled,
          stampConfig: DEFAULT_STAMP_CONFIG,
          isActive: true
        },
        select: {
          id: true,
          slotIndex: true,
          label: true,
          originalFilename: true,
          fileSize: true,
          stampEnabled: true,
          stampConfig: true,
          isActive: true,
          assignedCount: true
        }
      });
      created.push(tpl);
    }

    res.json({ ok: true, templates: created });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || "Failed to upload PDF(s)." });
  }
});

app.patch("/api/admin/templates/:id", requireAdmin, async (req, res) => {
  try {
    const data = {};
    if (req.body?.label !== undefined) data.label = String(req.body.label).trim();
    if (req.body?.isActive !== undefined) data.isActive = Boolean(req.body.isActive);
    if (req.body?.stampEnabled !== undefined) data.stampEnabled = Boolean(req.body.stampEnabled);
    if (req.body?.slotIndex !== undefined) data.slotIndex = Math.max(1, Number.parseInt(req.body.slotIndex, 10) || 1);
    if (req.body?.stampConfig !== undefined) data.stampConfig = normalizeStampConfig(req.body.stampConfig);

    const tpl = await prisma.pdfTemplate.update({
      where: { id: req.params.id },
      data,
      select: {
        id: true,
        slotIndex: true,
        label: true,
        originalFilename: true,
        fileSize: true,
        stampEnabled: true,
        stampConfig: true,
        isActive: true
      }
    });
    res.json({ ok: true, template: tpl });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to update template." });
  }
});

app.delete("/api/admin/templates/:id", requireAdmin, async (req, res) => {
  try {
    await deleteTemplateSource(prisma, req.params.id).catch(() => {});
    await prisma.pdfTemplate.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to delete template." });
  }
});

app.get("/api/admin/templates/:id/preview", requireAdmin, async (req, res) => {
  try {
    const tpl = await prisma.pdfTemplate.findUnique({
      where: { id: req.params.id },
      include: { module: true }
    });
    if (!tpl) return res.status(404).send("Template not found.");

    const baseCfg = normalizeStampConfig(tpl.stampConfig);
    const overrideCfg = { ...baseCfg };
    const numericKeys = [
      "x", "topOffset", "lineGap", "fontSize",
      "wipeX", "wipeYOffset", "wipeWidth", "wipeHeight",
      "extraMaskPage", "extraMaskX", "extraMaskY", "extraMaskW", "extraMaskH"
    ];
    for (const k of numericKeys) {
      if (req.query[k] !== undefined && req.query[k] !== "") {
        const n = Number(req.query[k]);
        if (Number.isFinite(n)) overrideCfg[k] = n;
      }
    }
    if (req.query.extraMaskText !== undefined) {
      overrideCfg.extraMaskText = String(req.query.extraMaskText);
    }

    const stampOn = req.query.stampEnabled !== undefined ? req.query.stampEnabled !== "false" : tpl.stampEnabled;

    const stamped = await stampStudentPdf(
      tpl.pdfData,
      {
        studentName: "Aarav Sharma",
        usn: "26BTRCN999",
        branch: "CSE-General",
        section: "B",
        labDate: "30th November 2026",
        labTime: "9:00 AM-11:00 AM",
        moduleTitle: tpl.module.title,
        generatedFilename: `preview_${tpl.originalFilename}`
      },
      stampOn,
      overrideCfg
    );

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="preview_${tpl.originalFilename}"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(stamped);
  } catch (err) {
    res.status(500).send("Preview generation failed.");
  }
});

// ---------- Admin One-Time Access Codes ----------
app.get("/api/admin/codes", requireAdmin, async (_req, res) => {
  try {
    const codes = await prisma.accessCode.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        module: { select: { id: true, title: true } },
        redemptions: { orderBy: { redeemedAt: "desc" } }
      }
    });
    res.json({ ok: true, codes });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to load access codes." });
  }
});

app.post("/api/admin/codes", requireAdmin, async (req, res) => {
  try {
    const customCode = String(req.body?.code || "").trim().toUpperCase();
    const count = Math.min(25, Math.max(1, Number.parseInt(req.body?.count ?? 1, 10) || 1));
    const maxUses = Math.min(500, Math.max(1, Number.parseInt(req.body?.maxUses ?? 1, 10) || 1));
    const moduleId = req.body?.moduleId ? String(req.body.moduleId).trim() : null;
    const prefix = String(req.body?.prefix || "SP").trim().toUpperCase().replace(/[^A-Z0-9]/g, "") || "SP";
    const note = String(req.body?.note || "").trim();

    const created = [];
    if (customCode) {
      const rec = await prisma.accessCode.create({
        data: { code: customCode, moduleId, maxUses, note, isActive: true }
      });
      created.push(rec);
    } else {
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      for (let i = 0; i < count; i++) {
        let randPart = "";
        for (let j = 0; j < 6; j++) randPart += alphabet[crypto.randomInt(0, alphabet.length)];
        const genCode = `${prefix}-${randPart}`;
        const rec = await prisma.accessCode.create({
          data: { code: genCode, moduleId, maxUses, note, isActive: true }
        });
        created.push(rec);
      }
    }
    res.json({ ok: true, codes: created });
  } catch (err) {
    res.status(400).json({ ok: false, error: "Code creation failed (code may already exist)." });
  }
});

app.patch("/api/admin/codes/:id", requireAdmin, async (req, res) => {
  try {
    const data = {};
    if (req.body?.isActive !== undefined) data.isActive = Boolean(req.body.isActive);
    if (req.body?.maxUses !== undefined) data.maxUses = Math.max(1, Number.parseInt(req.body.maxUses, 10) || 1);
    const code = await prisma.accessCode.update({ where: { id: req.params.id }, data });
    res.json({ ok: true, code });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to update access code." });
  }
});

app.delete("/api/admin/codes/:id", requireAdmin, async (req, res) => {
  try {
    await prisma.accessCode.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to delete access code." });
  }
});

// ---------- Admin Orders & Excel ----------
app.patch("/api/admin/orders/:id/status", requireAdmin, async (req, res) => {
  try {
    const status = String(req.body?.utrStatus || "").toUpperCase();
    if (!["ACCEPTED", "VERIFIED", "FLAGGED"].includes(status)) {
      return res.status(400).json({ ok: false, error: "Invalid status." });
    }
    const order = await prisma.downloadOrder.update({
      where: { id: req.params.id },
      data: { utrStatus: status }
    });
    res.json({ ok: true, order });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to update order status." });
  }
});

app.delete("/api/admin/orders/:id", requireAdmin, async (req, res) => {
  try {
    await prisma.downloadOrder.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to delete order." });
  }
});

app.get("/api/admin/students", requireAdmin, async (_req, res) => {
  try {
    const [orders, ipLogs] = await Promise.all([
      prisma.downloadOrder.findMany({ orderBy: { createdAt: "desc" } }),
      prisma.$queryRawUnsafe("SELECT student_name, usn, branch, section, class_label, ip_address, event_type, created_at FROM student_ip_logs ORDER BY created_at DESC LIMIT 2000")
    ]);
    const map = new Map();
    const add = (usnRaw, nameRaw, classRaw, ipRaw, ts) => {
      const usn = String(usnRaw || "").trim().toUpperCase();
      if (!usn) return null;
      if (!map.has(usn)) {
        map.set(usn, { usn, studentName: String(nameRaw || "").trim(), classLabel: String(classRaw || "").trim(), ips: new Set(), orders: 0, downloads: 0, paidInr: 0, lastSeen: ts ? new Date(ts) : new Date(0) });
      }
      const rec = map.get(usn);
      if (nameRaw && (!rec.studentName || (ts && new Date(ts) >= rec.lastSeen))) rec.studentName = String(nameRaw).trim();
      if (classRaw && !rec.classLabel) rec.classLabel = String(classRaw).trim();
      if (ipRaw) rec.ips.add(String(ipRaw).trim());
      if (ts && new Date(ts) > rec.lastSeen) rec.lastSeen = new Date(ts);
      return rec;
    };
    for (const o of orders) {
      const r = add(o.usn, o.studentName, o.classLabel, o.ipAddress, o.createdAt);
      if (r) { r.orders += 1; r.downloads += Number(o.downloadCount || 0); r.paidInr += Number(o.amountPaidInr ?? o.priceInr ?? 0); }
    }
    for (const l of ipLogs) {
      add(l.usn, l.student_name, l.class_label, l.ip_address, l.created_at);
    }
    const students = [...map.values()].map((s) => ({ ...s, ips: [...s.ips] })).sort((a, b) => new Date(b.lastSeen || 0).getTime() - new Date(a.lastSeen || 0).getTime());
    res.json({ ok: true, students });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to load student directory." });
  }
});

app.get("/api/admin/export-students-excel", requireAdmin, async (req, res) => {
  try {
    const cls = req.query.classLabel ? String(req.query.classLabel) : "";
    const where = cls ? { classLabel: cls } : {};
    const [orders, ipLogs] = await Promise.all([
      prisma.downloadOrder.findMany({ where, orderBy: { createdAt: "desc" } }),
      cls
        ? prisma.$queryRawUnsafe("SELECT student_name, usn, branch, section, class_label, ip_address, event_type, created_at FROM student_ip_logs WHERE class_label = $1 ORDER BY created_at DESC", cls)
        : prisma.$queryRawUnsafe("SELECT student_name, usn, branch, section, class_label, ip_address, event_type, created_at FROM student_ip_logs ORDER BY created_at DESC")
    ]);
    const buffer = await buildStudentsExcel(orders, ipLogs);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", "attachment; filename=\"usn_name_ip_table_" + stamp + ".xlsx\"");
    res.send(Buffer.from(buffer));
  } catch {
    res.status(500).json({ ok: false, error: "Failed to export USN & Name Excel." });
  }
});

app.get("/api/admin/export-excel", requireAdmin, async (req, res) => {
  try {
    const where = {};
    if (req.query.classLabel) where.classLabel = String(req.query.classLabel);
    if (req.query.moduleId) where.moduleId = String(req.query.moduleId);

    const [orders, templates, accessCodes] = await Promise.all([
      prisma.downloadOrder.findMany({
        where,
        orderBy: { createdAt: "desc" },
        include: { items: { orderBy: { slotIndex: "asc" } } }
      }),
      prisma.pdfTemplate.findMany({
        select: {
          id: true,
          slotIndex: true,
          label: true,
          originalFilename: true,
          module: { select: { title: true } }
        }
      }),
      prisma.accessCode.findMany({
        orderBy: { createdAt: "desc" },
        include: {
          module: { select: { title: true } },
          redemptions: { orderBy: { redeemedAt: "desc" } }
        }
      })
    ]);

    const buffer = await buildDownloadsWorkbook(orders, templates, accessCodes);
    const stamp = new Date().toISOString().slice(0, 10);
    const suffix = req.query.classLabel
      ? `_${String(req.query.classLabel).replace(/[^a-zA-Z0-9]+/g, "_")}`
      : "";
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="sp_portal_report${suffix}_${stamp}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to generate Excel workbook." });
  }
});

// ---------- Admin Settings & QR ----------
app.get("/api/admin/naming-rules", requireAdmin, async (_req, res) => {
  try {
    const [rules, modules] = await Promise.all([
      getNamingRulesMap(),
      prisma.module.findMany({ select: { id: true, filesPerDownload: true } })
    ]);
    const resolved = {};
    for (const m of modules) {
      resolved[m.id] = normalizeNamingRule(rules[m.id], m.filesPerDownload);
    }
    res.json({ ok: true, rules: resolved });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to load naming rules." });
  }
});

app.put("/api/admin/modules/:id/naming", requireAdmin, async (req, res) => {
  try {
    const mod = await prisma.module.findUnique({ where: { id: req.params.id } });
    if (!mod) return res.status(404).json({ ok: false, error: "Module not found." });
    const rule = normalizeNamingRule(req.body, mod.filesPerDownload);
    const allRules = await getNamingRulesMap();
    allRules[mod.id] = rule;
    await prisma.appSetting.upsert({
      where: { key: "module_naming_rules" },
      update: { value: JSON.stringify(allRules) },
      create: { key: "module_naming_rules", value: JSON.stringify(allRules) }
    });
    res.json({ ok: true, rule });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to save naming rule." });
  }
});

app.post("/api/admin/modules/:id/naming-preview", requireAdmin, async (req, res) => {
  try {
    const mod = await prisma.module.findUnique({ where: { id: req.params.id } });
    if (!mod) return res.status(404).json({ ok: false, error: "Module not found." });
    const rule = normalizeNamingRule(req.body?.rule, mod.filesPerDownload);
    const labels = Array.isArray(mod.slotLabels) ? mod.slotLabels : [];
    const sample1 = generateModuleFilenames(
      { studentName: "SP", usn: "26BTRCN001", branch: "CSE-General", section: "B" },
      mod.filesPerDownload,
      labels,
      rule
    );
    const sample2 = generateModuleFilenames(
      { studentName: "Aarav Sharma", usn: "26BTRCN216", branch: "CSE-General", section: "B" },
      mod.filesPerDownload,
      labels,
      rule
    );
    res.json({ ok: true, sample1, sample2 });
  } catch {
    res.status(500).json({ ok: false, error: "Preview failed." });
  }
});

app.post("/api/webhooks/payment-alert", async (req, res) => {
  try {
    const expectedSecret = await getWebhookSecret(prisma);
    const provided = req.headers["x-webhook-secret"] || req.query?.secret || req.body?.secret || "";
    if (!timingSafeEqualStr(provided, expectedSecret)) {
      return res.status(401).json({ ok: false, error: "Invalid webhook secret." });
    }
    const items = Array.isArray(req.body?.items) ? req.body.items : [req.body];
    const recorded = [];
    const ignored = [];
    for (const item of items) {
      const r = await recordIncomingCredit(prisma, item || {});
      if (r.ok) recorded.push(r);
      else ignored.push(r.reason);
    }
    res.json({ ok: true, recordedCount: recorded.length, recorded, ignored });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Webhook processing failed." });
  }
});

app.get("/api/admin/payment-verification", requireAdmin, async (_req, res) => {
  try {
    await syncExistingOrdersToCredits(prisma);
    const [strictEnabled, webhookSecret, credits] = await Promise.all([
      getStrictPaymentEnabled(prisma),
      getWebhookSecret(prisma),
      listRecentCredits(prisma, 50)
    ]);
    res.json({ ok: true, strictEnabled, webhookSecret, credits });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to load payment verification status." });
  }
});

app.post("/api/admin/payment-verification/toggle", requireAdmin, async (req, res) => {
  try {
    const enabled = await setStrictPaymentEnabled(prisma, Boolean(req.body?.strictEnabled));
    res.json({ ok: true, strictEnabled: enabled });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to toggle verification mode." });
  }
});

app.post("/api/admin/payment-verification/manual", requireAdmin, async (req, res) => {
  try {
    const result = await recordIncomingCredit(prisma, {
      source: req.body?.rawText ? "TEST_PARSE" : "MANUAL",
      utr: req.body?.utr,
      amountInr: req.body?.amountInr,
      rawText: req.body?.rawText || "Manual admin entry",
      sender: "ADMIN"
    });
    if (!result.ok) return res.status(400).json({ ok: false, error: result.reason });
    res.json({ ok: true, credit: result });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to add credit." });
  }
});

app.delete("/api/admin/payment-verification/credits/:utr", requireAdmin, async (req, res) => {
  try {
    await deleteCreditByUtr(prisma, String(req.params.utr || ""));
    res.json({ ok: true });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to delete credit." });
  }
});

app.get("/api/orders/:orderToken/sources", async (req, res) => {
  try {
    const order = await prisma.downloadOrder.findUnique({
      where: { orderToken: req.params.orderToken },
      include: { items: { orderBy: { slotIndex: "asc" } } }
    });
    if (!order) return res.status(404).json({ ok: false, error: "Invalid order token." });
    const metaMap = await getTemplateSourceMetaMap(prisma, order.items.map((i) => i.templateId));
    const sources = {};
    for (const item of order.items) {
      const meta = metaMap.get(item.templateId);
      if (meta) {
        sources[item.id] = {
          itemId: item.id,
          filename: makeMatlabSafeFilename(item.generatedFilename, order.usn),
          downloadUrl: "/api/download-source/" + order.orderToken + "/" + item.id,
          fileSize: meta.fileSize
        };
      }
    }
    res.json({ ok: true, sources });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to check source files." });
  }
});

app.get("/api/download-source/:orderToken/:itemId", async (req, res) => {
  try {
    const { orderToken, itemId } = req.params;
    const order = await prisma.downloadOrder.findUnique({
      where: { orderToken },
      include: { items: true }
    });
    if (!order) return res.status(404).send("Invalid download link.");
    const item = order.items.find((i) => i.id === itemId);
    if (!item) return res.status(404).send("Requested item not found in this order.");
    const src = await getTemplateSource(prisma, item.templateId);
    if (!src) return res.status(404).send("No MATLAB source (.m) file attached to this variant.");
    const personalized = personalizeMatlabSource(src.source_code, {
      studentName: order.studentName,
      usn: order.usn,
      branch: order.branch,
      section: order.section,
      labDate: order.labDate,
      labTime: order.labTime
    });
    const safeName = makeMatlabSafeFilename(item.generatedFilename, order.usn);
    const buf = Buffer.from(personalized, "utf8");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=\"" + safeName + "\"" );
    res.setHeader("Content-Length", String(buf.length));
    res.setHeader("Cache-Control", "no-store");
    res.send(buf);
  } catch {
    res.status(500).send("Error generating personalized MATLAB source file.");
  }
});

app.get("/api/admin/template-sources", requireAdmin, async (_req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe(
      "SELECT template_id, original_filename, file_size, updated_at FROM template_source_files"
    );
    const sources = {};
    for (const r of rows) {
      sources[r.template_id] = {
        originalFilename: r.original_filename,
        fileSize: Number(r.file_size || 0),
        updatedAt: r.updated_at
      };
    }
    res.json({ ok: true, sources });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to load template sources." });
  }
});

app.post("/api/admin/templates/:id/source", requireAdmin, sourceUpload.single("source"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, error: "Choose a .m file first." });
    const tpl = await prisma.pdfTemplate.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!tpl) return res.status(404).json({ ok: false, error: "PDF template not found." });
    const sourceText = req.file.buffer.toString("utf8");
    const saved = await upsertTemplateSource(prisma, tpl.id, req.file.originalname, sourceText);
    res.json({ ok: true, source: saved });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || "Failed to upload .m file." });
  }
});

app.post("/api/admin/modules/:id/sources-bulk", requireAdmin, sourceUpload.array("sources", 12), async (req, res) => {
  try {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ ok: false, error: "Select one or more .m files." });
    const templates = await prisma.pdfTemplate.findMany({
      where: { moduleId: req.params.id },
      select: { id: true, label: true, originalFilename: true }
    });
    const normStem = (name) => String(name || "").toLowerCase().replace(/\.(pdf|m)$/i, "").replace(/-\d+$/, "").replace(/[^a-z0-9]+/g, "");
    const variantNum = (name) => { const m = String(name || "").match(/variant[\s_-]*(\d+)/i); return m ? m[1] : ""; };
    const matched = [];
    const unmatched = [];
    for (const f of files) {
      const fStem = normStem(f.originalname);
      const fVar = variantNum(f.originalname);
      let hit = templates.find((t) => normStem(t.originalFilename) === fStem || normStem(t.label) === fStem);
      if (!hit && fVar) {
        const varHits = templates.filter((t) => variantNum(t.originalFilename) === fVar || variantNum(t.label) === fVar);
        if (varHits.length === 1) hit = varHits[0];
      }
      if (hit) {
        await upsertTemplateSource(prisma, hit.id, f.originalname, f.buffer.toString("utf8"));
        matched.push({ source: f.originalname, template: hit.label });
      } else {
        unmatched.push(f.originalname);
      }
    }
    res.json({ ok: true, matched, unmatched });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || "Bulk .m upload failed." });
  }
});

app.get("/api/admin/templates/:id/source/preview", requireAdmin, async (req, res) => {
  try {
    const src = await getTemplateSource(prisma, req.params.id);
    if (!src) return res.status(404).send("No .m file attached to this variant.");
    const sample = personalizeMatlabSource(src.source_code, {
      studentName: "Aarav Sharma",
      usn: "26BTRCN999",
      branch: "CSE-General",
      section: "B",
      labDate: "11th December 2026",
      labTime: "1:00 PM-3:00 PM"
    });
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.send(sample);
  } catch {
    res.status(500).send("Preview failed.");
  }
});

app.delete("/api/admin/templates/:id/source", requireAdmin, async (req, res) => {
  try {
    await deleteTemplateSource(prisma, req.params.id);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to remove .m file." });
  }
});

app.get("/api/admin/module-badges", requireAdmin, async (_req, res) => {
  try {
    res.json({ ok: true, badges: await getModuleBadgesMap() });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to load module badges." });
  }
});

app.put("/api/admin/modules/:id/badge", requireAdmin, async (req, res) => {
  try {
    const mod = await prisma.module.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!mod) return res.status(404).json({ ok: false, error: "Module not found." });
    const all = await getModuleBadgesMap();
    const prevBadge = all[mod.id] || {};
    const isOngoing = req.body?.isOngoing !== undefined ? Boolean(req.body.isOngoing) : Boolean(prevBadge.isOngoing);
    const label = req.body?.label !== undefined ? (String(req.body.label || "ONGOING").trim().slice(0, 24) || "ONGOING") : String(prevBadge.label || "ONGOING");
    const isDeadline = req.body?.isDeadline !== undefined ? Boolean(req.body.isDeadline) : Boolean(prevBadge.isDeadline);
    const deadlineLabel = req.body?.deadlineLabel !== undefined ? (String(req.body.deadlineLabel || "DEADLINE TODAY").trim().slice(0, 28) || "DEADLINE TODAY") : String(prevBadge.deadlineLabel || "DEADLINE TODAY");
    all[mod.id] = { isOngoing, label, isDeadline, deadlineLabel };
    await prisma.appSetting.upsert({
      where: { key: "module_badges" },
      update: { value: JSON.stringify(all) },
      create: { key: "module_badges", value: JSON.stringify(all) }
    });
    res.json({ ok: true, badge: all[mod.id] });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to save ongoing badge." });
  }
});

app.put("/api/admin/templates/:id/fields", requireAdmin, async (req, res) => {
  try {
    const tpl = await prisma.pdfTemplate.findUnique({ where: { id: req.params.id }, select: { id: true, stampConfig: true } });
    if (!tpl) return res.status(404).json({ ok: false, error: "PDF template not found." });
    const prev = (tpl.stampConfig && typeof tpl.stampConfig === "object") ? tpl.stampConfig : {};
    const next = {
      ...prev,
      showName: req.body?.showName !== false,
      showUsn: req.body?.showUsn !== false,
      showBranch: req.body?.showBranch !== false,
      showSection: req.body?.showSection !== false,
      showDate: req.body?.showDate !== false,
      showTime: req.body?.showTime !== false,
      branchLabel: req.body?.branchLabel === "Class" ? "Class" : "Branch",
      wipeMode: ["full", "auto", "4", "5", "6"].includes(String(req.body?.wipeMode || "")) ? String(req.body.wipeMode) : "full"
    };
    await prisma.pdfTemplate.update({ where: { id: tpl.id }, data: { stampConfig: next } });
    res.json({ ok: true, stampConfig: next });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to update PDF field visibility." });
  }
});

app.put("/api/admin/modules/:id/fields", requireAdmin, async (req, res) => {
  try {
    const tpls = await prisma.pdfTemplate.findMany({ where: { moduleId: req.params.id }, select: { id: true, stampConfig: true } });
    for (const tpl of tpls) {
      const prev = (tpl.stampConfig && typeof tpl.stampConfig === "object") ? tpl.stampConfig : {};
      const next = {
        ...prev,
        showName: req.body?.showName !== false,
        showUsn: req.body?.showUsn !== false,
        showBranch: req.body?.showBranch !== false,
        showSection: req.body?.showSection !== false,
        showDate: req.body?.showDate !== false,
        showTime: req.body?.showTime !== false,
        branchLabel: req.body?.branchLabel === "Class" ? "Class" : "Branch",
        wipeMode: ["full", "auto", "4", "5", "6"].includes(String(req.body?.wipeMode || "")) ? String(req.body.wipeMode) : "full"
      };
      await prisma.pdfTemplate.update({ where: { id: tpl.id }, data: { stampConfig: next } });
    }
    res.json({ ok: true, updatedCount: tpls.length });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to apply field visibility to module." });
  }
});

const recoverAttempts = new Map();
function checkRecoverRateLimit(key) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const rec = recoverAttempts.get(key);
  if (!rec || now - rec.firstAt > windowMs) {
    return { blocked: false };
  }
  if (rec.fails >= 8) {
    const mins = Math.max(1, Math.ceil((windowMs - (now - rec.firstAt)) / 60000));
    return { blocked: true, mins };
  }
  return { blocked: false };
}
function recordRecoverFail(key) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const rec = recoverAttempts.get(key);
  if (!rec || now - rec.firstAt > windowMs) {
    recoverAttempts.set(key, { fails: 1, firstAt: now });
  } else {
    rec.fails += 1;
  }
}

app.post("/api/orders/recover", async (req, res) => {
  try {
    const usn = String(req.body?.usn || "").trim().toUpperCase();
    const last4 = String(req.body?.utrLast4 || "").replace(/\D/g, "");
    if (!/^[A-Z0-9]{5,20}$/.test(usn)) {
      return res.status(400).json({ ok: false, error: "Enter a valid alphanumeric USN." });
    }
    if (!/^\d{4}$/.test(last4)) {
      return res.status(400).json({ ok: false, error: "Enter the exact last 4 digits of your 12-digit UTR." });
    }

    const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim().replace(/^::ffff:/i, "") || "unknown";
    const ipKey = "ip:" + ip;
    const usnKey = "usn:" + usn;
    const limIp = checkRecoverRateLimit(ipKey);
    const limUsn = checkRecoverRateLimit(usnKey);
    if (limIp.blocked || limUsn.blocked) {
      const waitMins = Math.max(limIp.mins || 0, limUsn.mins || 0, 1);
      return res.status(429).json({ ok: false, error: "Too many failed attempts. Try again in " + waitMins + " min." });
    }

    const orders = await prisma.downloadOrder.findMany({
      where: { usn, utrStatus: { not: "FLAGGED" } },
      orderBy: { createdAt: "desc" },
      include: {
        items: { orderBy: { slotIndex: "asc" } },
        module: { select: { title: true, slotLabels: true } }
      }
    });

    const matchedPaid = orders.some((o) => /^\d{12}$/.test(String(o.utrNumber || "")) && String(o.utrNumber).endsWith(last4));
    if (!matchedPaid) {
      recordRecoverFail(ipKey);
      recordRecoverFail(usnKey);
      return res.status(404).json({ ok: false, error: "No unlocked orders matched that USN + last 4 UTR digits." });
    }

    recoverAttempts.delete(usnKey);
    const allTplIds = orders.flatMap((o) => o.items.map((i) => i.templateId));
    const srcMetaMap = await getTemplateSourceMetaMap(prisma, allTplIds);

    const seenModules = new Set();
    const unlockedOrders = [];
    for (const ord of orders) {
      const modKey = ord.moduleId || ord.id;
      if (seenModules.has(modKey)) continue;
      seenModules.add(modKey);
      const slotLabels = Array.isArray(ord.module?.slotLabels) ? ord.module.slotLabels : [];
      const files = ord.items.map((item) => {
        const meta = srcMetaMap.get(item.templateId);
        return {
          itemId: item.id,
          slotLabel: slotLabels[item.slotIndex - 1] || ("File " + item.slotIndex),
          filename: item.generatedFilename,
          downloadUrl: "/api/download/" + ord.orderToken + "/" + item.id,
          sourceUrl: meta ? ("/api/download-source/" + ord.orderToken + "/" + item.id) : null,
          sourceFilename: meta ? makeMatlabSafeFilename(item.generatedFilename, ord.usn) : null
        };
      });
      unlockedOrders.push({
        orderId: ord.id,
        moduleTitle: ord.module?.title || ord.moduleTitle,
        createdAt: ord.createdAt,
        utrMasked: /^\d{12}$/.test(String(ord.utrNumber || "")) ? ("********" + String(ord.utrNumber).slice(-4)) : (ord.utrNumber || "FREE"),
        files
      });
    }

    res.json({ ok: true, studentName: orders[0]?.studentName || "", usn, orders: unlockedOrders });
  } catch {
    res.status(500).json({ ok: false, error: "Recovery lookup failed. Please retry." });
  }
});


// SP_UPGRADE_ROUTES_START
app.get("/api/admin/module-badges", requireAdmin, async (_req, res) => {
  try {
    const row = await prisma.appSetting.findUnique({ where: { key: "module_badges" } });
    let badges = {};
    try { badges = row?.value ? JSON.parse(row.value) : {}; } catch (_) { badges = {}; }
    res.json({ ok: true, badges });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to load module badges." });
  }
});

app.post("/api/admin/module-badges/:id/deadline", requireAdmin, async (req, res) => {
  try {
    const modId = String(req.params.id || "").trim();
    if (!modId) return res.status(400).json({ ok: false, error: "Missing module id." });
    const row = await prisma.appSetting.findUnique({ where: { key: "module_badges" } });
    let all = {};
    try { all = row?.value ? JSON.parse(row.value) : {}; } catch (_) { all = {}; }
    const prev = all[modId] || {};
    const isDeadline = Boolean(req.body?.isDeadline);
    const deadlineLabel = String(req.body?.deadlineLabel || "DEADLINE TODAY").trim().slice(0, 28) || "DEADLINE TODAY";
    all[modId] = {
      isOngoing: Boolean(prev.isOngoing),
      label: String(prev.label || "ONGOING"),
      isDeadline,
      deadlineLabel,
    };
    await prisma.appSetting.upsert({
      where: { key: "module_badges" },
      update: { value: JSON.stringify(all) },
      create: { key: "module_badges", value: JSON.stringify(all) },
    });
    res.json({ ok: true, badge: all[modId] });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to save deadline badge." });
  }
});

app.post("/api/admin/settings/theme", requireAdmin, async (req, res) => {
  try {
    const baseTheme = req.body?.base_theme === "dark" ? "dark" : "light";
    const version = String(Date.now());
    await prisma.appSetting.upsert({
      where: { key: "base_theme" },
      update: { value: baseTheme },
      create: { key: "base_theme", value: baseTheme },
    });
    await prisma.appSetting.upsert({
      where: { key: "base_theme_version" },
      update: { value: version },
      create: { key: "base_theme_version", value: version },
    });
    res.json({ ok: true, base_theme: baseTheme, base_theme_version: version });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to save base theme." });
  }
});
// SP_UPGRADE_ROUTES_END

app.get("/api/admin/settings", requireAdmin, async (_req, res) => {
  try {
    res.json({ ok: true, settings: await getSettingsMap() });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to load settings." });
  }
});

app.post("/api/admin/settings", requireAdmin, async (req, res) => {
  try {
    const allowed = [
      "portal_title",
      "portal_subtitle",
      "upi_id",
      "upi_name",
      "default_branch",
      "default_date",
      "default_time",
      "donation_title",
      "donation_message"
    ];
    for (const key of allowed) {
      if (req.body?.[key] !== undefined) {
        await prisma.appSetting.upsert({
          where: { key },
          update: { value: String(req.body[key]).trim() },
          create: { key, value: String(req.body[key]).trim() }
        });
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to save settings." });
  }
});

app.post("/api/admin/settings/qr", requireAdmin, imageUpload.single("qr"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, error: "Select a QR image first." });
    const dataUrl = `data:${req.file.mimetype};base64,${req.file.buffer.toString("base64")}`;
    await prisma.appSetting.upsert({
      where: { key: "qr_image_data_url" },
      update: { value: dataUrl },
      create: { key: "qr_image_data_url", value: dataUrl }
    });
    res.json({ ok: true, qrImageDataUrl: dataUrl });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to upload QR image." });
  }
});

app.delete("/api/admin/settings/qr", requireAdmin, async (_req, res) => {
  try {
    await prisma.appSetting.upsert({
      where: { key: "qr_image_data_url" },
      update: { value: "" },
      create: { key: "qr_image_data_url", value: "" }
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to remove QR image." });
  }
});

app.use((err, _req, res, _next) => {
  if (err) return res.status(400).json({ ok: false, error: err.message || "Bad request." });
});

const PORT = Number(process.env.PORT || 3000);

ensureInitialSeed()
  .then(async () => {
    await ensureVerifiedCreditsTable(prisma);
    await syncExistingOrdersToCredits(prisma);
    await ensureStudentIpLogsTable();
    await ensureTemplateSourceTable(prisma);
    await migrateStaleSeedDateTime();
    await getWebhookSecret(prisma);
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`SP Lab Portal listening on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to boot server:", err);
    process.exit(1);
  });
