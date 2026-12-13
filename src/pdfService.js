import crypto from "node:crypto";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

export const DEFAULT_STAMP_CONFIG = {
  x: 31,
  topOffset: 47.88,
  lineGap: 23,
  fontSize: 11,
  wipeX: 26,
  wipeYOffset: 12,
  wipeWidth: 556,
  wipeHeight: 144,
  extraMaskPage: 0,
  extraMaskX: 0,
  extraMaskY: 0,
  extraMaskW: 0,
  extraMaskH: 0,
  extraMaskText: ""
};

function toWinAnsiSafe(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "")
    .trim();
}

export function normalizeStampConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const num = (v, fb) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fb;
  };
  return {
    x: num(src.x, DEFAULT_STAMP_CONFIG.x),
    topOffset: num(src.topOffset, DEFAULT_STAMP_CONFIG.topOffset),
    lineGap: num(src.lineGap, DEFAULT_STAMP_CONFIG.lineGap),
    fontSize: num(src.fontSize, DEFAULT_STAMP_CONFIG.fontSize),
    wipeX: num(src.wipeX, DEFAULT_STAMP_CONFIG.wipeX),
    wipeYOffset: num(src.wipeYOffset, DEFAULT_STAMP_CONFIG.wipeYOffset),
    wipeWidth: num(src.wipeWidth, DEFAULT_STAMP_CONFIG.wipeWidth),
    wipeHeight: num(src.wipeHeight, DEFAULT_STAMP_CONFIG.wipeHeight),
    extraMaskPage: Math.max(0, Math.floor(num(src.extraMaskPage, 0))),
    extraMaskX: num(src.extraMaskX, 0),
    extraMaskY: num(src.extraMaskY, 0),
    extraMaskW: num(src.extraMaskW, 0),
    extraMaskH: num(src.extraMaskH, 0),
    extraMaskText: toWinAnsiSafe(src.extraMaskText || ""),
    showName: src.showName !== false,
    showUsn: src.showUsn !== false,
    showBranch: src.showBranch !== false,
    showSection: src.showSection !== false,
    showDate: src.showDate !== false,
    showTime: src.showTime !== false,
    branchLabel: src.branchLabel === "Class" ? "Class" : "Branch",
    wipeMode: ["full", "auto", "4", "5", "6"].includes(String(src.wipeMode || "")) ? String(src.wipeMode) : "full"
  };
}

export function generateStudentFilenames(studentName, usn, totalFiles, slotLabels = []) {
  const cleanFull = toWinAnsiSafe(studentName).toLowerCase().replace(/[^a-z0-9]/g, "") || "student";
  const cleanFirst = toWinAnsiSafe(studentName).toLowerCase().split(/\s+/)[0].replace(/[^a-z0-9]/g, "") || cleanFull;
  const cleanUsn = toWinAnsiSafe(usn).toLowerCase().replace(/[^a-z0-9]/g, "") || "000";
  const lastThree = cleanUsn.slice(-3);

  const singlePool = [
    `${cleanFull}${lastThree}.pdf`,
    `${cleanFirst}${lastThree}.pdf`,
    `${cleanUsn}.pdf`,
    `${cleanFirst}_${lastThree}.pdf`,
    `${cleanFull}.pdf`,
    `homework1_${lastThree}.pdf`,
    `hw1_${cleanFirst}.pdf`,
    `matlab_lab1_${lastThree}.pdf`
  ];

  if (totalFiles <= 1) {
    return [singlePool[crypto.randomInt(0, singlePool.length)]];
  }

  const pairTemplates = [
    (i) => `${cleanFull}${lastThree}_part${i}.pdf`,
    (i) => `${cleanFirst}${lastThree}_${i === 1 ? "exercises" : i === 2 ? "lab2" : "part" + i}.pdf`,
    (i) => `${cleanUsn}_${i === 1 ? "lab1_ex" : i === 2 ? "lab2" : "file" + i}.pdf`,
    (i) => `${cleanFirst}_hw${i}.pdf`,
    (i) => `homework${i}_${lastThree}.pdf`,
    (i) => `${cleanFirst}${lastThree}_${i}.pdf`
  ];

  const chosenStyle = pairTemplates[crypto.randomInt(0, pairTemplates.length)];
  return Array.from({ length: totalFiles }, (_, idx) => {
    const slotNum = idx + 1;
    const candidate = chosenStyle(slotNum);
    return candidate || `file${slotNum}_${lastThree}.pdf`;
  });
}

export async function stampStudentPdf(pdfBytes, details, stampEnabled = true, stampConfig = null) {
  const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });

  const safeName = toWinAnsiSafe(details.studentName);
  const safeUsn = toWinAnsiSafe(details.usn).toUpperCase();
  const safeBranch = toWinAnsiSafe(details.branch);
  const safeSection = toWinAnsiSafe(details.section).toUpperCase();
  const safeDate = toWinAnsiSafe(details.labDate);
  const safeTime = toWinAnsiSafe(details.labTime);
  const safeTitle = toWinAnsiSafe(details.generatedFilename || (safeName + "_" + safeUsn)).replace(/\.pdf$/i, "");

  const rawCfg = stampConfig && typeof stampConfig === "object" ? stampConfig : {};
  const cfg = { ...normalizeStampConfig(rawCfg), ...rawCfg };

  const showName = cfg.showName !== false;
  const showUsn = cfg.showUsn !== false;
  const showBranch = cfg.showBranch !== false;
  const showSection = cfg.showSection !== false;
  const showDate = cfg.showDate !== false;
  const showTime = cfg.showTime !== false;
  const branchLabel = cfg.branchLabel === "Class" ? "Class" : "Branch";

  const lines = [];
  if (showName) lines.push("Name: " + safeName);
  if (showUsn) lines.push("USN: " + safeUsn);
  if (showBranch) lines.push(branchLabel + ": " + safeBranch);
  if (showSection) lines.push("Section: " + safeSection);
  if (showDate) lines.push("Date: " + safeDate);
  if (showTime) lines.push("Time: " + safeTime);

  if (stampEnabled && pdfDoc.getPageCount() > 0 && lines.length > 0) {
    const page = pdfDoc.getPage(0);
    const { width, height } = page.getSize();

    const x = Number.isFinite(Number(cfg.x)) ? Number(cfg.x) : 31;
    const topOffset = Number.isFinite(Number(cfg.topOffset)) ? Number(cfg.topOffset) : 47.88;
    const lineGap = Number.isFinite(Number(cfg.lineGap)) ? Number(cfg.lineGap) : 23;
    const fontSize = Number.isFinite(Number(cfg.fontSize)) ? Number(cfg.fontSize) : 11;
    const wipeX = Number.isFinite(Number(cfg.wipeX)) ? Number(cfg.wipeX) : 26;
    const wipeYOffset = Number.isFinite(Number(cfg.wipeYOffset)) ? Number(cfg.wipeYOffset) : 12;
    const wipeWidth = Number.isFinite(Number(cfg.wipeWidth)) ? Math.min(width - wipeX, Number(cfg.wipeWidth)) : Math.max(300, width - 56);
    const yStart = height - topOffset;

    const wipeMode = String(cfg.wipeMode || "full");
    let wipeLines = 6;
    if (wipeMode === "auto") wipeLines = lines.length;
    else if (wipeMode === "4" || wipeMode === "5" || wipeMode === "6") wipeLines = Number(wipeMode);
    const wipeHeight = (wipeLines === 6 && Number.isFinite(Number(cfg.wipeHeight)))
      ? Number(cfg.wipeHeight)
      : Math.max(24, (wipeLines - 1) * lineGap + fontSize + wipeYOffset + 12);
    const wipeY = Number.isFinite(Number(cfg.wipeY))
      ? Number(cfg.wipeY)
      : Math.max(0, yStart - (wipeLines - 1) * lineGap - wipeYOffset);

    page.drawRectangle({
      x: wipeX,
      y: wipeY,
      width: wipeWidth,
      height: wipeHeight,
      color: rgb(1, 1, 1)
    });

    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const textColor = rgb(0.12941, 0.12941, 0.12941);

    lines.forEach((line, idx) => {
      page.drawText(line, {
        x,
        y: yStart - idx * lineGap,
        size: fontSize,
        font,
        color: textColor
      });
    });

    const extraPage = Number(cfg.extraMaskPage || 0);
    const extraW = Number(cfg.extraMaskW || 0);
    const extraH = Number(cfg.extraMaskH || 0);
    if (extraPage > 0 && extraPage <= pdfDoc.getPageCount() && extraW > 0 && extraH > 0) {
      const targetPage = pdfDoc.getPage(extraPage - 1);
      targetPage.drawRectangle({
        x: Number(cfg.extraMaskX || 0),
        y: Number(cfg.extraMaskY || 0),
        width: extraW,
        height: extraH,
        color: rgb(1, 1, 1)
      });
      if (cfg.extraMaskText) {
        const replaced = String(cfg.extraMaskText)
          .replace(/\{\{NAME\}\}/gi, safeName)
          .replace(/\{\{USN\}\}/gi, safeUsn)
          .replace(/\{\{FIRSTNAME\}\}/gi, safeName.split(/\s+/)[0] || safeName);
        targetPage.drawText(replaced, {
          x: Number(cfg.extraMaskX || 0) + 2,
          y: Number(cfg.extraMaskY || 0) + 3,
          size: Math.max(8, fontSize - 1),
          font,
          color: textColor
        });
      }
    }
  }

  pdfDoc.setTitle(safeTitle);
  pdfDoc.setAuthor(safeName);
  pdfDoc.setSubject(toWinAnsiSafe(details.moduleTitle) + " - " + safeUsn);
  pdfDoc.setCreator("MATLAB Live Editor");
  pdfDoc.setProducer("MATLAB");
  pdfDoc.setCreationDate(new Date());
  pdfDoc.setModificationDate(new Date());

  const outputBytes = await pdfDoc.save();
  return Buffer.from(outputBytes);
}

// === CUSTOM NOMENCLATURE ENGINE ===
export const DEFAULT_RANDOM_COMBO_POOL = [
  "{firstname}{USN}",
  "{USN}{FirstName}",
  "{fullname}{usn}",
  "{fullusn}",
  "{fullname}{usn3}",
  "{usn}_{firstname}",
  "{firstname}_{usn3}",
  "{FullName}{usn3}",
  "{fullusn}_{fullname}",
  "{firstname}_lab{slot}",
  "{fullname}_hw{slot}"
];

export function getDefaultNamingRule(filesPerDownload = 1) {
  if (Number(filesPerDownload) > 1) {
    return {
      mode: "RANDOM_COMBO",
      pattern: "{fullname}{usn3}_{slot}",
      randomPool: [...DEFAULT_RANDOM_COMBO_POOL],
      forceLowercase: false
    };
  }
  return {
    mode: "FIXED",
    pattern: "{fullname}{usn3}",
    randomPool: [...DEFAULT_RANDOM_COMBO_POOL],
    forceLowercase: true
  };
}

export function normalizeNamingRule(raw, filesPerDownload = 1) {
  const def = getDefaultNamingRule(filesPerDownload);
  if (!raw || typeof raw !== "object") return def;
  const mode = raw.mode === "FIXED" || raw.mode === "RANDOM_COMBO" ? raw.mode : def.mode;
  const pattern = String(raw.pattern ?? def.pattern).trim() || def.pattern;
  let pool = def.randomPool;
  if (Array.isArray(raw.randomPool)) {
    pool = raw.randomPool.map((s) => String(s).trim()).filter(Boolean);
  } else if (typeof raw.randomPool === "string") {
    pool = raw.randomPool.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
  }
  if (pool.length === 0) pool = [...def.randomPool];
  return {
    mode,
    pattern,
    randomPool: pool,
    forceLowercase: raw.forceLowercase !== undefined ? Boolean(raw.forceLowercase) : def.forceLowercase
  };
}

function titleCaseToken(word) {
  const clean = String(word || "").replace(/[^a-zA-Z0-9]/g, "");
  if (!clean) return "";
  return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
}

function renderFilenamePattern(pattern, ctx, forceLowercase) {
  const rawName = toWinAnsiSafe(ctx.studentName || "student");
  const words = rawName.split(/\s+/).map((w) => w.replace(/[^a-zA-Z0-9]/g, "")).filter(Boolean);
  const firstRaw = words[0] || "student";
  const lastRaw = words.length > 1 ? words[words.length - 1] : firstRaw;
  const fullRaw = words.join("") || "student";
  const initialsRaw = words.map((w) => w[0]).join("") || firstRaw[0] || "s";

  const usnRaw = toWinAnsiSafe(ctx.usn || "000").replace(/[^a-zA-Z0-9]/g, "") || "000";
  const usn3Raw = usnRaw.slice(-3);
  const branchRaw = toWinAnsiSafe(ctx.branch || "cse").replace(/[^a-zA-Z0-9]/g, "") || "cse";
  const sectionRaw = toWinAnsiSafe(ctx.section || "a").replace(/[^a-zA-Z0-9]/g, "") || "a";
  const slotNum = String(ctx.slotIndex || 1);
  const slotNameRaw = toWinAnsiSafe(ctx.slotLabel || ("pdf" + slotNum)).replace(/[^a-zA-Z0-9]/g, "") || ("pdf" + slotNum);

  const tokens = {
    fullname: fullRaw.toLowerCase(),
    FullName: words.map(titleCaseToken).join("") || "Student",
    FULLNAME: fullRaw.toUpperCase(),
    name: firstRaw.toLowerCase(),
    Name: titleCaseToken(firstRaw),
    NAME: firstRaw.toUpperCase(),
    firstname: firstRaw.toLowerCase(),
    FirstName: titleCaseToken(firstRaw),
    FIRSTNAME: firstRaw.toUpperCase(),
    lastname: lastRaw.toLowerCase(),
    LastName: titleCaseToken(lastRaw),
    LASTNAME: lastRaw.toUpperCase(),
    initials: initialsRaw.toLowerCase(),
    INITIALS: initialsRaw.toUpperCase(),
    usn: usnRaw.toLowerCase(),
    USN: usnRaw.toUpperCase(),
    fullusn: usnRaw.toLowerCase(),
    FullUSN: usnRaw.toUpperCase(),
    FULLUSN: usnRaw.toUpperCase(),
    usn3: usn3Raw.toLowerCase(),
    USN3: usn3Raw.toUpperCase(),
    branch: branchRaw.toLowerCase(),
    BRANCH: branchRaw.toUpperCase(),
    section: sectionRaw.toLowerCase(),
    SECTION: sectionRaw.toUpperCase(),
    slot: slotNum,
    slotname: slotNameRaw.toLowerCase(),
    SlotName: titleCaseToken(slotNameRaw)
  };

  let base = String(pattern || "{fullname}{usn3}").replace(/\.pdf$/i, "");
  base = base.replace(/\{([a-zA-Z0-9]+)\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(tokens, key)) return tokens[key];
    const lowerKey = key.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(tokens, lowerKey)) return tokens[lowerKey];
    return match;
  });

  base = base.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/_+/g, "_").replace(/^[_-]+|[_-]+$/g, "");
  if (!base) base = tokens.fullname + tokens.usn3;
  if (forceLowercase) base = base.toLowerCase();
  return base;
}

function shuffleCrypto(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function generateModuleFilenames(details, totalFiles = 1, slotLabels = [], rawRule = null) {
  const count = Math.max(1, Number(totalFiles) || 1);
  const rule = normalizeNamingRule(rawRule, count);
  const usedLower = new Set();
  const results = [];

  const fallbackPool = [
    "{fullname}{usn3}_part{slot}",
    "{usn}_lab{slot}",
    "{firstname}_{usn}_{slot}",
    "{usn3}_{fullname}_{slot}",
    "{fullname}_file{slot}"
  ];

  const ensureUnique = (base, slotIndex) => {
    let candidate = base;
    let attempt = 0;
    while (usedLower.has(candidate.toLowerCase())) {
      attempt += 1;
      candidate = attempt === 1 ? base + "_" + slotIndex : base + "_" + slotIndex + "_" + attempt;
    }
    usedLower.add(candidate.toLowerCase());
    return candidate + ".pdf";
  };

  if (rule.mode === "FIXED") {
    const perSlotPatterns = rule.pattern.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
    for (let i = 0; i < count; i++) {
      const slotIndex = i + 1;
      const pat = perSlotPatterns[i] || perSlotPatterns[0] || "{fullname}{usn3}";
      const base = renderFilenamePattern(
        pat,
        { ...details, slotIndex, slotLabel: slotLabels[i] || ("PDF" + slotIndex) },
        rule.forceLowercase
      );
      results.push(ensureUnique(base, slotIndex));
    }
    return results;
  }

  const shuffledUser = shuffleCrypto(rule.randomPool);
  const shuffledFallback = shuffleCrypto(fallbackPool);

  for (let i = 0; i < count; i++) {
    const slotIndex = i + 1;
    const ctx = { ...details, slotIndex, slotLabel: slotLabels[i] || ("PDF" + slotIndex) };
    let chosenBase = null;

    for (const pat of [...shuffledUser, ...shuffledFallback]) {
      const candidate = renderFilenamePattern(pat, ctx, rule.forceLowercase);
      if (!usedLower.has(candidate.toLowerCase())) {
        chosenBase = candidate;
        break;
      }
    }

    if (!chosenBase) {
      chosenBase = renderFilenamePattern("{fullname}{usn3}_{slot}", ctx, rule.forceLowercase);
    }
    results.push(ensureUnique(chosenBase, slotIndex));
  }

  return results;
}
