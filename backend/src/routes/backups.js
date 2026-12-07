const express = require('express');
const router = express.Router();
const { logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const {
  createSystemBackup,
  listBackups,
  verifyBackupIntegrity
} = require('../utils/backup');

// GET /api/backups - list available backups (Captain only)
router.get('/', authenticateToken, roleCheck(['captain']), (req, res) => {
  try {
    res.json({
      encryptionConfigured: Boolean(process.env.BACKUP_ENCRYPTION_KEY),
      backups: listBackups()
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error listing system backups.' });
  }
});

// POST /api/backups - create a new online database + uploads backup (Captain only)
router.post('/', authenticateToken, roleCheck(['captain']), async (req, res) => {
  try {
    const result = await createSystemBackup({ includeUploads: true });
    logAudit(
      req.user.id,
      'BACKUP_CREATED',
      'system',
      null,
      `Created system backup ${result.filename} (${result.size} bytes, encrypted=${result.encrypted})`,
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

// POST /api/backups/verify - verify SHA-256 checksum of a backup (Captain only)
router.post('/verify', authenticateToken, roleCheck(['captain']), (req, res) => {
  const { filename } = req.body || {};
  if (!filename) {
    return res.status(400).json({ message: 'Backup filename is required.' });
  }
  const result = verifyBackupIntegrity(filename);
  if (!result.valid) {
    return res.status(400).json(result);
  }
  res.json(result);
});

module.exports = router;
