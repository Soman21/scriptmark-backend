# ScriptMark — Backend API

Node.js + Express + Prisma (PostgreSQL) backend for ScriptMark.

## Stack
- Express (REST API)
- Prisma ORM
- PostgreSQL (via Supabase)
- JWT auth + bcryptjs for password hashing
- Google Cloud Vision (OCR)
- Groq (Llama 3.3 70B) for LLM scoring and student info extraction
- Supabase Storage (script images)
- ExcelJS + PDFKit (results export)

## 1. Database (Supabase)
Create a free project at supabase.com. Use the Connect button, ORM tab, Prisma,
to get your connection strings (pooled for `DATABASE_URL`, session pooler on
port 5432 for `DIRECT_URL`).

## 2. Storage and OCR/LLM credentials
1. Supabase: Storage, New bucket named exactly `script-images`, make it Public.
2. Supabase: Settings, API Keys, "Publishable and secret API keys", copy the Secret key.
3. Google Cloud Console: enable the Cloud Vision API, create a Service Account, download its JSON key.
4. Groq Console (console.groq.com): create a free API key.

## 3. Environment variables
Create a `.env` file in this folder with:

| Variable | Notes |
|---|---|
| `DATABASE_URL` | Supabase pooled connection (port 6543) |
| `DIRECT_URL` | Supabase session pooler connection (port 5432) |
| `JWT_SECRET` | Generate with: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `JWT_EXPIRES_IN` | `7d` |
| `FRONTEND_URL` | `http://localhost:5173` (update after deploying) |
| `PORT` | `4000` |
| `SUPABASE_URL` | `https://[your-project-ref].supabase.co` |
| `SUPABASE_SECRET_KEY` | From step 2 |
| `GEMINI_API_KEY` | Gemini API key from Google AI Studio, used to read page images. Optional `GEMINI_OCR_MODEL` changes the model (default `gemini-3.5-flash`). `GEMINI_OCR_FALLBACK_MODEL` reads pages when that model's daily free limit is spent (default `gemini-3.5-flash-lite`, `none` turns it off). Optional `GEMINI_OCR_THINKING` (`minimal`, `low`, `medium`, `high`) |
| `GEMINI_LOOK_MODEL` | Optional. Model for the drawing, table and calculation look before marking (default `gemini-3.5-flash-lite`, up to `GEMINI_LOOK_MAX_IMAGES` pages per request, default 8). `none` sends every look to Groq. Groq looks use `GROQ_VISION_MAX_IMAGES` (default 2, max 3) and `GROQ_VISION_MAX_TOKENS` (default 900, max 1000) to fit the free tier |
| `GEMINI_RPM` | Optional. Requests a minute per Gemini model for page reading and looks (default 10, `off` turns spacing off). Set it to the free limit AI Studio shows for the reading model |
| `GROQ_API_KEY` | From Groq console |
| `CLOUDFLARE_ACCOUNT_ID` | Optional. Cloudflare dashboard, Account ID. The assistants and examiner's report then run on Cloudflare Workers AI and leave Groq's allowance to marking |
| `CLOUDFLARE_API_TOKEN` | Optional, with the above. A token with the Workers AI permission. Marking also uses Cloudflare's gpt-oss-120b as its second choice, after Groq's 120b and before Groq's 20b backup |
| `CLOUDFLARE_MARKING` | Optional. Set to `0` to keep Cloudflare for the assistants only |
| `CLOUDFLARE_MARKING_MAX_TOKENS` | Optional. Longest marking reply from Cloudflare, default 8192 |

## 4. Install and migrate
```bash
npm install
npx prisma migrate dev --name init
npm run dev
```
Runs on `http://localhost:4000`. Check with `curl http://localhost:4000/api/health`.

## What this backend does
- Auth: signup, login with an email OTP step, JWT, bcrypt, password reset. Roles (Lecturer, Admin) are checked on routes with `requireRole()`.
- Lecturer profiles: faculty and department, auto staff ID (NAU0001...), admin suspend and restore.
- Marking guides: questions with lettered parts (1a, 1b...), draft and publish. Guides and question papers are read from PDF, Word or photos (Vision OCR for scanned pages, tables copied cell by cell, diagrams described by the vision model). The uploaded files and their text stay on the guide.
- Guide marks: printed heading marks such as "(4 Marks)" override the AI's reading; any mark value is allowed (decimals included).
- Marking points per part, with partial marks to 0.25, attempt marks for drawings without labels, and "Count: Best N" for "any N of M" parts.
- Exam total and answer rule on a guide (for example "Question 1 and any three others"), read from the paper. `studentMax()` gives what one student can score.
- Check totals and Fix all (`POST /api/guides/fixTotals`): suggests part and point marks that add up, using the AI only when the guide alone cannot decide. Nothing is saved until the lecturer applies and saves.
- Marking sessions grouped by course (Test, Assignment, Exam), with an Overview, notifications and course result sheets.
- Multi page script uploads: each page is OCR'd and combined per script. Page images are kept as colour JPEG for appeals.
- Student name and reg number detection from the front page, with manual override.
- AI scoring of a script against the guide (Groq, `openai/gpt-oss-120b`). It is always a suggestion, and drawn or table answers always go to review.
- Human confirmation of scores. Script totals follow the answer rule: every answer is marked, but only the compulsory questions and the best others count.
- Remarks: a few words per answer for the student, drafted by the AI with the score and edited by the lecturer.
- Marked scripts (`/api/marked`): the student's pages with ticks, circled marks, remarks and the cover total in red handwriting (Caveat font, OFL), drawn from the confirmed scores on every download, so it never goes out of date. Mark positions come from the OCR line positions kept on each page. Lecturers can add their own ink (pen, text, tick, cross, moved marks), kept apart from the page images. Single PDF, print view, and session downloads in groups of 10 (zip of PDFs, or one PDF for printing).
- CA score entry, Excel and PDF export with grades, analytics from confirmed scores.
- AI assistant chat for the guide, results and pages.
- Admin page: lecturers, admins and site activity.

## Database changes on the live site
Racle runs each stage's `live-migration.sql` in the Supabase SQL Editor before merging the backend pull request. The script adds the new columns and records the migration so Prisma skips it. Notes for each stage are in the project's `build-notes` folder.
