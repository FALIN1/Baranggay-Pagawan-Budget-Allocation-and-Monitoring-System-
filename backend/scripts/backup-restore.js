#!/usr/bin/env node
const path = require('path');
const { initDatabase } = require('../src/db/database');
const {
  createSystemBackup,
  verifyBackupIntegrity,
  restoreBackupToDirectory
} = require('../src/utils/backup');

async function main() {
  const cmd = process.argv[2] || 'backup';
  if (cmd === 'backup') {
    initDatabase();
    const res = await createSystemBackup({ includeUploads: true });
    console.log('Backup created:', res);
    return;
  }
  if (cmd === 'verify') {
    const filename = process.argv[3];
    if (!filename) throw new Error('Usage: node scripts/backup-restore.js verify <backup-filename>');
    console.log(verifyBackupIntegrity(filename));
    return;
  }
  if (cmd === 'restore-test') {
    const backupFile = process.argv[3];
    const targetDir = process.argv[4] || path.join(__dirname, '../backups/restore-test');
    if (!backupFile) throw new Error('Usage: node scripts/backup-restore.js restore-test <backup-path> [target-dir]');
    console.log(restoreBackupToDirectory(backupFile, targetDir));
    return;
  }
  throw new Error(`Unknown command: ${cmd}`);
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
