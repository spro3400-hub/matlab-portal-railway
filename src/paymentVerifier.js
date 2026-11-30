import crypto from "node:crypto";

const CREDIT_HINTS = /\b(credited|received|deposited|incoming|credit\s+alert|has\s+paid\s+you|payment\s+received|cr\b|cr\.)/i;
const STRONG_DEBIT_HINTS = /(?:a\/c|account)\s*[x*\d]*\s*(?:is|has\s+been)?\s*debited|\bdebited\s+(?:from|by|with|for|towards)\b|\byou\s+(?:have\s+)?paid\b|\bsent\s+(?:rs\.?|inr|₹)|\bwithdrawn\b|\bspent\s+on\b/i;
const BALANCE_CLAUSE = /(?:avl\.?\s*bal(?:ance)?|avail(?:able)?\.?\s*bal(?:ance)?|clr\.?\s*bal(?:ance)?|clear\s*bal(?:ance)?|closing\s*bal(?:ance)?|total\s*bal(?:ance)?|net\s*bal(?:ance)?|a\/c\s*bal(?:ance)?|curr(?:ent)?\s*bal(?:ance)?|updated\s*bal(?:ance)?|\bbal(?:ance)?)(?:\s+(?:is|of|as\s+on\s+[^\d:\n]{0,25}))?\s*[:=\-]?\s*(?:rs\.?|inr|₹)?\s*[0-9][0-9,]*(?:\.[0-9]{1,2})?/gi;

export async function ensureVerifiedCreditsTable(prisma) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS verified_credits (
      utr TEXT PRIMARY KEY,
      amount_inr DOUBLE PRECISION NOT NULL,
      source TEXT NOT NULL,
      sources TEXT NOT NULL DEFAULT '',
      sender TEXT NOT NULL DEFAULT '',
      raw_text TEXT NOT NULL DEFAULT '',
      received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      claimed_by_order_id TEXT,
      claimed_by_usn TEXT,
      claimed_at TIMESTAMPTZ
    )
  `);
}

export async function syncExistingOrdersToCredits(prisma) {
  const unclaimed = await prisma.$queryRawUnsafe(
    `SELECT utr FROM verified_credits WHERE claimed_by_order_id IS NULL`
  );
  if (!unclaimed.length) return 0;

  const utrs = unclaimed.map((r) => r.utr).filter(Boolean);
  const matchedOrders = await prisma.downloadOrder.findMany({
    where: { utrNumber: { in: utrs } },
    select: { id: true, usn: true, utrNumber: true, createdAt: true }
  });

  let synced = 0;
  for (const ord of matchedOrders) {
    const res = await prisma.$queryRawUnsafe(
      `UPDATE verified_credits
       SET claimed_by_order_id = $1, claimed_by_usn = $2, claimed_at = COALESCE(claimed_at, $3)
       WHERE utr = $4 AND claimed_by_order_id IS NULL
       RETURNING utr`,
      ord.id,
      ord.usn,
      ord.createdAt,
      ord.utrNumber
    );
    if (res.length > 0) synced += 1;
  }
  return synced;
}

export async function getStrictPaymentEnabled(prisma) {
  const row = await prisma.appSetting.findUnique({ where: { key: "strict_payment_verification" } });
  if (!row) return true;
  return row.value === "true";
}

export async function setStrictPaymentEnabled(prisma, enabled) {
  const val = enabled ? "true" : "false";
  await prisma.appSetting.upsert({
    where: { key: "strict_payment_verification" },
    update: { value: val },
    create: { key: "strict_payment_verification", value: val }
  });
  return enabled;
}

export async function getWebhookSecret(prisma) {
  if (process.env.PAYMENT_WEBHOOK_SECRET && process.env.PAYMENT_WEBHOOK_SECRET.trim().length >= 8) {
    return process.env.PAYMENT_WEBHOOK_SECRET.trim();
  }
  const existing = await prisma.appSetting.findUnique({ where: { key: "payment_webhook_secret" } });
  if (existing && existing.value && existing.value.length >= 8) {
    return existing.value;
  }
  const generated = crypto.randomBytes(24).toString("hex");
  await prisma.appSetting.upsert({
    where: { key: "payment_webhook_secret" },
    update: { value: generated },
    create: { key: "payment_webhook_secret", value: generated }
  });
  return generated;
}

export function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function parseBankCreditAlert(rawText, subject = "") {
  const combined = `${String(subject || "")}\n${String(rawText || "")}`.trim();
  if (!combined) return { ok: false, reason: "Empty alert text" };

  if (!CREDIT_HINTS.test(combined)) {
    return { ok: false, reason: "Not a credit alert (no credit keyword)" };
  }
  if (STRONG_DEBIT_HINTS.test(combined)) {
    return { ok: false, reason: "Ignored outgoing debit alert" };
  }

  // Strip Avl Bal / Available Balance / Total Bal clauses BEFORE extracting amount
  const stripped = combined.replace(BALANCE_CLAUSE, " ");

  let amountInr = NaN;
  const amountPatterns = [
    /(?:credited|received|deposited)\s*(?:with|by|for|of|an?\s+amount\s+of)?\s*[:=\-]?\s*(?:rs\.?|inr|₹)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i,
    /(?:rs\.?|inr|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:\/-)?\s*(?:has\s+been\s+|is\s+|was\s+)?(?:credited|received|deposited)/i,
    /([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:rs\.?|inr|₹)\s*(?:has\s+been\s+|is\s+|was\s+)?(?:credited|received|deposited)/i,
    /(?:amount|amt)\s*[:=\-]?\s*(?:rs\.?|inr|₹)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i,
    /(?:rs\.?|inr|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i
  ];
  for (const re of amountPatterns) {
    const m = stripped.match(re);
    if (m && m[1]) {
      const parsed = Number.parseFloat(m[1].replace(/,/g, ""));
      if (Number.isFinite(parsed) && parsed > 0) {
        amountInr = parsed;
        break;
      }
    }
  }
  if (!Number.isFinite(amountInr) || amountInr <= 0) {
    return { ok: false, reason: "Could not parse credit amount" };
  }

  let utr = "";
  const utrPatterns = [
    /(?:utr|rrn|upi\s*ref(?:\s*no\.?)?|ref(?:erence)?(?:\s*no\.?|\s*id)?|txn(?:\s*id|\s*ref)?|imps\s*ref|refno)\s*[:#./\-\s]{0,6}(\d{12})\b/i,
    /UPI\/(?:CR\/|DR\/|P2[AM]\/)?(\d{12})\b/i
  ];
  for (const re of utrPatterns) {
    const m = combined.match(re);
    if (m && m[1]) {
      utr = m[1];
      break;
    }
  }

  if (!utr) {
    const all12 = [...combined.matchAll(/(?<!\d)(\d{12})(?!\d)/g)].map((m) => m[1]);
    const filtered = all12.filter((num) => !/^(\d)\1{11}$/.test(num) && !/^91[6-9]\d{9}$/.test(num));
    if (filtered.length > 0) utr = filtered[0];
  }

  if (!/^\d{12}$/.test(utr)) {
    return { ok: false, reason: "Could not find 12-digit UTR/RRN" };
  }

  return { ok: true, utr, amountInr };
}

export async function recordIncomingCredit(prisma, payload) {
  const source = String(payload?.source || "SMS").toUpperCase().replace(/[^A-Z0-9_]/g, "") || "SMS";
  const sender = String(payload?.sender || "").slice(0, 120);
  const rawText = String(payload?.text || payload?.rawText || "").slice(0, 1500);
  const subject = String(payload?.subject || "").slice(0, 200);

  let utr = String(payload?.utr || "").replace(/\D/g, "");
  let amountInr = Number(payload?.amountInr);

  if (!/^\d{12}$/.test(utr) || !Number.isFinite(amountInr) || amountInr <= 0) {
    const parsed = parseBankCreditAlert(rawText, subject);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    utr = parsed.utr;
    amountInr = parsed.amountInr;
  }

  // Check if this UTR was already used in DownloadOrder before credit arrived
  const existingOrder = await prisma.downloadOrder.findFirst({
    where: { utrNumber: utr },
    select: { id: true, usn: true, createdAt: true }
  });

  const existingRows = await prisma.$queryRawUnsafe(
    `SELECT utr, sources, amount_inr, claimed_by_order_id FROM verified_credits WHERE utr = $1`,
    utr
  );

  if (existingRows.length > 0) {
    const prev = existingRows[0];
    const parts = new Set(String(prev.sources || "").split(",").filter(Boolean));
    parts.add(source);
    const mergedSources = [...parts].join(",");
    const prevAmt = Number(prev.amount_inr);
    // Conservative merge: never let a balance misread inflate a smaller verified amount
    const finalAmt = (Number.isFinite(prevAmt) && prevAmt > 0)
      ? Math.min(prevAmt, amountInr)
      : amountInr;
    await prisma.$executeRawUnsafe(
      `UPDATE verified_credits
       SET sources = $1,
           amount_inr = $2,
           claimed_by_order_id = COALESCE(claimed_by_order_id, $3),
           claimed_by_usn = COALESCE(claimed_by_usn, $4),
           claimed_at = COALESCE(claimed_at, $5)
       WHERE utr = $6`,
      mergedSources,
      finalAmt,
      existingOrder ? existingOrder.id : null,
      existingOrder ? existingOrder.usn : null,
      existingOrder ? existingOrder.createdAt : null,
      utr
    );
    return { ok: true, utr, amountInr: finalAmt, sources: mergedSources, duplicateChannel: true };
  }

  await prisma.$executeRawUnsafe(
    `INSERT INTO verified_credits (utr, amount_inr, source, sources, sender, raw_text, claimed_by_order_id, claimed_by_usn, claimed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    utr,
    amountInr,
    source,
    source,
    sender,
    (subject ? subject + " | " : "") + rawText,
    existingOrder ? existingOrder.id : null,
    existingOrder ? existingOrder.usn : null,
    existingOrder ? existingOrder.createdAt : null
  );
  return { ok: true, utr, amountInr, sources: source, duplicateChannel: false };
}

export async function checkCreditForUnlock(prisma, utr, requiredInr) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT utr, amount_inr, source, sources, received_at, claimed_by_order_id, claimed_by_usn
     FROM verified_credits WHERE utr = $1`,
    utr
  );
  if (rows.length === 0) return { status: "PENDING", credit: null };
  const credit = rows[0];
  if (credit.claimed_by_order_id) return { status: "ALREADY_CLAIMED", credit };
  if (Number(credit.amount_inr) + 0.001 < Number(requiredInr)) {
    return { status: "UNDERPAID", credit };
  }
  return { status: "READY", credit };
}

export async function claimVerifiedCredit(prisma, utr, orderId, usn) {
  const rows = await prisma.$queryRawUnsafe(
    `UPDATE verified_credits
     SET claimed_by_order_id = $1, claimed_by_usn = $2, claimed_at = NOW()
     WHERE utr = $3 AND claimed_by_order_id IS NULL
     RETURNING utr, amount_inr`,
    orderId,
    usn,
    utr
  );
  return rows.length > 0;
}

export async function claimVerifiedCreditAtomic(tx, utr, requiredInr, orderId, usn) {
  const rows = await tx.$queryRawUnsafe(
    `UPDATE verified_credits
     SET claimed_by_order_id = $1, claimed_by_usn = $2, claimed_at = NOW()
     WHERE utr = $3
       AND claimed_by_order_id IS NULL
       AND amount_inr + 0.001 >= $4
     RETURNING utr, amount_inr, sources`,
    orderId,
    usn,
    utr,
    Number(requiredInr)
  );
  if (rows.length === 0) return { ok: false };
  return { ok: true, utr: rows[0].utr, amountInr: Number(rows[0].amount_inr), sources: rows[0].sources };
}

export async function listRecentCredits(prisma, limit = 50) {
  return prisma.$queryRawUnsafe(
    `SELECT utr, amount_inr, source, sources, sender, LEFT(raw_text, 180) AS raw_text, received_at, claimed_by_order_id, claimed_by_usn, claimed_at
     FROM verified_credits
     ORDER BY received_at DESC
     LIMIT $1`,
    limit
  );
}

export async function deleteCreditByUtr(prisma, utr) {
  await prisma.$executeRawUnsafe(`DELETE FROM verified_credits WHERE utr = $1`, utr);
}
