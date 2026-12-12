const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

// Load backend/.env first (works whether started from repo root or backend/), then fallback to root .env
const backendEnvPath = path.resolve(__dirname, '../.env');
const rootEnvPath = path.resolve(__dirname, '../../.env');
if (fs.existsSync(backendEnvPath)) {
  dotenv.config({ path: backendEnvPath });
}
if (fs.existsSync(rootEnvPath)) {
  dotenv.config({ path: rootEnvPath });
}

const { validateProductionConfig, isProductionEnv, getAllowedCorsOrigins } = require('./config/security');
validateProductionConfig();

const { initDatabase } = require('./db/database');

const app = express();

if (isProductionEnv() || String(process.env.FORCE_HTTPS || '').toLowerCase() === 'true' || process.env.VERCEL) {
  app.set('trust proxy', 1);
}

// Security Headers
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

// Strict CORS configuration
const allowedOrigins = getAllowedCorsOrigins();
app.use(cors((req, callback) => {
  const origin = req.headers.origin;
  const reqHost = String(req.headers.host || '').split(',')[0].trim().toLowerCase();

  if (!origin) {
    return callback(null, { origin: true, credentials: true, exposedHeaders: ['Content-Disposition', 'Content-Length', 'Content-Type', 'X-Total-Count'] });
  }

  let originHost = '';
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    const badOriginErr = new Error('CORS policy: Malformed Origin.');
    badOriginErr.status = 403;
    return callback(badOriginErr);
  }

  if (reqHost && originHost === reqHost) {
    return callback(null, { origin: true, credentials: true, exposedHeaders: ['Content-Disposition', 'Content-Length', 'Content-Type', 'X-Total-Count'] });
  }
  if (allowedOrigins.includes(origin)) {
    return callback(null, { origin: true, credentials: true, exposedHeaders: ['Content-Disposition', 'Content-Length', 'Content-Type', 'X-Total-Count'] });
  }
  if (!isProductionEnv() && (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(originHost) || originHost.endsWith('.app.github.dev'))) {
    return callback(null, { origin: true, credentials: true, exposedHeaders: ['Content-Disposition', 'Content-Length', 'Content-Type', 'X-Total-Count'] });
  }

  const corsErr = new Error('CORS policy: Origin is not authorized.');
  corsErr.status = 403;
  return callback(corsErr);
}));

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Ensure PostgreSQL schema & SDG reference rows are initialized on serverless cold starts
// and prevent public/shared caching of authenticated or private API responses.
app.use('/api', async (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, private');
  try {
    await initDatabase();
    next();
  } catch (err) {
    console.error('Database initialization error:', err.message);
    res.status(500).json({ message: 'Database initialization failed.' });
  }
});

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
const bootstrapLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many bootstrap attempts. Please try again later.' }
});
const inviteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many invitation verification attempts. Please try again later.' }
});

app.use('/api', apiLimiter);
app.use('/api/auth/login', loginLimiter);
app.use('/api/auth/forgot-password', otpLimiter);
app.use('/api/auth/verify-otp', otpLimiter);
app.use('/api/auth/reset-password', otpLimiter);
app.use('/api/auth/register', registerLimiter);
app.use('/api/auth/creator/bootstrap', bootstrapLimiter);
app.use('/api/invitations/verify', inviteLimiter);
app.use('/api/invitations/accept', inviteLimiter);

// Block any direct static /uploads probing
app.use('/uploads', (req, res) => {
  res.status(403).json({ message: 'Private documents and IDs must be accessed through authenticated API endpoints.' });
});

// Route Imports
const authRoutes = require('./routes/auth');
const invitationRoutes = require('./routes/invitations');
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
app.use('/api/invitations', invitationRoutes);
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

app.get('/api/health', (req, res) => {
  res.json({ status: 'healthy', engine: 'postgresql', barangay: 'Pagawan Budget Allocation and Monitoring System Backend' });
});

// Global safe error handler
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

// Serve static frontend production build when running standalone Node server
const frontendDist = path.join(__dirname, '../../frontend/dist');
if (!process.env.VERCEL && fs.existsSync(frontendDist)) {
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

module.exports = { app, initDatabase };
