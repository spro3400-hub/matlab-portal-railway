import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prisma } from "./db.js";
import { DEFAULT_STAMP_CONFIG } from "./pdfService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_DIR = path.resolve(__dirname, "..", "seed_pdfs");

export async function syncBuiltInExamplesToModule(moduleId, replaceExisting = false) {
  if (!fs.existsSync(SEED_DIR)) return 0;
  const seedFiles = fs
    .readdirSync(SEED_DIR)
    .filter((f) => f.toLowerCase().endsWith(".pdf"))
    .sort();

  if (seedFiles.length === 0) return 0;

  if (replaceExisting) {
    await prisma.pdfTemplate.deleteMany({
      where: { moduleId, slotIndex: 1 }
    });
  }

  let inserted = 0;
  for (let i = 0; i < seedFiles.length; i++) {
    const filename = seedFiles[i];
    const buffer = fs.readFileSync(path.join(SEED_DIR, filename));
    await prisma.pdfTemplate.create({
      data: {
        moduleId,
        slotIndex: 1,
        label: `Lab-1 Examples Variant ${i + 1}`,
        originalFilename: filename,
        pdfData: buffer,
        fileSize: buffer.length,
        stampEnabled: true,
        stampConfig: DEFAULT_STAMP_CONFIG,
        isActive: true
      }
    });
    inserted += 1;
  }
  return inserted;
}

export async function ensureInitialSeed() {
  const defaultSettings = [
    { key: "portal_title", value: "MATLAB Lab Portal" },
    { key: "portal_subtitle", value: "Module-wise personalized MATLAB Live Script PDFs with smart class distribution" },
    { key: "upi_id", value: process.env.UPI_ID || "yourupi@bank" },
    { key: "upi_name", value: process.env.UPI_NAME || "SP" },
    { key: "qr_image_data_url", value: "" },
    { key: "default_branch", value: "CSE-General" },
    { key: "default_date", value: "25th November 2026" },
    { key: "default_time", value: "9:00 AM-11:00 AM" },
    { key: "donation_title", value: "Support Future Versions" },
    { key: "donation_message", value: "Please consider donating to help me make further versions, or this will be the last version of this." }
  ];

  for (const s of defaultSettings) {
    await prisma.appSetting.upsert({
      where: { key: s.key },
      update: {},
      create: s
    });
  }

  // Ensure Module 1: Lab-1 Session Examples
  let mod1 = await prisma.module.findUnique({ where: { slug: "lab-1-session-examples" } });
  if (!mod1) {
    mod1 = await prisma.module.create({
      data: {
        slug: "lab-1-session-examples",
        title: "Lab-1 Session Examples",
        subtitle: "Module 1 • Executed MATLAB Live Script PDF",
        description: "Complete Lab-1 Session Examples randomly assigned from 5 executed variants (36–55 questions) and personalized with your details.",
        noticeText: "",
        priceInr: 20,
        accessMode: "PAID_UTR",
        allowOneTimeCode: true,
        filesPerDownload: 1,
        slotLabels: ["Lab-1 Session Examples PDF"],
        isActive: true,
        sortOrder: 1
      }
    });
    await syncBuiltInExamplesToModule(mod1.id, false);
  }

  // Ensure Module 2: Lab-1 Exercises & Lab-2 (Set of 2)
  let mod2 = await prisma.module.findUnique({ where: { slug: "lab-1-exercises-and-lab-2" } });
  if (!mod2) {
    await prisma.module.create({
      data: {
        slug: "lab-1-exercises-and-lab-2",
        title: "Lab-1 Exercises & Lab-2",
        subtitle: "Module 1 Bundle • Set of 2 PDFs",
        description: "Complete Set of 2 personalized PDFs: Lab-1 Exercise Problems (all 8 problems solved) + Lab-2 Engineering Application Report.",
        noticeText: "Non-refundable bundle. Includes 2 separate personalized PDFs (Lab-1 Exercises + Lab-2 Application).",
        priceInr: 50,
        accessMode: "PAID_UTR",
        allowOneTimeCode: true,
        filesPerDownload: 2,
        slotLabels: ["Lab-1 Exercises PDF", "Lab-2 Application PDF"],
        isActive: true,
        sortOrder: 2
      }
    });
  }

  // Seed 3 starter one-time bypass codes if none exist
  const codeCount = await prisma.accessCode.count();
  if (codeCount === 0) {
    const starterCodes = ["SP-FREE-94X", "SP-FREE-71M", "SP-FREE-38Z"];
    for (const c of starterCodes) {
      await prisma.accessCode.create({
        data: {
          code: c,
          maxUses: 1,
          usedCount: 0,
          isActive: true,
          note: "Starter one-time bypass code"
        }
      });
    }
  }
}
