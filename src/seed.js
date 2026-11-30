import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prisma } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_DIR = path.resolve(__dirname, "..", "seed_pdfs");

export async function ensureInitialSeed() {
  const defaultSettings = [
    { key: "upi_id", value: process.env.UPI_ID || "yourupi@bank" },
    { key: "upi_name", value: process.env.UPI_NAME || "SP" },
    { key: "qr_image_data_url", value: "" },
    { key: "default_branch", value: "CSE-General" },
    { key: "default_date", value: "25th November 2026" },
    { key: "default_time", value: "9:00 AM-11:00 AM" }
  ];

  for (const s of defaultSettings) {
    await prisma.appSetting.upsert({
      where: { key: s.key },
      update: {},
      create: s
    });
  }

  const existingCount = await prisma.module.count();
  if (existingCount > 0) return;

  const mod1 = await prisma.module.create({
    data: {
      slug: "lab-1-session-examples",
      title: "Lab-1 Session Examples",
      description: "Complete Lab-1 MATLAB Session Examples randomly selected from 5 distinct groupings with your details stamped.",
      priceInr: 20,
      filesPerDownload: 1,
      slotLabels: ["Lab-1 Session Examples PDF"],
      isActive: true,
      sortOrder: 1
    }
  });

  if (fs.existsSync(SEED_DIR)) {
    const seedFiles = fs
      .readdirSync(SEED_DIR)
      .filter((f) => f.toLowerCase().endsWith(".pdf"))
      .sort();

    for (let i = 0; i < seedFiles.length; i++) {
      const filename = seedFiles[i];
      const buffer = fs.readFileSync(path.join(SEED_DIR, filename));
      await prisma.pdfTemplate.create({
        data: {
          moduleId: mod1.id,
          slotIndex: 1,
          label: `Lab-1 Examples Variant ${i + 1}`,
          originalFilename: filename,
          pdfData: buffer,
          fileSize: buffer.length,
          stampEnabled: true,
          isActive: true
        }
      });
    }
  }

  await prisma.module.create({
    data: {
      slug: "lab-1-exercises-and-lab-2",
      title: "Lab-1 Exercises & Lab-2 (Set of 2)",
      description: "Bundle of 2 personalized PDFs: Lab-1 Exercise Problems + Lab-2 Engineering Application.",
      priceInr: 50,
      filesPerDownload: 2,
      slotLabels: ["Lab-1 Exercises PDF", "Lab-2 Application PDF"],
      isActive: true,
      sortOrder: 2
    }
  });
}
