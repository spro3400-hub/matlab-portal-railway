import crypto from "node:crypto";

const CREDIT_HINTS = /\b(credited|received|deposited|incoming|credit\s+alert|has\s+paid\s+you|payment\s+received|cr\b|cr\.)/i;
const OWN_DEBIT_HINTS = /\b(has\s+been\s+debited|is\s+debited|debited\s+from\s+your|debited\s+by|debited\s+with|debited\s+for|you\s+paid|sent\s+rs\.?|sent\s+inr|paid\s+rs\.?|paid\s+inr|withdrawn|spent\s+on|a\/c\s*[x*\d]+\s*debited)\b/i;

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

  const hasCredit = CREDIT_HINTS.test(combined);
  const hasOwnDebit = OWN_DEBIT_HINTS.test(combined);
  if (!hasCredit) {
    return { ok: false, reason: "Not a credit alert (no credit keyword)" };
  }
  if (hasOwnDebit && !/your\s+a\/c[\s\S]{0,40}credited|a\/c[\s\S]{0,30}credited/i.test(combined)) {
    return { ok: false, reason: "Ignored outgoing debit alert" };
  }

  let amountInr = NaN;
  const amountPatterns = [
    /(?:rs\.?|inr|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i,
    /([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:rs\.?|inr|₹)/i,
    /(?:credited\s+(?:with|by)|received)\s*(?:rs\.?|inr|₹)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i
  ];
  for (const re of amountPatterns) {
    const m = combined.match(re);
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
    /(?:utr|rrn|upi\s*ref(?:\s*no\.?)?|ref(?:erence)?(?:\s*no\.?|\s*id)?|txn(?:\s*id|\s*ref)?|imps\s*ref)\s*[:#./\-\s]{0,6}(\d{12})\b/i,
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

  const existingRows = await prisma.$queryRawUnsafe(
    `SELECT utr, sources, amount_inr FROM verified_credits WHERE utr = $1`,
    utr
  );

  if (existingRows.length > 0) {
    const prev = existingRows[0];
    const parts = new Set(String(prev.sources || "").split(",").filter(Boolean));
    parts.add(source);
    const mergedSources = [...parts].join(",");
    const finalAmt = Math.max(Number(prev.amount_inr) || 0, amountInr);
    await prisma.$executeRawUnsafe(
      `UPDATE verified_credits SET sources = $1, amount_inr = $2 WHERE utr = $3`,
      mergedSources,
      finalAmt,
      utr
    );
    return { ok: true, utr, amountInr: finalAmt, sources: mergedSources, duplicateChannel: true };
  }

  await prisma.$executeRawUnsafe(
    `INSERT INTO verified_credits (utr, amount_inr, source, sources, sender, raw_text)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    utr,
    amountInr,
    source,
    source,
    sender,
    (subject ? subject + " | " : "") + rawText
  );
  return { ok: true, utr, amountInr, sources: source, duplicateChannel: false };
}

export async function checkCreditForUnlock(prisma, utr, requiredInr) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT utr, amount_inr, source, sources, received_at, claimed_by_order_id, claimed_by_usn
     FROM verified_credits WHERE utr = $1`,
    utr
  );
  if (rows.length === 0) return { status: "PENDING" };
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
     RETURNING utr`,
    orderId,
    usn,
    utr
  );
  return rows.length > 0;
}

export async function listRecentCredits(prisma, limit = 50) {
  return prisma.$queryRawUnsafe(
    `SELECT utr, amount_inr, source, sources, sender, received_at, claimed_by_order_id, claimed_by_usn, claimed_at
     FROM verified_credits
     ORDER BY received_at DESC
     LIMIT $1`,
    limit
  );
}

export async function deleteCreditByUtr(prisma, utr) {
  await prisma.$executeRawUnsafe(`DELETE FROM verified_credits WHERE utr = $1`, utr);
}
