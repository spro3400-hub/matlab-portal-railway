import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cookieParser from "cookie-parser";
import multer from "multer";
import { prisma } from "./db.js";
import { verifyPassword, setAdminCookie, clearAdminCookie, requireAdmin, isValidSessionToken } from "./auth.js";
import { generateRandomFilename, stampStudentPdf } from "./pdfService.js";
import { buildDownloadsWorkbook } from "./excelService.js";
import { ensureInitialSeed } from "./seed.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "5mb" }));
app.use(cookieParser());
app.use(express.static(PUBLIC_DIR));

const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => {
    const isPdf = file.mimetype === "application/pdf" || file.originalname.toLowerCase().endsWith(".pdf");
    cb(isPdf ? null : new Error("Only PDF files are allowed."), isPdf);
  }
});

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const isImg = /^image\/(png|jpeg|jpg|webp)$/.test(file.mimetype);
    cb(isImg ? null : new Error("Only PNG, JPG, or WebP images are allowed."), isImg);
  }
});

const BLOCKED_UTRS = new Set([
  "000000000000", "111111111111", "222222222222", "333333333333",
  "444444444444", "555555555555", "666666666666", "777777777777",
  "888888888888", "999999999999", "123456789012", "987654321098",
  "123456123456", "123123123123", "012345678901"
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

async function getSettingsMap() {
  const rows = await prisma.appSetting.findMany();
  const map = {};
  for (const r of rows) map[r.key] = r.value;
  return map;
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.get("/admin", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "admin.html"));
});

app.get("/api/public/config", async (_req, res) => {
  try {
    const [settings, modules] = await Promise.all([
      getSettingsMap(),
      prisma.module.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        include: {
          templates: {
            where: { isActive: true },
            select: { id: true, slotIndex: true }
          }
        }
      })
    ]);

    const publicModules = modules.map((m) => {
      const slotCounts = {};
      for (let s = 1; s <= m.filesPerDownload; s++) slotCounts[s] = 0;
      for (const t of m.templates) {
        if (slotCounts[t.slotIndex] !== undefined) slotCounts[t.slotIndex] += 1;
      }
      const ready = Object.values(slotCounts).every((c) => c > 0);
      return {
        id: m.id,
        slug: m.slug,
        title: m.title,
        description: m.description,
        priceInr: m.priceInr,
        filesPerDownload: m.filesPerDownload,
        slotLabels: Array.isArray(m.slotLabels) ? m.slotLabels : ["PDF File"],
        slotCounts,
        ready
      };
    });

    res.json({
      ok: true,
      settings: {
        upiId: settings.upi_id || "",
        upiName: settings.upi_name || "SP",
        qrImageDataUrl: settings.qr_image_data_url || "",
        defaultBranch: settings.default_branch || "CSE-General",
        defaultDate: settings.default_date || "25th November 2026",
        defaultTime: settings.default_time || "9:00 AM-11:00 AM"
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
    const labDate = String(req.body?.labDate || "").trim();
    const labTime = String(req.body?.labTime || "").trim();
    const moduleId = String(req.body?.moduleId || "").trim();
    const rawUtr = String(req.body?.utrNumber || "").replace(/\s+/g, "");

    if (!studentName || !usn || !branch || !section || !labDate || !labTime || !moduleId) {
      return res.status(400).json({ ok: false, error: "Please fill in all required student fields." });
    }
    if (!/^[A-Z0-9]{5,20}$/.test(usn)) {
      return res.status(400).json({ ok: false, error: "Enter a valid alphanumeric USN." });
    }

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
      return res.status(404).json({ ok: false, error: "Selected module is unavailable." });
    }

    const utrNumber = mod.priceInr > 0 ? rawUtr : (rawUtr || "FREE");
    if (mod.priceInr > 0 && !isValidUtr(utrNumber)) {
      return res.status(400).json({ ok: false, error: "Enter a valid 12-digit numeric UPI UTR number." });
    }

    const existingForStudent = await prisma.downloadOrder.findFirst({
      where: { usn, moduleId: mod.id },
      orderBy: { createdAt: "desc" },
      include: { items: { orderBy: { slotIndex: "asc" } } }
    });

    if (existingForStudent) {
      await prisma.downloadOrder.update({
        where: { id: existingForStudent.id },
        data: {
          studentName,
          branch,
          section,
          classLabel: `${branch} - Section ${section}`,
          labDate,
          labTime
        }
      });

      const slotLabels = Array.isArray(mod.slotLabels) ? mod.slotLabels : [];
      return res.json({
        ok: true,
        resumed: true,
        orderToken: existingForStudent.orderToken,
        files: existingForStudent.items.map((item) => ({
          itemId: item.id,
          slotIndex: item.slotIndex,
          slotLabel: slotLabels[item.slotIndex - 1] || `File ${item.slotIndex}`,
          filename: item.generatedFilename,
          downloadUrl: `/api/download/${existingForStudent.orderToken}/${item.id}`
        }))
      });
    }

    if (mod.priceInr > 0) {
      const duplicateUtr = await prisma.downloadOrder.findFirst({
        where: { utrNumber }
      });
      if (duplicateUtr) {
        return res.status(409).json({
          ok: false,
          error: "This UTR number has already been used by another student."
        });
      }
    }

    const chosenItems = [];
    for (let slot = 1; slot <= mod.filesPerDownload; slot++) {
      const pool = mod.templates.filter((t) => t.slotIndex === slot);
      if (pool.length === 0) {
        return res.status(400).json({
          ok: false,
          error: `Module is missing PDF templates in Slot ${slot}. Contact admin.`
        });
      }
      const picked = pool[crypto.randomInt(0, pool.length)];
      chosenItems.push({
        slotIndex: slot,
        templateId: picked.id,
        templateLabel: picked.label,
        generatedFilename: generateRandomFilename(studentName, usn, slot, mod.filesPerDownload)
      });
    }

    const orderToken = crypto.randomBytes(16).toString("hex");
    const classLabel = `${branch} - Section ${section}`;
    const ipAddress = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();

    const order = await prisma.downloadOrder.create({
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
        priceInr: mod.priceInr,
        utrNumber,
        utrStatus: mod.priceInr === 0 ? "VERIFIED" : "ACCEPTED",
        ipAddress,
        userAgent: String(req.headers["user-agent"] || "").slice(0, 250),
        items: { create: chosenItems }
      },
      include: { items: { orderBy: { slotIndex: "asc" } } }
    });

    const slotLabels = Array.isArray(mod.slotLabels) ? mod.slotLabels : [];
    res.json({
      ok: true,
      resumed: false,
      orderToken: order.orderToken,
      files: order.items.map((item) => ({
        itemId: item.id,
        slotIndex: item.slotIndex,
        slotLabel: slotLabels[item.slotIndex - 1] || `File ${item.slotIndex}`,
        filename: item.generatedFilename,
        downloadUrl: `/api/download/${order.orderToken}/${item.id}`
      }))
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to unlock module. Please retry." });
  }
});

app.get("/api/download/:orderToken/:itemId", async (req, res) => {
  try {
    const { orderToken, itemId } = req.params;
    const order = await prisma.downloadOrder.findUnique({
      where: { orderToken },
      include: { items: true }
    });

    if (!order) {
      return res.status(404).send("Invalid or expired download link.");
    }

    const item = order.items.find((i) => i.id === itemId);
    if (!item) {
      return res.status(404).send("File not found in this order.");
    }

    const template = await prisma.pdfTemplate.findUnique({
      where: { id: item.templateId }
    });

    if (!template) {
      return res.status(404).send("Underlying template PDF was removed by admin.");
    }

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

app.post("/api/admin/login", (req, res) => {
  const { password } = req.body || {};
  if (!verifyPassword(password)) {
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
  const authed = isValidSessionToken(req.cookies?.hw_admin_session);
  res.json({ ok: true, authenticated: authed });
});

app.get("/api/admin/stats", requireAdmin, async (_req, res) => {
  try {
    const orders = await prisma.downloadOrder.findMany({
      orderBy: { createdAt: "desc" },
      include: { items: { orderBy: { slotIndex: "asc" } } }
    });

    const uniqueUsns = new Set();
    let totalRevenue = 0;
    let totalFileDownloads = 0;
    let flaggedCount = 0;
    const byClassMap = new Map();
    const byModuleMap = new Map();

    for (const o of orders) {
      uniqueUsns.add(o.usn);
      totalRevenue += o.priceInr;
      totalFileDownloads += o.downloadCount;
      if (o.utrStatus === "FLAGGED") flaggedCount += 1;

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
      c.revenue += o.priceInr;
      c.usns.add(o.usn);

      if (!byModuleMap.has(o.moduleTitle)) {
        byModuleMap.set(o.moduleTitle, {
          moduleTitle: o.moduleTitle,
          orders: 0,
          fileDownloads: 0,
          revenue: 0
        });
      }
      const m = byModuleMap.get(o.moduleTitle);
      m.orders += 1;
      m.fileDownloads += o.downloadCount;
      m.revenue += o.priceInr;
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

    res.json({
      ok: true,
      summary: {
        totalOrders: orders.length,
        totalFileDownloads,
        uniqueStudents: uniqueUsns.size,
        totalRevenue,
        flaggedCount
      },
      byClass,
      byModule,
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
        utrNumber: o.utrNumber,
        utrStatus: o.utrStatus,
        downloadCount: o.downloadCount,
        ipAddress: o.ipAddress,
        items: o.items
      }))
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to load analytics." });
  }
});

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
            createdAt: true
          }
        },
        _count: { select: { orders: true } }
      }
    });
    res.json({ ok: true, modules });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to load modules." });
  }
});

app.post("/api/admin/modules", requireAdmin, async (req, res) => {
  try {
    const title = String(req.body?.title || "").trim();
    const description = String(req.body?.description || "").trim();
    const priceInr = Math.max(0, Number.parseInt(req.body?.priceInr ?? 20, 10) || 0);
    const filesPerDownload = Math.min(4, Math.max(1, Number.parseInt(req.body?.filesPerDownload ?? 1, 10) || 1));
    const rawLabels = Array.isArray(req.body?.slotLabels) ? req.body.slotLabels : [];
    const slotLabels = Array.from({ length: filesPerDownload }, (_, i) =>
      String(rawLabels[i] || `Slot ${i + 1} PDF`).trim()
    );

    if (!title) {
      return res.status(400).json({ ok: false, error: "Module title is required." });
    }

    const baseSlug = slugify(title);
    const existingSlug = await prisma.module.findUnique({ where: { slug: baseSlug } });
    const slug = existingSlug ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug;
    const count = await prisma.module.count();

    const mod = await prisma.module.create({
      data: {
        slug,
        title,
        description,
        priceInr,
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
    const { id } = req.params;
    const data = {};
    if (req.body?.title !== undefined) data.title = String(req.body.title).trim();
    if (req.body?.description !== undefined) data.description = String(req.body.description).trim();
    if (req.body?.priceInr !== undefined) data.priceInr = Math.max(0, Number.parseInt(req.body.priceInr, 10) || 0);
    if (req.body?.filesPerDownload !== undefined) {
      data.filesPerDownload = Math.min(4, Math.max(1, Number.parseInt(req.body.filesPerDownload, 10) || 1));
    }
    if (Array.isArray(req.body?.slotLabels)) data.slotLabels = req.body.slotLabels.map((s) => String(s).trim());
    if (req.body?.isActive !== undefined) data.isActive = Boolean(req.body.isActive);

    const mod = await prisma.module.update({ where: { id }, data });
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

app.post("/api/admin/modules/:id/templates", requireAdmin, pdfUpload.array("pdfs", 10), async (req, res) => {
  try {
    const { id } = req.params;
    const files = req.files || [];
    if (files.length === 0) {
      return res.status(400).json({ ok: false, error: "Please attach at least one PDF file." });
    }

    const mod = await prisma.module.findUnique({ where: { id } });
    if (!mod) {
      return res.status(404).json({ ok: false, error: "Module not found." });
    }

    const slotIndex = Math.min(mod.filesPerDownload, Math.max(1, Number.parseInt(req.body?.slotIndex ?? 1, 10) || 1));
    const stampEnabled = req.body?.stampEnabled !== "false";
    const labelPrefix = String(req.body?.label || "").trim();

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
          isActive: true
        },
        select: {
          id: true,
          slotIndex: true,
          label: true,
          originalFilename: true,
          fileSize: true,
          stampEnabled: true,
          isActive: true,
          createdAt: true
        }
      });
      created.push(tpl);
    }

    res.json({ ok: true, templates: created });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || "Failed to upload PDF template(s)." });
  }
});

app.patch("/api/admin/templates/:id", requireAdmin, async (req, res) => {
  try {
    const data = {};
    if (req.body?.label !== undefined) data.label = String(req.body.label).trim();
    if (req.body?.isActive !== undefined) data.isActive = Boolean(req.body.isActive);
    if (req.body?.stampEnabled !== undefined) data.stampEnabled = Boolean(req.body.stampEnabled);
    if (req.body?.slotIndex !== undefined) data.slotIndex = Math.max(1, Number.parseInt(req.body.slotIndex, 10) || 1);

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

    const stamped = await stampStudentPdf(
      tpl.pdfData,
      {
        studentName: "Test Student",
        usn: "26BTRCN999",
        branch: "CSE-General",
        section: "B",
        labDate: "30th November 2026",
        labTime: "9:00 AM-11:00 AM",
        moduleTitle: tpl.module.title,
        generatedFilename: `preview_${tpl.originalFilename}`
      },
      tpl.stampEnabled,
      tpl.stampConfig
    );

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="preview_${tpl.originalFilename}"`);
    res.send(stamped);
  } catch (err) {
    res.status(500).send("Preview generation failed.");
  }
});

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

app.get("/api/admin/export-excel", requireAdmin, async (req, res) => {
  try {
    const where = {};
    if (req.query.classLabel) where.classLabel = String(req.query.classLabel);
    if (req.query.moduleId) where.moduleId = String(req.query.moduleId);

    const orders = await prisma.downloadOrder.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: { items: { orderBy: { slotIndex: "asc" } } }
    });

    const buffer = await buildDownloadsWorkbook(orders);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="homework_downloads_${stamp}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to export Excel file." });
  }
});

app.get("/api/admin/settings", requireAdmin, async (_req, res) => {
  try {
    const settings = await getSettingsMap();
    res.json({ ok: true, settings });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to load settings." });
  }
});

app.post("/api/admin/settings", requireAdmin, async (req, res) => {
  try {
    const allowed = ["upi_id", "upi_name", "default_branch", "default_date", "default_time"];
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
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Please select a QR image." });
    }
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

app.use((err, _req, res, _next) => {
  if (err) {
    return res.status(400).json({ ok: false, error: err.message || "Bad request." });
  }
});

const PORT = Number(process.env.PORT || 3000);

ensureInitialSeed()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Portal server running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Startup failed:", err);
    process.exit(1);
  });
