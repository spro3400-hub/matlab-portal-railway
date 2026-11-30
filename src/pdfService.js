import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

function toWinAnsiSafe(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "")
    .trim();
}

export function generateRandomFilename(studentName, usn, slotIndex, totalFiles) {
  const cleanName = toWinAnsiSafe(studentName).toLowerCase().replace(/[^a-z0-9]/g, "") || "student";
  const firstName = toWinAnsiSafe(studentName).toLowerCase().split(/\s+/)[0].replace(/[^a-z0-9]/g, "") || cleanName;
  const cleanUsn = toWinAnsiSafe(usn).toLowerCase().replace(/[^a-z0-9]/g, "") || "000";
  const lastThree = cleanUsn.slice(-3);

  const singlePatterns = [
    `${cleanName}${lastThree}`,
    `${firstName}${lastThree}`,
    `${cleanUsn}`,
    `${firstName}_${lastThree}`,
    `${cleanName}_lab`
  ];

  const multiSuffixes = [
    ["part1", "part2", "part3", "part4"],
    ["ex", "lab2", "lab3", "lab4"],
    ["1", "2", "3", "4"],
    ["a", "b", "c", "d"]
  ];

  const base = singlePatterns[Math.floor(Math.random() * singlePatterns.length)];
  if (totalFiles > 1) {
    const suffixSet = multiSuffixes[Math.floor(Math.random() * multiSuffixes.length)];
    const suffix = suffixSet[slotIndex - 1] || `file${slotIndex}`;
    return `${base}_${suffix}.pdf`;
  }
  return `${base}.pdf`;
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

  if (stampEnabled && pdfDoc.getPageCount() > 0) {
    const page = pdfDoc.getPage(0);
    const { width, height } = page.getSize();
    const cfg = stampConfig && typeof stampConfig === "object" ? stampConfig : {};

    const x = Number.isFinite(cfg.x) ? cfg.x : 31;
    const topOffset = Number.isFinite(cfg.topOffset) ? cfg.topOffset : 47.88;
    const lineGap = Number.isFinite(cfg.lineGap) ? cfg.lineGap : 23;
    const fontSize = Number.isFinite(cfg.fontSize) ? cfg.fontSize : 11;
    const wipeX = Number.isFinite(cfg.wipeX) ? cfg.wipeX : 26;
    const wipeHeight = Number.isFinite(cfg.wipeHeight) ? cfg.wipeHeight : 144;
    const wipeY = Number.isFinite(cfg.wipeY) ? cfg.wipeY : Math.max(0, height - topOffset - lineGap * 5 - 12);
    const wipeWidth = Number.isFinite(cfg.wipeWidth) ? cfg.wipeWidth : Math.max(300, width - 56);

    page.drawRectangle({
      x: wipeX,
      y: wipeY,
      width: wipeWidth,
      height: wipeHeight,
      color: rgb(1, 1, 1)
    });

    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const textColor = rgb(0.12941, 0.12941, 0.12941);
    const yStart = height - topOffset;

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
        x,
        y: yStart - idx * lineGap,
        size: fontSize,
        font,
        color: textColor
      });
    });
  }

  pdfDoc.setTitle(safeTitle);
  pdfDoc.setAuthor(safeName);
  pdfDoc.setSubject(`${toWinAnsiSafe(details.moduleTitle)} - ${safeUsn}`);
  pdfDoc.setCreator("MATLAB Live Editor");
  pdfDoc.setProducer("MATLAB");
  pdfDoc.setCreationDate(new Date());
  pdfDoc.setModificationDate(new Date());

  const outputBytes = await pdfDoc.save();
  return Buffer.from(outputBytes);
}
