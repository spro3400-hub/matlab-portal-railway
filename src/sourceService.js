const MATLAB_RESERVED = new Set([
  "break", "case", "catch", "classdef", "continue", "else", "elseif", "end",
  "for", "function", "global", "if", "otherwise", "parfor", "persistent",
  "return", "spmd", "switch", "try", "while", "sin", "cos", "tan", "plot",
  "diff", "solve", "dsolve", "eig", "inv", "det", "rank", "roots", "sym",
  "syms", "help", "clear", "clc", "disp"
]);

export async function ensureTemplateSourceTable(prisma) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS template_source_files (
      template_id TEXT PRIMARY KEY,
      original_filename TEXT NOT NULL,
      source_code TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export function makeMatlabSafeFilename(generatedPdfFilename, usn = "000") {
  let base = String(generatedPdfFilename || "").trim().replace(/\.(pdf|m)$/i, "");
  base = base.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  if (!base || !/^[a-zA-Z]/.test(base)) {
    const cleanUsn = String(usn || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase() || "script";
    base = "lab_" + (base || cleanUsn);
  }
  if (MATLAB_RESERVED.has(base.toLowerCase())) {
    base = base + "_lab";
  }
  return base.slice(0, 63) + ".m";
}

export function personalizeMatlabSource(rawSource, details) {
  const clean = (v) => String(v || "").replace(/[\r\n]+/g, " ").trim();
  const fieldMap = {
    name: { label: "Name", value: clean(details.studentName) },
    usn: { label: "USN", value: clean(details.usn).toUpperCase() },
    branch: { label: "Branch", value: clean(details.branch) },
    class: { label: "Class", value: clean(details.branch) },
    section: { label: "Section", value: clean(details.section).toUpperCase() },
    date: { label: "Date", value: clean(details.labDate) },
    time: { label: "Time", value: clean(details.labTime) }
  };

  const lines = String(rawSource || "").split(/\r?\n/);
  const updated = lines.map((line, idx) => {
    if (idx >= 15) return line;
    const m = line.match(/^(\s*%\[text\]\s*|\s*%\s*)(Name|USN|Branch|Class|Section|Date|Time)\s*:.*$/i);
    if (!m) return line;
    const prefix = m[1];
    const key = m[2].toLowerCase();
    const entry = fieldMap[key];
    return entry ? `${prefix}${entry.label}: ${entry.value}` : line;
  });

  return updated.join("\n");
}

export async function upsertTemplateSource(prisma, templateId, originalFilename, sourceCode) {
  const text = String(sourceCode || "");
  const fileSize = Buffer.byteLength(text, "utf8");
  const safeOrig = String(originalFilename || "script.m").slice(0, 180);
  await prisma.$executeRawUnsafe(
    `INSERT INTO template_source_files (template_id, original_filename, source_code, file_size, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (template_id) DO UPDATE SET
       original_filename = EXCLUDED.original_filename,
       source_code = EXCLUDED.source_code,
       file_size = EXCLUDED.file_size,
       updated_at = NOW()`,
    templateId,
    safeOrig,
    text,
    fileSize
  );
  return { templateId, originalFilename: safeOrig, fileSize };
}

export async function getTemplateSource(prisma, templateId) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT template_id, original_filename, source_code, file_size, updated_at
     FROM template_source_files WHERE template_id = $1`,
    templateId
  );
  return rows[0] || null;
}

export async function getTemplateSourceMetaMap(prisma, templateIds = []) {
  const ids = [...new Set((templateIds || []).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  const rows = await prisma.$queryRawUnsafe(
    `SELECT template_id, original_filename, file_size, updated_at
     FROM template_source_files WHERE template_id = ANY($1::text[])`,
    ids
  );
  for (const r of rows) {
    map.set(r.template_id, {
      originalFilename: r.original_filename,
      fileSize: Number(r.file_size || 0),
      updatedAt: r.updated_at
    });
  }
  return map;
}

export async function deleteTemplateSource(prisma, templateId) {
  await prisma.$executeRawUnsafe(
    `DELETE FROM template_source_files WHERE template_id = $1`,
    templateId
  );
}
