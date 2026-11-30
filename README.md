# SP Lab Portal — Railway Full-Stack Application

Full-stack Node.js + Express + Prisma + PostgreSQL portal for module-based MATLAB PDF personalization, class-balanced random variant selection, UTR & One-Time Code authentication, optional Donation pop-up mode, visual Stamp Calibration, class analytics, and 5-sheet Excel exports.

## Pre-Seeded Modules
1. **Lab-1 Session Examples** (`₹20`, 1 random PDF) — auto-seeded with all 5 executed 21–22 page MATLAB Live Script PDFs from `seed_pdfs/`.
2. **Lab-1 Exercises & Lab-2** (`₹50`, Set of 2 PDFs) — Slot 1: Lab-1 Exercises PDF, Slot 2: Lab-2 Application PDF (upload 1 or multiple variants per slot inside `/admin`).
3. **3 Starter One-Time Codes** — `SP-FREE-94X`, `SP-FREE-71M`, `SP-FREE-38Z` (editable/revocable in `/admin`).

## Deploy on Railway
1. Unzip `sp-lab-portal-railway.zip` and push the `sp-lab-portal` folder to a GitHub repository.
2. In Railway, click **New Project -> Deploy from GitHub Repo**.
3. Add a **PostgreSQL** service in the same Railway project.
4. Set these Environment Variables on your Node service:
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`
   - `ADMIN_PASSWORD` = strong password for `/admin`
   - `SESSION_SECRET` = random 64-character hex string
   - `UPI_ID` = your UPI ID (editable live inside `/admin`)
   - `UPI_NAME` = `SP`
   - `NODE_ENV` = `production`
5. Open `/admin` after deploy:
   - Upload your **UPI QR** under **UPI, QR & Portal Settings**.
   - Upload your **Lab-1 Exercises** (Slot 1) and **Lab-2** (Slot 2) PDFs into Module 2 under **PDF Pool & Stamp Calibrator**, and click **Calibrate Stamp** on one file to align headers visually if needed.
   - Switch any module live between **Paid (UTR + Codes)**, **Donation Pop-up**, or **Free**.
