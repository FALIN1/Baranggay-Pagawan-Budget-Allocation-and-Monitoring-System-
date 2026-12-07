const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const os = require('os');
require('dotenv').config();

const { validateProductionConfig, isProductionEnv, getAllowedCorsOrigins } = require('./config/security');
validateProductionConfig();

const { initDatabase } = require('./db/database');

// Initialize SQLite database schema and seed data
initDatabase();

const app = express();
const PORT = process.env.PORT || 5000;

if (isProductionEnv() || String(process.env.FORCE_HTTPS || '').toLowerCase() === 'true') {
  app.set('trust proxy', 1);
}

// Security Headers (Helmet + CSP + Clickjacking + MIME-sniff protection)
const forceHttps = String(process.env.FORCE_HTTPS || '').toLowerCase() === 'true';
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      fontSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      frameSrc: ["'self'", 'blob:'],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: forceHttps ? [] : null
    }
  },
  frameguard: { action: 'deny' },
  hsts: isProductionEnv() && forceHttps ? { maxAge: 31536000, includeSubDomains: true } : false
}));

// Optional HTTPS enforcement when behind TLS-terminating reverse proxy
if (forceHttps) {
  app.use((req, res, next) => {
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
      return next();
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
    }
    return res.status(403).json({ message: 'HTTPS is required in production.' });
  });
}

// Strict CORS configuration (allows same-origin requests, approved FRONTEND_URL origins, and local dev in non-production)
const allowedOrigins = getAllowedCorsOrigins();
app.use(cors((req, callback) => {
  const origin = req.headers.origin;
  const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();

  if (!origin) {
    return callback(null, { origin: true, credentials: true });
  }

  let originHost = '';
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    const badOriginErr = new Error('CORS policy: Malformed Origin.');
    badOriginErr.status = 403;
    return callback(badOriginErr);
  }

  // Always allow same-origin browser requests (e.g., localhost:5000, Codespaces *.app.github.dev)
  if (reqHost && originHost === reqHost) {
    return callback(null, { origin: true, credentials: true });
  }

  if (allowedOrigins.includes(origin)) {
    return callback(null, { origin: true, credentials: true });
  }

  if (!isProductionEnv() && (allowedOrigins.length === 0 || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(originHost) || originHost.endsWith('.app.github.dev'))) {
    return callback(null, { origin: true, credentials: true });
  }

  const corsErr = new Error('CORS policy: Origin is not authorized.');
  corsErr.status = 403;
  return callback(corsErr);
}));

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Rate limiters
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests from this IP. Please try again later.' }
});
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many login attempts from this IP. Please wait 15 minutes and try again.' }
});
const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many password recovery requests. Please wait 15 minutes and try again.' }
});
const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many registration attempts. Please try again later.' }
});

app.use('/api', apiLimiter);
app.use('/api/auth/login', loginLimiter);
app.use('/api/auth/forgot-password', otpLimiter);
app.use('/api/auth/register', registerLimiter);

// Ensure upload directory exists and block direct static access to ALL private/sensitive files
const uploadsDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
const { db } = require('./db/database');
app.use('/uploads', (req, res, next) => {
  const filename = path.basename(req.path || '');
  if (!filename || filename.startsWith('att-') || filename.startsWith('resident-id-')) {
    return res.status(403).json({ message: 'Private documents and IDs must be accessed through authenticated API endpoints.' });
  }
  try {
    const doc = db.prepare(`
      SELECT is_public, visibility, budget_item_id, income_record_id, expenditure_record_id, revision_id
      FROM documents WHERE file_path = ? LIMIT 1
    `).get(filename);
    if (!doc || doc.is_public !== 1 || doc.visibility !== 'public' || doc.budget_item_id || doc.income_record_id || doc.expenditure_record_id || doc.revision_id) {
      return res.status(403).json({ message: 'Private or unlisted documents require authenticated access.' });
    }
  } catch {
    return res.status(403).json({ message: 'Access denied.' });
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
}, express.static(uploadsDir));

// Route Imports
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users');
const budgetRoutes = require('./routes/budget');
const incomeRoutes = require('./routes/income');
const expenditureRoutes = require('./routes/expenditures');
const fundRoutes = require('./routes/funds');
const documentRoutes = require('./routes/documents');
const reportRoutes = require('./routes/reports');
const dashboardRoutes = require('./routes/dashboard');
const notificationRoutes = require('./routes/notifications');
const auditRoutes = require('./routes/audit');
const sdgRoutes = require('./routes/sdgs');
const backupRoutes = require('./routes/backups');

// Route Registration
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/budget', budgetRoutes);
app.use('/api/income', incomeRoutes);
app.use('/api/expenditures', expenditureRoutes);
app.use('/api/funds', fundRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/audit', auditRoutes);
app.use('/api/sdgs', sdgRoutes);
app.use('/api/backups', backupRoutes);

// Global safe error handler (never leaks stack traces or internal details in production)
app.use((err, req, res, next) => {
  if (err instanceof require('multer').MulterError) {
    return res.status(400).json({ message: `Upload error: ${err.message}` });
  }
  if (err) {
    const status = err.status || err.statusCode || 400;
    if (!isProductionEnv()) {
      console.error(err);
    } else {
      console.error(`[${new Date().toISOString()}] ${status} ${req.method} ${req.originalUrl}: ${err.message}`);
    }
    return res.status(status).json({
      message: status >= 500 && isProductionEnv() ? 'Internal server error.' : (err.message || 'Request failed.')
    });
  }
  next();
});

// Default status route
app.get('/api/health', (req, res) => {
  res.json({ status: 'healthy', barangay: 'Pagawan Budget Allocation and Monitoring System Backend' });
});

// Serve static frontend production build if available (ultra-fast mobile performance)
const frontendDist = path.join(__dirname, '../../frontend/dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist, {
    maxAge: '1d',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    }
  }));

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) {
      return next();
    }
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
}

// Start Server (falls back to next port if the default port is already in use)
const startServer = (port, remainingAttempts = 10) => {
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`\n==================================================`);
    console.log(`  Barangay Pagawan Budget System Backend Active`);
    console.log(`  - Local:     http://localhost:${port}`);
    try {
      const nets = os.networkInterfaces();
      for (const name of Object.keys(nets)) {
        for (const net of nets[name]) {
          if (net.family === 'IPv4' && !net.internal) {
            console.log(`  - Same Wi-Fi: http://${net.address}:${port}`);
          }
        }
      }
    } catch (e) {}
    console.log(`==================================================\n`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && remainingAttempts > 0) {
      const nextPort = Number(port) + 1;
      console.warn(`Port ${port} is already in use. Trying port ${nextPort}...`);
      startServer(nextPort, remainingAttempts - 1);
      return;
    }
    console.error(`Failed to start server on port ${port}: ${err.message}`);
    process.exit(1);
  });
};

startServer(Number(PORT) || 5000);
