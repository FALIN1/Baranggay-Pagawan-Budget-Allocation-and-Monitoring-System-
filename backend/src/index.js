const os = require('os');
const { app, initDatabase } = require('./app');
const { diagnoseDatabaseConnection } = require('./db/database');

const PORT = Number(process.env.PORT || 5000);

const startServer = (port, remainingAttempts = 10) => {
  const server = app.listen(port, '0.0.0.0', () => {
    console.log('\n==================================================');
    console.log('  Barangay Pagawan Budget System Backend Active');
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
    } catch {}
    console.log('==================================================\n');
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

initDatabase()
  .then(() => {
    startServer(PORT);
    // Standalone queue worker (local `npm start`): automatically drains pending
    // redaction jobs without any user action and without depending on Vercel
    // Cron. Claims are atomic in PostgreSQL, so this never duplicates work with
    // the upload-triggered processing, staff lazy-claims, or (on Vercel) Cron.
    // Vercel deployments skip this loop entirely (see vercel.json crons).
    if (!process.env.VERCEL) {
      const { processPendingJobs } = require('./utils/documentProcessor');
      const drain = async () => {
        try {
          const results = await processPendingJobs(2);
          const done = results.filter((r) => r && r.ok).length;
          if (done > 0) console.log(`[worker] processed ${done} document(s)`);
        } catch (e) {
          console.error('[worker] drain error:', e.message);
        }
      };
      console.log('[worker] standalone redaction queue worker started');
      drain();
      setInterval(drain, 15000).unref?.();
    }
  })
  .catch(async (err) => {
    const diag = await diagnoseDatabaseConnection(err).catch(() => null);
    console.error('Fatal database startup error:', err?.message || 'Database connection failed.');
    if (diag) {
      console.error(`Database diagnostic [${diag.category}]: ${diag.detail}`);
    }
    process.exit(1);
  });
