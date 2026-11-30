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
    extraMaskText: toWinAnsiSafe(src.extraMaskText || "")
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
  const safeTitle = toWinAnsiSafe(details.generatedFilename || `${safeName}_${safeUsn}`).replace(/\.pdf$/i, "");

  const cfg = normalizeStampConfig(stampConfig);

  if (stampEnabled && pdfDoc.getPageCount() > 0) {
    const page = pdfDoc.getPage(0);
    const { width, height } = page.getSize();

    const yStart = height - cfg.topOffset;
    const wipeY = Math.max(0, yStart - cfg.lineGap * 5 - cfg.wipeYOffset);
    const wipeWidth = Math.min(width - cfg.wipeX, cfg.wipeWidth);

    page.drawRectangle({
      x: cfg.wipeX,
      y: wipeY,
      width: wipeWidth,
      height: cfg.wipeHeight,
      color: rgb(1, 1, 1)
    });

    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const textColor = rgb(0.12941, 0.12941, 0.12941);

    const lines = [
      `Name: ${safeName}`,
      `USN: ${safeUsn}`,
      `Branch: ${safeBranch}`,
      `Section: ${safeSection}`,
      `Date: ${safeDate}`,
      `Time: ${safeTime}`
    ];

    lines.forEach((line, idx) => {
      page.drawText(line, {
        x: cfg.x,
        y: yStart - idx * cfg.lineGap,
        size: cfg.fontSize,
        font,
        color: textColor
      });
    });

    if (cfg.extraMaskPage > 0 && cfg.extraMaskPage <= pdfDoc.getPageCount() && cfg.extraMaskW > 0 && cfg.extraMaskH > 0) {
      const targetPage = pdfDoc.getPage(cfg.extraMaskPage - 1);
      targetPage.drawRectangle({
        x: cfg.extraMaskX,
        y: cfg.extraMaskY,
        width: cfg.extraMaskW,
        height: cfg.extraMaskH,
        color: rgb(1, 1, 1)
      });
      if (cfg.extraMaskText) {
        const replaced = cfg.extraMaskText
          .replace(/\{\{NAME\}\}/gi, safeName)
          .replace(/\{\{USN\}\}/gi, safeUsn)
          .replace(/\{\{FIRSTNAME\}\}/gi, safeName.split(/\s+/)[0] || safeName);
        targetPage.drawText(replaced, {
          x: cfg.extraMaskX + 2,
          y: cfg.extraMaskY + 3,
          size: Math.max(8, cfg.fontSize - 1),
          font,
          color: textColor
        });
      }
    }
  }

  const jitterMs = crypto.randomInt(60_000, 1_800_000);
  const stampDate = new Date(Date.now() - jitterMs);

  pdfDoc.setTitle(safeTitle);
  pdfDoc.setAuthor(safeName);
  pdfDoc.setSubject(`${toWinAnsiSafe(details.moduleTitle)} - ${safeUsn}`);
  pdfDoc.setCreator("MATLAB Live Editor");
  pdfDoc.setProducer("MATLAB");
  pdfDoc.setCreationDate(stampDate);
  pdfDoc.setModificationDate(stampDate);

  const outputBytes = await pdfDoc.save();
  return Buffer.from(outputBytes);
}
