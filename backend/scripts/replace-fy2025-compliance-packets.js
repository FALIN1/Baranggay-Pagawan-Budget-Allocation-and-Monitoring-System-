const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const JSZip = require('jszip');
const { db, initDatabase, logAudit } = require('../src/db/database');
const { DEFAULT_BUCKET, downloadPrivateObjectBuffer, deletePrivateObject } = require('../src/utils/storage');
const { storeOriginalAndRegisterProcessing, buildInitialServantCopy } = require('../src/utils/attachments');

const ZIP_PATH = 'C:/Users/Administrator/.gemini/antigravity/brain/ad91d6d5-5b98-4af4-81dd-45de121b9353/.user_uploaded/media_1797256232934_467a72a4.zip';
const BACKUP_PATH = 'C:/Users/Administrator/.gemini/antigravity/brain/ad91d6d5-5b98-4af4-81dd-45de121b9353/scratch/fy2025_old_attachments_backup.json';

const INFRA_KEYWORDS = ['road', 'canal', 'health center', 'solar lights', 'cdc'];

function isInfrastructureProject(item) {
  const dept = String(item.department || '').toLowerCase();
  const cat = String(item.category || '').toLowerCase();
  const title = String(item.title || '').toLowerCase();
  if (dept === 'infrastructure') return true;
  if (cat === 'capital outlay' && INFRA_KEYWORDS.some((kw) => title.includes(kw))) return true;
  return false;
}

function cleanTitleTokens(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function scoreTitleMatch(folderSlug, dbTitle) {
  const a = new Set(cleanTitleTokens(folderSlug));
  const b = cleanTitleTokens(dbTitle);
  if (b.length === 0) return 0;
  let hits = 0;
  for (const t of b) {
    if (a.has(t)) hits++;
  }
  return hits / b.length;
}

function formatRequirementLabel(filename) {
  const base = path.basename(filename, path.extname(filename)).replace(/^\d+_/, '');
  const overrides = {
    Certificate_of_Availability_of_Funds: 'Certificate of Availability of Funds',
    Barangay_Payroll_and_Eligibility_Cert: 'Barangay Payroll & Eligibility Certification',
    Disbursement_Voucher_COA_Annex12: 'Disbursement Voucher (COA Annex 12)',
    Disbursement_Voucher_COA_Annex12_Transfer: 'Disbursement Voucher (COA Annex 12 - Transfer)',
    Activity_Design_and_Travel_Order_Checklist: 'Activity Design & Travel Order Checklist',
    Purchase_Request_COA_Annex23: 'Purchase Request (COA Annex 23)',
    Acceptance_and_Inspection_Report_COA_Annex27: 'Acceptance & Inspection Report (COA Annex 27)',
    Sangguniang_Barangay_Resolution: 'Sangguniang Barangay Resolution',
    Barangay_Project_Proposal: 'Barangay Project Proposal',
    Endorsement_Mayor_MEO_and_ROW_Cert: 'Endorsement (Mayor / MEO & ROW Cert)',
    Program_of_Works_and_DCE_MEO_Template: 'Program of Works & DCE (MEO Template)',
    Program_Proposal: 'Program Proposal',
    Certified_Roster_and_Payroll_Masterlist: 'Certified Roster & Payroll Masterlist',
    Certified_Beneficiary_Masterlist: 'Certified Beneficiary Masterlist',
    Activity_Design_and_Assembly_Checklist: 'Activity Design & Assembly Checklist',
    Household_Attendance_Masterlist: 'Household Attendance Masterlist',
    BDRRMC_Utilization_Resolution: 'BDRRMC Utilization Resolution',
    Activity_Design_and_Checklist: 'Activity Design & Checklist',
    QRF_Activation_and_Calamity_Resolution: 'QRF Activation & Calamity Resolution',
    Relief_Distribution_Masterlist: 'Relief Distribution Masterlist',
    SK_10pct_Release_Cert_and_ABYIP_Checklist: 'SK 10% Release Cert & ABYIP Checklist'
  };
  if (overrides[base]) return overrides[base];
  return base.replace(/_/g, ' ');
}

async function main() {
  await initDatabase();

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured in backend/.env for persistent storage.');
  }

  const adminUser = await db.get(
    "SELECT id, username, role FROM users WHERE role IN ('creator','barangay_captain','barangay_secretary') AND status = 'active' ORDER BY id ASC LIMIT 1"
  );
  const actorId = adminUser ? adminUser.id : null;

  // 1. Load FY 2025 projects and old documents, then write recoverable backup
  const fy2025Items = await db.all(
    'SELECT * FROM budget_items WHERE aip_year = 2025 ORDER BY id ASC'
  );
  const oldDocs = await db.all(
    `SELECT d.* FROM documents d
     INNER JOIN budget_items b ON d.budget_item_id = b.id
     WHERE b.aip_year = 2025
     ORDER BY d.id ASC`
  );

  fs.mkdirSync(path.dirname(BACKUP_PATH), { recursive: true });
  if (!fs.existsSync(BACKUP_PATH)) {
    fs.writeFileSync(
      BACKUP_PATH,
      JSON.stringify(
        {
          backedUpAt: new Date().toISOString(),
          fiscalYear: 2025,
          budgetItems: fy2025Items.map((b) => ({
            id: b.id,
            aip_reference_code: b.aip_reference_code,
            title: b.title,
            status: b.status,
            approval_status: b.approval_status,
            required_documents: b.required_documents
          })),
          oldDocuments: oldDocs
        },
        null,
        2
      )
    );
    console.log(`Backup written to ${BACKUP_PATH} (${fy2025Items.length} projects, ${oldDocs.length} existing FY2025 doc rows)`);
  } else {
    console.log(`Preserving existing pre-replacement backup at ${BACKUP_PATH}`);
  }

  // 2. Parse ZIP folders
  const zip = await JSZip.loadAsync(fs.readFileSync(ZIP_PATH));
  const folders = new Map();
  for (const [entryName, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const parts = entryName.split(/[/\\]+/).filter(Boolean);
    if (parts.length < 2) continue;
    const folder = parts[0];
    const filename = parts[parts.length - 1];
    if (!filename.toLowerCase().endsWith('.pdf')) continue;
    if (!folders.has(folder)) folders.set(folder, []);
    folders.get(folder).push({ entryName, filename, entry });
  }

  // 3. Match each folder to its exact FY 2025 budget_item using aip_reference_code + title
  const matchedPairs = [];
  const unmatchedFolders = [];
  const usedItemIds = new Set();

  for (const [folder, files] of [...folders.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const m = folder.match(/^(\d+)_([^_]+)_(.+)$/);
    if (!m) {
      unmatchedFolders.push({ folder, reason: 'Invalid folder name format' });
      continue;
    }
    const refCode = m[2].trim();
    const slug = m[3].trim();

    const candidates = fy2025Items.filter(
      (it) => !usedItemIds.has(it.id) && String(it.aip_reference_code || '').trim().toLowerCase() === refCode.toLowerCase()
    );

    if (candidates.length === 0) {
      unmatchedFolders.push({ folder, reason: `No FY 2025 project with refCode ${refCode}` });
      continue;
    }

    let best = candidates[0];
    if (candidates.length > 1) {
      best = candidates
        .map((c) => ({ item: c, score: scoreTitleMatch(slug, c.title) }))
        .sort((x, y) => y.score - x.score)[0].item;
    }

    usedItemIds.add(best.id);
    files.sort((a, b) => a.filename.localeCompare(b.filename));
    matchedPairs.push({ folder, item: best, files, isInfra: isInfrastructureProject(best) });
  }

  console.log(`Matched ${matchedPairs.length}/${folders.size} folders. Unmatched: ${unmatchedFolders.length}`);
  if (unmatchedFolders.length > 0) {
    console.error('Unmatched folders:', unmatchedFolders);
    throw new Error('Aborting due to unmatched folders.');
  }

  const infraProjects = matchedPairs.filter((p) => p.isInfra);
  const nonInfraProjects = matchedPairs.filter((p) => !p.isInfra);
  console.log(`Classification: ${infraProjects.length} Infrastructure (checklist-only), ${nonInfraProjects.length} Non-Infrastructure (PDF attachments)`);

  const keepDocIds = new Set();
  let uploadedCount = 0;
  let reusedCount = 0;

  // 4. Process Infrastructure projects (Checklist ONLY — zero PDFs attached)
  for (const pair of infraProjects) {
    const checklist = pair.files.map((f) => ({
      label: formatRequirementLabel(f.filename),
      checked: false,
      checklist_only: true
    }));

    await db.run(
      'UPDATE budget_items SET required_documents = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [JSON.stringify(checklist), pair.item.id]
    );
    console.log(`  [INFRA CHECKLIST] #${pair.item.id} [${pair.item.aip_reference_code}] "${pair.item.title}" -> ${checklist.length} checklist items (all Pending)`);
  }

  // 5. Process Non-Infrastructure projects (Attach PDFs in persistent Supabase Storage)
  for (const pair of nonInfraProjects) {
    const checklist = [];

    for (const f of pair.files) {
      const reqLabel = formatRequirementLabel(f.filename);
      checklist.push({ label: reqLabel, checked: true });

      const buf = await f.entry.async('nodebuffer');
      if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
        throw new Error(`Invalid PDF header in ${pair.folder}/${f.filename}`);
      }

      // Idempotency check: if an identical active doc already exists for this project & requirement_label & size, reuse it
      const existingActive = await db.get(
        `SELECT id, file_path, original_file_path, redacted_file_path, storage_bucket
         FROM documents
         WHERE budget_item_id = $1
           AND COALESCE(is_archived, FALSE) = FALSE
           AND LOWER(COALESCE(requirement_label, '')) = LOWER($2)
           AND LOWER(COALESCE(original_filename, '')) = LOWER($3)
           AND file_size = $4
         LIMIT 1`,
        [pair.item.id, reqLabel, f.filename, buf.length]
      );

      if (existingActive) {
        keepDocIds.add(existingActive.id);
        reusedCount++;
        continue;
      }

      const [stored, servant] = await Promise.all([
        storeOriginalAndRegisterProcessing({
          buffer: buf,
          originalFilename: f.filename,
          mimeType: 'application/pdf',
          bucket: DEFAULT_BUCKET
        }),
        buildInitialServantCopy(buf, f.filename, reqLabel, 'attachments', DEFAULT_BUCKET)
      ]);

      const ins = await db.get(
        `INSERT INTO documents (
          title, type, file_path, storage_bucket, file_size, is_public, visibility,
          department, budget_item_id, requirement_label, original_filename, mime_type,
          redaction_status, redaction_boxes, original_file_path,
          redacted_file_path, redacted_mime_type, redacted_file_size, redacted_at, redacted_by,
          process_status, process_updated_at,
          is_archived, uploaded_by
        )
        VALUES ($1, $2, $3, $4, $5, FALSE, 'internal', $6, $7, $8, $9, 'application/pdf', 'completed', '[]', $10, $11, $12, $13, CURRENT_TIMESTAMP, $14, 'completed', CURRENT_TIMESTAMP, FALSE, $14)
        RETURNING id`,
        [
          reqLabel,
          'AIP Supporting Document',
          servant.key,
          DEFAULT_BUCKET,
          servant.buffer.length,
          pair.item.department,
          pair.item.id,
          reqLabel,
          f.filename,
          stored.originalFilePath,
          servant.key,
          servant.mimeType,
          servant.buffer.length,
          actorId
        ]
      );

      keepDocIds.add(ins.id);
      uploadedCount++;
    }

    await db.run(
      'UPDATE budget_items SET required_documents = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [JSON.stringify(checklist), pair.item.id]
    );
    console.log(`  [NON-INFRA] #${pair.item.id} [${pair.item.aip_reference_code}] "${pair.item.title}" -> ${checklist.length} PDFs ready`);
  }

  // 6. Archive old FY 2025 documents not in keepDocIds & clean up unreferenced storage objects
  const obsoleteDocs = oldDocs.filter((d) => !keepDocIds.has(d.id));
  let archivedCount = 0;
  let storageDeletedCount = 0;

  for (const oldDoc of obsoleteDocs) {
    if (!oldDoc.is_archived) {
      await db.run(
        'UPDATE documents SET is_archived = TRUE WHERE id = $1',
        [oldDoc.id]
      );
      archivedCount++;
    }

    const candidateKeys = [oldDoc.file_path, oldDoc.original_file_path, oldDoc.redacted_file_path].filter(Boolean);
    for (const key of new Set(candidateKeys)) {
      const refCheck = await db.get(
        `SELECT COUNT(*)::int AS cnt FROM documents
         WHERE COALESCE(is_archived, FALSE) = FALSE
           AND (file_path = $1 OR original_file_path = $1 OR redacted_file_path = $1)`,
        [key]
      );
      const userIdCheck = await db.get(
        'SELECT COUNT(*)::int AS cnt FROM users WHERE valid_id_path = $1',
        [key]
      );
      if ((refCheck?.cnt || 0) === 0 && (userIdCheck?.cnt || 0) === 0) {
        try {
          await deletePrivateObject(key, oldDoc.storage_bucket || DEFAULT_BUCKET);
          storageDeletedCount++;
        } catch {
          // Object may already be absent in storage
        }
      }
    }
  }

  await logAudit(
    actorId,
    'FY2025_DOCUMENTS_REPLACED',
    'documents',
    null,
    `Replaced FY 2025 supporting documents: ${nonInfraProjects.length} non-infra (${uploadedCount} uploaded, ${reusedCount} reused), ${infraProjects.length} infra checklists, ${archivedCount} old docs archived, ${storageDeletedCount} obsolete storage objects removed`,
    '127.0.0.1'
  );

  // 7. Post-replacement verification against live DB & Supabase Storage
  const active2025 = await db.all(
    `SELECT d.id, d.budget_item_id, d.file_path, d.storage_bucket
     FROM documents d
     INNER JOIN budget_items b ON d.budget_item_id = b.id
     WHERE b.aip_year = 2025 AND COALESCE(d.is_archived, FALSE) = FALSE`
  );

  // Verify sample + infra zero-doc guarantee
  const infraIds = new Set(infraProjects.map((p) => p.item.id));
  const infraAttached = active2025.filter((d) => infraIds.has(d.budget_item_id));
  if (infraAttached.length > 0) {
    throw new Error(`CRITICAL: Found ${infraAttached.length} active PDFs attached to infrastructure projects!`);
  }

  // Spot-verify 5 uploaded files in Supabase Storage (download buffer & check %PDF-)
  const sampleDocs = active2025.slice(0, 5);
  for (const s of sampleDocs) {
    const dlBuf = await downloadPrivateObjectBuffer(s.file_path, s.storage_bucket || DEFAULT_BUCKET);
    if (!dlBuf || dlBuf.length < 100 || dlBuf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new Error(`Storage verification failed for doc #${s.id} (${s.file_path})`);
    }
  }

  const otherDocs = await db.get(
    `SELECT COUNT(*)::int AS cnt
     FROM documents d
     LEFT JOIN budget_items b ON d.budget_item_id = b.id
     WHERE COALESCE(d.is_archived, FALSE) = FALSE
       AND (d.budget_item_id IS NULL OR b.aip_year <> 2025)`
  );

  console.log('\n=== REPLACEMENT SUMMARY ===');
  console.log(`FY 2025 projects inspected: ${fy2025Items.length}`);
  console.log(`Non-infrastructure projects updated: ${nonInfraProjects.length}`);
  console.log(`PDFs uploaded: ${uploadedCount}, reused (idempotent): ${reusedCount}, active total: ${active2025.length}`);
  console.log(`Infrastructure projects (checklist only): ${infraProjects.length}`);
  for (const inf of infraProjects) {
    console.log(`  - #${inf.item.id} [${inf.item.aip_reference_code}] ${inf.item.title}: ${inf.files.map((f) => formatRequirementLabel(f.filename)).join(' | ')}`);
  }
  console.log(`Old FY 2025 docs archived: ${archivedCount}, obsolete storage objects deleted: ${storageDeletedCount}`);
  console.log(`Non-2025 / unattached active docs preserved: ${otherDocs?.cnt ?? 0}`);
  console.log(`Sample Supabase Storage retrieval verified: ${sampleDocs.length}/${sampleDocs.length} PDFs`);
  process.exit(0);
}

main().catch((err) => {
  console.error('REPLACEMENT FAILED:', err);
  process.exit(1);
});
