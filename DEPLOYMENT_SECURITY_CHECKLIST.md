# Barangay Pagawan Budget System — Deployment Security Checklist

This application does not assume a specific hosting provider. Complete the checklist below before deploying to any production environment.

## 1. SQLite & Uploaded File Persistence Assessment (IMPORTANT)
This system stores:
- Financial & user records in SQLite (`backend/data/barangay.db`)
- Uploaded supporting documents & valid IDs on local disk (`backend/uploads/`)
- Quarantined files (`backend/quarantine/`) and backups (`backend/backups/`)

**Hosting compatibility rule:**
- **Compatible without code changes:** VPS (Ubuntu/Debian), Dedicated Server, Railway/Render/Fly.io/Coolify with a **persistent attached volume** mounted at `/app/backend/data`, `/app/backend/uploads`, `/app/backend/backups`, and `/app/backend/quarantine`.
- **NOT compatible without storage migration:** Ephemeral/serverless platforms without persistent disk (e.g., Vercel serverless functions, AWS Lambda, standard Heroku dynos without external storage). Deploying SQLite/uploads to ephemeral containers will **lose all database changes and uploaded documents on restart/redeploy**.
  - *Required changes if choosing a stateless host:* Migrate SQLite to managed PostgreSQL/MySQL and move `backend/uploads/` + `backend/backups/` to S3-compatible private object storage (with signed authenticated downloads).

## 2. Mandatory Environment Variables (`backend/.env`)
Generate a strong random 64-byte hex secret (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`):
- `NODE_ENV=production`
- `PORT=5000`
- `JWT_SECRET=<64+ random hex chars>` (**Startup refuses to boot in production if missing, `<32` chars, or set to a placeholder.**)
- `JWT_EXPIRES_IN=8h`
- `FRONTEND_URL=https://your-barangay-domain.gov.ph` (comma-separated exact origins, never `*`)
- `FORCE_HTTPS=true` (when TLS terminates at Nginx/Cloudflare/reverse proxy)
- `BACKUP_ENCRYPTION_KEY=<64 random hex chars>` (enables AES-256-GCM encryption for `.zip.enc` backups)
- `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`
- `SMTP_USER=<gmail>`, `SMTP_PASS=<16-char Google App Password>`
- `CLAMAV_ENABLED=true` (optional if `clamscan` daemon/CLI is installed on host)

## 3. Default Credentials
- Immediately change the seeded default passwords for `captain`, `treasurer`, and `secretary` accounts after first login.

## 4. Network, HTTPS & Reverse Proxy
- Terminate TLS (HTTPS) via Nginx, Caddy, or Cloudflare Tunnel and forward `X-Forwarded-Proto: https`.
- Block direct web-server access to `backend/data/`, `backend/backups/`, `backend/quarantine/`, and `backend/.env`.
- Restrict host file permissions on Unix (`chmod 700 backend/data backend/backups backend/quarantine && chmod 600 backend/.env backend/data/barangay.db`).

## 5. Backups & Disaster Recovery
- Schedule daily automated runs of `node backend/scripts/backup-restore.js backup` (or trigger via Captain-only `POST /api/backups`).
- Sync `backend/backups/` (encrypted `.zip.enc` + `.sha256`) to off-site encrypted storage.
- Periodically verify restoration in an isolated test folder:
  `node backend/scripts/backup-restore.js restore-test backend/backups/<backup-file> /tmp/restore-verify`
