const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
require('dotenv').config();

const { initDatabase } = require('./db/database');

// Initialize SQLite database schema and seed data
initDatabase();

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
const allowedOrigins = process.env.FRONTEND_URL
  ? process.env.FRONTEND_URL.split(',').map(origin => origin.trim()).filter(Boolean)
  : null;

app.use(cors({
  origin: allowedOrigins && allowedOrigins.length > 0 ? allowedOrigins : true,
  credentials: true
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Ensure upload directory exists and protect private attachments from unauthenticated static access
const uploadsDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
const { db } = require('./db/database');
app.use('/uploads', (req, res, next) => {
  const filename = path.basename(req.path || '');
  if (!filename || filename.startsWith('att-')) {
    return res.status(403).json({ message: 'Private financial attachments must be accessed through authenticated download endpoints.' });
  }
  try {
    const doc = db.prepare('SELECT is_public, visibility, budget_item_id, income_record_id, expenditure_record_id, revision_id FROM documents WHERE file_path = ? LIMIT 1').get(filename);
    if (doc && (doc.is_public !== 1 || doc.visibility !== 'public' || doc.budget_item_id || doc.income_record_id || doc.expenditure_record_id || doc.revision_id)) {
      return res.status(403).json({ message: 'Private or internal documents require authenticated access.' });
    }
  } catch {}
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

// Multer global error handler
app.use((err, req, res, next) => {
  if (err instanceof require('multer').MulterError) {
    return res.status(400).json({ message: `Upload error: ${err.message}` });
  } else if (err) {
    return res.status(400).json({ message: err.message });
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
