# Barangay Pagawan Budget Allocation and Monitoring System

A full-stack budget management and financial transparency portal for Barangay Pagawan. The application comprises a React frontend built with Vite and Tailwind CSS, and a Node.js/Express backend querying a SQLite database.

## System Tech Stack

- **Frontend**: React, TypeScript, Tailwind CSS, React Router v6, Axios, Recharts, Lucide Icons, jsPDF, html2canvas.
- **Backend**: Node.js, Express, better-sqlite3 (SQLite database), JWT authorization, bcryptjs password hashing, Multer file uploads, Archiver zip packer.

## Default Admin Credentials

The system automatically initializes the database schema and seeds the following admin accounts on server startup:

1. **Barangay Captain (Admin)**
   - Username: `captain`
   - Password: `captain123`
   - Role Permission: Account approvals/suspensions, budget report publications, expenditure voucher approvals, security audit logs view.

2. **Barangay Treasurer (Admin)**
   - Username: `treasurer`
   - Password: `treasurer123`
   - Role Permission: Manage accounts, register income and disbursement vouchers, create budget allocations (AIP).

3. **Barangay Secretary (Admin)**
   - Username: `secretary`
   - Password: `secretary123`
   - Role Permission: Upload official document archives, compile draft financial reports, manage documents library.

4. **Residents (Citizens)**
   - Self-registered. Pend for admin activation.
   - Access only the public transparency portal displaying published reports and documents.

## Running the Application

### Quick Start (Hotspot / Local Wi-Fi)

Double-click `start-hotspot.bat` in the root folder, or run:

```bash
cd backend
npm start
```

The server listens on `0.0.0.0:5000` and serves both the API and the pre-built frontend (`frontend/dist`), printing both `http://localhost:5000` and your Mobile Hotspot / Wi-Fi IP link (e.g. `http://192.168.x.x:5000`).

### Development Mode

1. Backend: `cd backend && npm run dev` (`http://localhost:5000`)
2. Frontend: `cd frontend && npm run dev` (`http://localhost:5173`)
