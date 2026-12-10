# Production Deployment Guide — Vercel, Supabase & Gmail SMTP

This guide explains how to deploy the **Barangay Pagawan Budget Allocation and Monitoring System** to **Vercel** with **Supabase PostgreSQL**, **Supabase Private Storage**, and **Gmail SMTP** (for Administrative Invitations and Email OTP Password Recovery).

---

## 1. Create Supabase Project & PostgreSQL Database

1. Sign in to [Supabase](https://supabase.com/) and create a new project.
2. Go to **Project Settings → Database → Connection string**.
3. Copy the **Transaction Pooler** or **Session Pooler** URI (recommended for Vercel serverless functions) and replace `[YOUR-PASSWORD]` with your database password.
   - Example:
     `postgresql://postgres.[PROJECT-REF]:[PASSWORD]@aws-0-[REGION].pooler.supabase.com:6543/postgres`
4. Set `DATABASE_URL` to this connection string and `DATABASE_SSL=true`.
   - On first API request, `initDatabase()` automatically creates all tables, partial unique indexes, and seeds the 17 UN Sustainable Development Goals (SDGs) with **zero default user accounts**.

---

## 2. Create Supabase Private Storage Bucket

All uploaded Valid IDs, AIP supporting documents, income/expenditure attachments, and system backups are stored in a **private** Supabase Storage bucket (never public).

1. In Supabase Dashboard, open **Storage → New bucket**.
2. Name the bucket `barangay-pagawan-private` (or your preferred name).
3. Leave **Public bucket** **OFF** (Private).
4. Go to **Project Settings → API** and copy:
   - **Project URL** → `SUPABASE_URL`
   - **service_role secret key** → `SUPABASE_SERVICE_ROLE_KEY` (keep strictly server-side; never expose in `VITE_*` variables).
5. Set `SUPABASE_STORAGE_BUCKET=barangay-pagawan-private`.

---

## 3. Configure Gmail SMTP (App Password)

The system sends single-use Admin Invitation links and 6-digit Password Reset OTP codes via Gmail SMTP.

1. Use a dedicated Gmail account for system emails (e.g., `pagawan.system@gmail.com`).
2. Enable **2-Step Verification** on the Google Account.
3. Open **Google Account → Security → App passwords** and generate a 16-character App Password for **Mail**.
4. Set:
   - `SMTP_HOST=smtp.gmail.com`
   - `SMTP_PORT=465`
   - `SMTP_SECURE=true`
   - `SMTP_USER=your-sender@gmail.com`
   - `SMTP_PASS=your-16-char-app-password`
   - `EMAIL_FROM="Barangay Pagawan System <your-sender@gmail.com>"`

---

## 4. Deploy to Vercel & Set Environment Variables

1. Push the repository to GitHub/GitLab/Bitbucket and import it into **Vercel**.
2. Keep the root `vercel.json` configuration:
   - Frontend builds with `npm --prefix frontend run build` (`frontend/dist`).
   - Backend runs as a serverless Express handler at `api/index.js` (`/api/(.*)`).
   - Client-side routes (`/login`, `/creator-setup`, `/accept-invitation`, `/admin/*`, `/portal`) rewrite to `index.html`.
3. Add the following **Production** Environment Variables in **Vercel → Project Settings → Environment Variables**:

| Variable | Required | Purpose |
| :--- | :--- | :--- |
| `NODE_ENV` | Yes | Set to `production` |
| `JWT_SECRET` | Yes | Strong random secret (at least 32+ random bytes) |
| `CREATOR_BOOTSTRAP_SECRET` | Yes | Strong one-time secret for initializing the single Creator account |
| `DATABASE_URL` | Yes | Supabase PostgreSQL connection string |
| `DATABASE_SSL` | Yes | `true` |
| `SUPABASE_URL` | Yes | Supabase Project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Supabase Service Role Key (server-side only) |
| `SUPABASE_STORAGE_BUCKET` | Yes | Private bucket name (e.g. `barangay-pagawan-private`) |
| `SMTP_HOST` | Yes | `smtp.gmail.com` |
| `SMTP_PORT` | Yes | `465` |
| `SMTP_SECURE` | Yes | `true` |
| `SMTP_USER` | Yes | Gmail address |
| `SMTP_PASS` | Yes | 16-character Gmail App Password |
| `EMAIL_FROM` | Recommended | Display name + sender email |
| `FRONTEND_URL` | Yes | Your deployed Vercel URL (e.g. `https://pagawan-budget.vercel.app`) |
| `ALLOWED_ORIGINS` | Yes | Comma-separated allowed origins (same as `FRONTEND_URL`) |
| `BACKUP_ENCRYPTION_KEY` | Recommended | 64-char hex key for encrypted JSON backups |

4. Redeploy after saving environment variables.

---

## 5. First-Time Creator Initialization

1. Open `https://<your-vercel-domain>/creator-setup` (also linked on the Login page while uninitialized).
2. Enter:
   - `CREATOR_BOOTSTRAP_SECRET` (must match the Vercel environment variable)
   - Creator Full Name, Username, Email Address (for OTP recovery), and Strong Password.
3. Once initialized:
   - The single `creator` account is created.
   - `/creator-setup` and `POST /api/auth/creator/bootstrap` are **permanently disabled** (`403 Forbidden`).

---

## 6. Inviting the Three Barangay Administrators

1. Sign in as the **Creator** and open **Account Management → Creator & Invitations**.
2. Send single-use invitations for the three official positions:
   - **Barangay Captain** (`barangay_captain`)
   - **Barangay Treasurer** (`barangay_treasurer`)
   - **Barangay Secretary** (`barangay_secretary`)
3. Each official receives an email with a time-limited activation link (`/accept-invitation?token=...`) to choose their own username and password.
4. Only **one** active account per position (maximum **3** active admins) is permitted. Unused invitations can be revoked, and active admins can be replaced only by the Creator.

---

## 7. Email OTP Password Recovery

- Clicking **Forgot Password?** on `/login` prompts for the registered email address.
- A random 6-digit OTP (valid for **5 minutes**, **60-second** resend cooldown, **5** max attempts) is emailed using Gmail SMTP.
- Completing password reset invalidates all prior JWT sessions (`token_version` increment) and unlocks any locked account.
