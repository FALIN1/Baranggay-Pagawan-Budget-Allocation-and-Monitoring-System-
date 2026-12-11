const express = require('express');
const router = express.Router();
const { logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { ROLES } = require('../config/security');
const { requirePermission } = require('../config/permissions');
const { createSystemBackup, downloadBackupBuffer } = require('../utils/backup');

// GET /api/backups
router.get('/', authenticateToken, requirePermission('BACKUPS_MANAGE'), (req, res) => {
  res.json({
    encryptionConfigured: Boolean(process.env.BACKUP_ENCRYPTION_KEY),
    storageMode: 'supabase-private-storage'
  });
});

// POST /api/backups - create encrypted PostgreSQL snapshot in private storage
router.post('/', authenticateToken, requirePermission('BACKUPS_MANAGE'), async (req, res) => {
  try {
    const result = await createSystemBackup();
    await logAudit(
      req.user.id,
      'BACKUP_CREATED',
      'system',
      null,
      `Created encrypted system backup ${result.filename} (${result.size} bytes, encrypted=${result.encrypted})`,
      req.ip
    );
    res.status(201).json({
      message: `Backup ${result.filename} created successfully.`,
      backup: result
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error creating system backup.' });
  }
});

// GET /api/backups/:filename/download
router.get('/:filename/download', authenticateToken, requirePermission('BACKUPS_MANAGE'), async (req, res) => {
  try {
    const buf = await downloadBackupBuffer(req.params.filename);
    const safeFilename = String(req.params.filename || 'backup.json').replace(/[\r\n"]/g, '_');
    const encoded = encodeURIComponent(safeFilename).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"; filename*=UTF-8''${encoded}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buf);
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 404).json({ message: err.message || 'Backup not found.' });
  }
});

module.exports = router;
