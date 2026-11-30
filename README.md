# MATLAB Lab Portal (Railway Full-Stack App)

Full-stack Node.js + Express + Prisma + PostgreSQL application for personalized random-variant MATLAB PDF downloads, dynamic homework modules, UTR authentication, class-wise analytics, and Excel exports.

## Features
- **Student Portal (`/`)**: Select Homework Module, enter details, pay via UPI QR / deep link, authenticate with 12-digit UTR (deduplicated per student), and download personalized server-stamped PDFs.
- **Admin Panel (`/admin`)**:
  - Create/edit homework modules, pricing (`₹`), and Set sizes (`1` PDF or `Set of 2` / `Set of 3`).
  - Upload, preview-stamp, toggle, or remove PDFs in each module's random selection pool (stored in PostgreSQL `Bytes`, persistent across Railway redeploys).
  - View **Total Downloads by Class (`Branch - Section`)** and audit UTRs (`ACCEPTED`, `VERIFIED`, `FLAGGED`).
  - Export full or class-filtered **Excel (`.xlsx`)** workbooks with `Class Summary`, `Module Summary`, and `All Downloads` tabs.
  - Upload UPI QR code image and update UPI ID live.

## Deploy on Railway
1. Push this folder to a GitHub repository.
2. In Railway, click **New Project -> Deploy from GitHub Repo**.
3. Add a **PostgreSQL** database service inside the same Railway project.
4. On your web service, set Environment Variables:
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`
   - `ADMIN_PASSWORD` = strong password for `/admin`
   - `SESSION_SECRET` = random 64-character hex string
   - `UPI_ID` = your UPI ID (editable later inside `/admin`)
   - `UPI_NAME` = `SP`
   - `NODE_ENV` = `production`
5. Railway automatically runs `prisma generate`, pushes the schema (`prisma db push`), seeds Module 1 (`Lab-1 Session Examples` with the 5 PDFs in `seed_pdfs/`) and Module 2 (`Lab-1 Exercises & Lab-2 (Set of 2)`), and starts the server.
6. Log into `/admin` -> **PDF Pool** to upload your Lab-1 Exercises (Slot 1) and Lab-2 (Slot 2) PDFs for Module 2, and upload your UPI QR image under **UPI & Portal Settings**.
