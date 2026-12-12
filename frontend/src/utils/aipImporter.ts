import { readSheet } from 'read-excel-file/browser';
import writeXlsxFile from 'write-excel-file/browser';

export interface ParsedAIPItem {
  aip_reference_code?: string;
  title: string;
  department: string;
  category: 'Capital Outlay' | 'MOOE' | 'Personal Services';
  allocated_amount: string;
  funding_source: string;
  description: string;
}

export interface ParsedAIPResult {
  detectedYear: number | null;
  items: ParsedAIPItem[];
}

function parseMoney(val: unknown): number {
  if (typeof val === 'number') return isFinite(val) ? val : 0;
  if (val === null || val === undefined) return 0;
  const cleaned = String(val).replace(/[₱,\s]/g, '').trim();
  if (!cleaned) return 0;
  const num = parseFloat(cleaned);
  return isNaN(num) || !isFinite(num) ? 0 : num;
}

function normalizeFundingSource(raw: string, title = '', refCode = ''): string {
  const s = (raw || '').trim();
  const lower = s.toLowerCase();
  const titleLower = title.toLowerCase();
  const refLower = refCode.toLowerCase();

  if (lower.includes('gen') && lower.includes('fund')) return 'General Fund';
  if (lower.includes('bdf')) return '20% BDF';
  if (lower.includes('bdrrmf') || lower.includes('calamity')) return 'BDRRMF 5%';
  if (lower.includes('sk')) return 'SK Fund 10%';
  if (lower === 'ira' || lower.includes('internal revenue')) return 'IRA';
  if (lower === 'sef' || lower.includes('special education')) return 'SEF';

  if (!s) {
    if (titleLower.includes('sangguniang kabataan') || refLower.startsWith('9000-5')) return 'SK Fund 10%';
    if (titleLower.includes('bdrrmf') || refLower.startsWith('9000-3') || refLower.startsWith('9000-4')) return 'BDRRMF 5%';
  }

  return s;
}

function inferDepartment(
  currentSector: string,
  refCode: string,
  title: string
): string {
  const ref = (refCode || '').trim().toLowerCase();
  const t = (title || '').trim().toLowerCase();
  const sec = (currentSector || '').toLowerCase();

  if (t.includes('sangguniang kabataan') || t.includes('(sk)') || ref.startsWith('9000-5')) {
    return 'Sangguniang Kabataan (SK)';
  }
  if (
    sec.includes('bdrrmf') ||
    sec.includes('disaster') ||
    sec.includes('quick response') ||
    t.includes('bdrrmf') ||
    t.includes('rescue') ||
    ref.startsWith('9000-3') ||
    ref.startsWith('9000-4')
  ) {
    return 'Disaster Risk Reduction (BDRRMF)';
  }
  if (t.includes('education') || ref === '3000-5') {
    return 'Education';
  }
  if (t.includes('agriculture') || ref === '3000-15') {
    return 'Agriculture';
  }
  if (
    sec.includes('health') ||
    t.includes('bns') ||
    t.includes('bhw') ||
    t.includes('health program') ||
    ref.startsWith('3000-12')
  ) {
    return 'Health';
  }
  if (
    t.includes('book keeper') ||
    t.includes('bookkeeper') ||
    t.includes('soba') ||
    t.includes('liga ng barangay') ||
    ref === '3000-13' ||
    ref === '9000-1' ||
    ref === '9000-2'
  ) {
    return 'General Administration';
  }
  if (
    sec.includes('economic') ||
    sec.includes('environmental') ||
    t.includes('road') ||
    t.includes('canal') ||
    t.includes('perimeter fence') ||
    t.includes('water system') ||
    t.includes('construction of') ||
    ref.startsWith('8000') ||
    ref === '9000-1' && t.includes('canal') ||
    ref === '3000-1' ||
    ref === '3000-2' ||
    ref === '3000-14'
  ) {
    return 'Infrastructure';
  }
  if (sec.includes('social') || sec.includes('peace and order') || ref.startsWith('3000')) {
    return 'Social Services';
  }
  if (sec.includes('general') || ref.startsWith('1000')) {
    return 'General Administration';
  }
  return 'General Administration';
}

function normalizeCategory(raw: string): 'Capital Outlay' | 'MOOE' | 'Personal Services' | null {
  const s = (raw || '').trim().toLowerCase();
  if (!s) return null;
  if (s.includes('personal') || s === 'ps') return 'Personal Services';
  if (s.includes('capital') || s === 'co') return 'Capital Outlay';
  if (s.includes('mooe') || s.includes('maintenance') || s.includes('operating')) return 'MOOE';
  return null;
}

/**
 * Parses rows from either the official 12-column Barangay AIP table
 * or a simplified 5-6 column spreadsheet into Batch AIP items.
 */
function parseMatrixRows(matrix: unknown[][]): ParsedAIPResult {
  let detectedYear: number | null = null;
  let headerRowIdx = -1;
  let isOfficialFormat = false;

  // Column indices for official 12-col AIP format
  let colRef = 0;
  let colDesc = 1;
  let colImpl = 2;
  let colOutput = 5;
  let colFund = 6;
  let colPS = 7;
  let colMOOE = 8;
  let colFin = 9;
  let colCO = 10;
  let colTotal = 11;

  for (let r = 0; r < Math.min(matrix.length, 25); r++) {
    const row = matrix[r] || [];
    const joined = row.map(c => String(c ?? '').trim()).join(' ');
    const fyMatch = joined.match(/\bFY\s*(20\d{2}|19\d{2})\b/i);
    if (fyMatch && !detectedYear) {
      detectedYear = parseInt(fyMatch[1], 10);
    }

    const lowerCells = row.map(c => String(c ?? '').toLowerCase().trim());
    const hasRefHeader = lowerCells.some(c => c.includes('aip ref'));
    const hasProgramHeader = lowerCells.some(c => c.includes('program/project') || c.includes('activity description'));
    const hasSimpleHeader = lowerCells.some(c => c.includes('project title')) && lowerCells.some(c => c.includes('allocated'));

    if (hasRefHeader || hasProgramHeader) {
      headerRowIdx = r;
      isOfficialFormat = true;
      lowerCells.forEach((cell, idx) => {
        if (cell.includes('aip ref')) colRef = idx;
        else if (cell.includes('program/project') || cell.includes('activity description')) colDesc = idx;
        else if (cell.includes('implement')) colImpl = idx;
        else if (cell.includes('expected output')) colOutput = idx;
        else if (cell.includes('funding source')) colFund = idx;
        else if (cell.includes('personal')) colPS = idx;
        else if (cell.includes('mooe') || cell.includes('maintenance')) colMOOE = idx;
        else if (cell.includes('financial')) colFin = idx;
        else if (cell.includes('capital outlay')) colCO = idx;
        else if (cell.includes('total')) colTotal = idx;
      });
      break;
    }

    if (hasSimpleHeader) {
      headerRowIdx = r;
      isOfficialFormat = false;
      break;
    }
  }

  // Fallback check if sheet doesn't have an explicit header row (e.g. pasted rows directly from Excel)
  if (headerRowIdx === -1 && matrix.length > 0) {
    const widestRow = matrix.reduce((max, r) => Math.max(max, (r || []).length), 0);
    isOfficialFormat = widestRow >= 8;
  }

  const startRow = headerRowIdx >= 0 ? headerRowIdx + 1 : 0;
  const items: ParsedAIPItem[] = [];
  let currentSector = 'General Administration';
  let lastFundingSource = 'General Fund';

  for (let r = startRow; r < matrix.length; r++) {
    const row = matrix[r] || [];
    const cells = row.map(c => String(c ?? '').trim());
    if (cells.every(c => c === '')) continue;

    // Skip sub-header column number rows like (1) (2) (3) ... (12) or Start Date / Completion Date
    const rowLower = cells.join(' ').toLowerCase();
    if (
      rowLower.includes('(1)') && rowLower.includes('(2)') ||
      rowLower.includes('start date') && rowLower.includes('completion date') ||
      rowLower.includes('prepared by') ||
      rowLower.includes('attested by') ||
      rowLower.startsWith('total:') ||
      /^total\s*:?$/i.test(cells[colRef] || '') ||
      /^total\s*:?$/i.test(cells[colDesc] || '') ||
      /^total\s*:?$/i.test(cells[colCO] || '')
    ) {
      continue;
    }

    if (isOfficialFormat) {
      const refCode = cells[colRef] || '';
      const title = cells[colDesc] || '';
      const impl = cells[colImpl] || '';
      const output = cells[colOutput] || '';
      const rawFund = cells[colFund] || '';

      const psAmt = parseMoney(row[colPS]);
      const mooeAmt = parseMoney(row[colMOOE]);
      const finAmt = parseMoney(row[colFin]);
      const coAmt = parseMoney(row[colCO]);
      const totalAmt = parseMoney(row[colTotal]);

      // Track sector headers (rows with no monetary amount)
      const combinedText = `${refCode} ${title}`.toLowerCase();
      if (psAmt === 0 && mooeAmt === 0 && finAmt === 0 && coAmt === 0 && totalAmt === 0) {
        if (combinedText.includes('general services')) currentSector = 'General Administration';
        else if (combinedText.includes('economic')) currentSector = 'Infrastructure';
        else if (combinedText.includes('environment')) currentSector = 'Infrastructure';
        else if (combinedText.includes('peace and order')) currentSector = 'Social Services';
        else if (combinedText.includes('health and nutrition')) currentSector = 'Health';
        else if (combinedText.includes('social services')) currentSector = 'Social Services';
        else if (combinedText.includes('bdrrmf') || combinedText.includes('disaster') || combinedText.includes('quick response')) {
          currentSector = 'Disaster Risk Reduction (BDRRMF)';
          lastFundingSource = 'BDRRMF 5%';
        } else if (combinedText.includes('sangguniang kabataan')) {
          currentSector = 'Sangguniang Kabataan (SK)';
          lastFundingSource = 'SK Fund 10%';
        }
        continue;
      }

      if (!title) continue;

      let category: 'Capital Outlay' | 'MOOE' | 'Personal Services' = 'MOOE';
      let amount = totalAmt;

      if (psAmt > 0) {
        category = 'Personal Services';
        if (amount <= 0) amount = psAmt;
      } else if (coAmt > 0) {
        category = 'Capital Outlay';
        if (amount <= 0) amount = coAmt;
      } else if (mooeAmt > 0) {
        category = 'MOOE';
        if (amount <= 0) amount = mooeAmt;
      } else if (finAmt > 0) {
        category = 'MOOE';
        if (amount <= 0) amount = finAmt;
      } else if (title.toLowerCase().includes('sangguniang kabataan') || refCode.toLowerCase().startsWith('9000-5')) {
        category = 'Capital Outlay';
      }

      if (amount <= 0) continue;

      const normalizedFund = normalizeFundingSource(rawFund, title, refCode) || lastFundingSource || 'General Fund';
      if (rawFund) {
        lastFundingSource = normalizedFund;
      }

      const department = inferDepartment(currentSector, refCode, title);
      const descParts: string[] = [];
      if (output) descParts.push(output);
      if (impl) descParts.push(`Implementing: ${impl}`);

      items.push({
        aip_reference_code: refCode || undefined,
        title,
        department,
        category,
        allocated_amount: amount.toFixed(2),
        funding_source: normalizedFund,
        description: descParts.join(' | ')
      });
    } else {
      // Simplified format: [Title, Department, Category, Amount, Funding Source, Description]
      const title = cells[0] || '';
      const dept = cells[1] || 'General Administration';
      const cat = normalizeCategory(cells[2] || '') || 'MOOE';
      const amt = parseMoney(row[3]);
      const fund = normalizeFundingSource(cells[4] || '', title) || 'General Fund';
      const desc = cells[5] || '';
      if (!title || amt <= 0) continue;

      items.push({
        title,
        department: dept,
        category: cat,
        allocated_amount: amt.toFixed(2),
        funding_source: fund,
        description: desc
      });
    }
  }

  return { detectedYear, items };
}

function parseDelimitedMatrix(text: string, forcedDelimiter?: string): string[][] {
  const cleanText = text.replace(/^\uFEFF/, '');
  const firstNonEmptyLine = cleanText.split(/\r?\n/).find(l => l.trim() !== '') || '';
  const delimiter = forcedDelimiter || (firstNonEmptyLine.includes('\t') ? '\t' : ',');

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    const next = cleanText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows.filter(r => r.some(c => c.trim() !== ''));
}

export async function parseOfficialAIPFile(file: File): Promise<ParsedAIPResult> {
  const lowerName = (file.name || '').toLowerCase();

  if (lowerName.endsWith('.csv') || lowerName.endsWith('.tsv') || lowerName.endsWith('.txt')) {
    const text = await file.text();
    const matrix = parseDelimitedMatrix(text, lowerName.endsWith('.tsv') ? '\t' : undefined);
    return parseMatrixRows(matrix);
  }

  // Detect legacy binary .xls (OLE2 compound file signature: D0 CF 11 E0)
  const headerSlice = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const isOleBinary =
    headerSlice.length >= 4 &&
    headerSlice[0] === 0xd0 &&
    headerSlice[1] === 0xcf &&
    headerSlice[2] === 0x11 &&
    headerSlice[3] === 0xe0;

  if (isOleBinary || (lowerName.endsWith('.xls') && !lowerName.endsWith('.xlsx'))) {
    throw new Error(
      'Legacy binary .xls files are not supported directly. Please open the file in Excel or Google Sheets and Save As .xlsx or .csv, then import again.'
    );
  }

  const sheetData = await readSheet(file);
  const matrix: unknown[][] = sheetData.map(row =>
    row.map(cell => {
      if (cell instanceof Date) return cell.toLocaleDateString('en-US');
      return cell ?? '';
    })
  );
  return parseMatrixRows(matrix);
}

export function parsePastedAIPText(text: string): ParsedAIPResult {
  const matrix = parseDelimitedMatrix(text);
  return parseMatrixRows(matrix);
}

export const STANDARD_PAGAWAN_AIP_TEMPLATE: ParsedAIPItem[] = [
  // General Services (1000-1 & 1000-2)
  { aip_reference_code: '1000-1.1', title: 'Honorarium (11 Barangay Officials)', department: 'General Administration', category: 'Personal Services', allocated_amount: '1510731.12', funding_source: 'General Fund', description: '11 Barangay Officials | Implementing: Barangay Council' },
  { aip_reference_code: '1000-1.2', title: 'Mid-Year Bonus', department: 'General Administration', category: 'Personal Services', allocated_amount: '125894.25', funding_source: 'General Fund', description: '11 Barangay Officials | Implementing: Barangay Council' },
  { aip_reference_code: '1000-1.3', title: 'Year-End Bonus', department: 'General Administration', category: 'Personal Services', allocated_amount: '125894.25', funding_source: 'General Fund', description: '11 Barangay Officials | Implementing: Barangay Council' },
  { aip_reference_code: '1000-1.4', title: 'Cash Gift', department: 'General Administration', category: 'Personal Services', allocated_amount: '60000.00', funding_source: 'General Fund', description: '11 Barangay Officials | Implementing: Barangay Council' },
  { aip_reference_code: '1000-1.5', title: 'Leave Benefits', department: 'General Administration', category: 'Personal Services', allocated_amount: '180565.34', funding_source: 'General Fund', description: '11 Barangay Officials | Implementing: Barangay Council' },
  { aip_reference_code: '1000-2.1', title: 'Traveling Expenses', department: 'General Administration', category: 'MOOE', allocated_amount: '30000.00', funding_source: 'General Fund', description: 'No. of Travel, trainings and Seminars | Implementing: Barangay Council' },
  { aip_reference_code: '1000-2.2', title: 'Trainings & Seminars', department: 'General Administration', category: 'MOOE', allocated_amount: '37022.51', funding_source: 'General Fund', description: 'No. of Travel, trainings and Seminars | Implementing: Barangay Council' },
  { aip_reference_code: '1000-2.3', title: 'Supplies and Materials', department: 'General Administration', category: 'MOOE', allocated_amount: '70000.00', funding_source: 'General Fund', description: 'Office operation | Implementing: Barangay Council' },
  { aip_reference_code: '1000-2.4', title: 'Gasoline, Oil & Lubricants', department: 'General Administration', category: 'MOOE', allocated_amount: '10000.00', funding_source: 'General Fund', description: 'Fast delivery on basic services | Implementing: Barangay Council' },
  { aip_reference_code: '1000-2.5', title: 'Electricity Expenses', department: 'General Administration', category: 'MOOE', allocated_amount: '40000.00', funding_source: 'General Fund', description: 'Whole year electricity paid | Implementing: Barangay Council' },
  { aip_reference_code: '1000-2.6', title: 'Bond Premium', department: 'General Administration', category: 'MOOE', allocated_amount: '2000.00', funding_source: 'General Fund', description: 'Implementing: Barangay Council' },
  { aip_reference_code: '1000-2.7', title: 'Auditing Services', department: 'General Administration', category: 'MOOE', allocated_amount: '5000.00', funding_source: 'General Fund', description: 'Implementing: Barangay Council' },
  { aip_reference_code: '1000-2.8', title: 'Other Expenses', department: 'General Administration', category: 'MOOE', allocated_amount: '114624.86', funding_source: 'General Fund', description: 'Implementing: Barangay Council' },
  // Economic & Environmental Services
  { aip_reference_code: '8000-1', title: 'Improvement/Rehabilitation of Barangay Road', department: 'Infrastructure', category: 'Capital Outlay', allocated_amount: '200000.00', funding_source: '20% BDF', description: 'Barangay Road rehabilitated | Implementing: Barangay Council' },
  { aip_reference_code: '9000-1', title: 'Construction of Concrete Canal', department: 'Infrastructure', category: 'Capital Outlay', allocated_amount: '355094.80', funding_source: '20% BDF', description: 'Canal Concreted | Implementing: Barangay Council' },
  // Social Services (3000)
  { aip_reference_code: '3000-1', title: 'Construction of Perimeter Fence for Multi-Purpose Building (Health Center)', department: 'Infrastructure', category: 'Capital Outlay', allocated_amount: '150000.00', funding_source: '20% BDF', description: 'Perimeter fence constructed at Health Center | Implementing: Barangay Council' },
  { aip_reference_code: '3000-2', title: 'Improvement/Rehab of Water System', department: 'Infrastructure', category: 'Capital Outlay', allocated_amount: '100000.00', funding_source: '20% BDF', description: 'Water System Improved | Implementing: Barangay Council' },
  { aip_reference_code: '3000-3', title: 'Aid to KALAHI-CIDDS NCDDP', department: 'Social Services', category: 'MOOE', allocated_amount: '36000.00', funding_source: 'General Fund', description: 'Kalahi Maintenance | Implementing: Barangay Council' },
  { aip_reference_code: '3000-4', title: 'Aid to Utility-II', department: 'Social Services', category: 'MOOE', allocated_amount: '60000.00', funding_source: 'General Fund', description: 'Utility Honorarium | Implementing: Barangay Council' },
  { aip_reference_code: '3000-5', title: 'Aid to Education', department: 'Education', category: 'MOOE', allocated_amount: '30000.00', funding_source: 'General Fund', description: 'Education assistance | Implementing: Barangay Council' },
  { aip_reference_code: '3000-6', title: 'Aid to BRK', department: 'Social Services', category: 'MOOE', allocated_amount: '60000.00', funding_source: 'General Fund', description: 'Brk Honorarium | Implementing: Barangay Council' },
  { aip_reference_code: '3000-7', title: 'Aid to Senior Citizen', department: 'Social Services', category: 'MOOE', allocated_amount: '27747.94', funding_source: 'General Fund', description: '200 senior citizens benefited | Implementing: Barangay Council' },
  { aip_reference_code: '3000-8', title: 'Aid to PWD', department: 'Social Services', category: 'MOOE', allocated_amount: '15000.00', funding_source: 'General Fund', description: "30 PWD's assisted | Implementing: Barangay Council" },
  { aip_reference_code: '3000-9', title: "Aid to Child Development Workers (2 CDW's)", department: 'Social Services', category: 'MOOE', allocated_amount: '12000.00', funding_source: 'General Fund', description: 'Assistance to 2 day Care Workers | Implementing: Barangay Council' },
  { aip_reference_code: '3000-10', title: "Aid to Child Development Center (CDC's)", department: 'Social Services', category: 'MOOE', allocated_amount: '10000.00', funding_source: 'General Fund', description: "Assistance to 2 Child Dev't Centers | Implementing: Barangay Council" },
  { aip_reference_code: '3000-11.1', title: 'Aid to Lupon', department: 'Social Services', category: 'MOOE', allocated_amount: '2000.00', funding_source: 'General Fund', description: '4 lupon members | Implementing: Barangay Council' },
  { aip_reference_code: '3000-11.2', title: 'Aid to Tanod', department: 'Social Services', category: 'MOOE', allocated_amount: '90000.00', funding_source: 'General Fund', description: 'Assistance to 18 tanods | Implementing: Barangay Council' },
  { aip_reference_code: '3000-12.1', title: 'Aid to BNS', department: 'Health', category: 'MOOE', allocated_amount: '12000.00', funding_source: 'General Fund', description: 'Assistance to BNS Activities | Implementing: Barangay Council' },
  { aip_reference_code: '3000-12.2', title: 'Aid to BHW', department: 'Health', category: 'MOOE', allocated_amount: '16000.00', funding_source: 'General Fund', description: "12 BHW's benefited | Implementing: Barangay Council" },
  { aip_reference_code: '3000-12.3', title: 'Aid to Health Programs', department: 'Health', category: 'MOOE', allocated_amount: '50000.00', funding_source: 'General Fund', description: 'Assistance to health services | Implementing: Barangay Council' },
  { aip_reference_code: '3000-13', title: 'Bookkeeper', department: 'General Administration', category: 'MOOE', allocated_amount: '6000.00', funding_source: 'General Fund', description: 'Implementing: Barangay Council' },
  { aip_reference_code: '3000-14', title: 'Road Clearing Program', department: 'Infrastructure', category: 'MOOE', allocated_amount: '36000.00', funding_source: 'General Fund', description: 'Expenses during road clearing Operations | Implementing: Barangay Council' },
  { aip_reference_code: '3000-15', title: 'Aid to Agriculture', department: 'Agriculture', category: 'MOOE', allocated_amount: '30000.00', funding_source: 'General Fund', description: 'Implementing: Barangay Council' },
  { aip_reference_code: '9000-1', title: 'SOBA (General Assembly Day)', department: 'General Administration', category: 'MOOE', allocated_amount: '20000.00', funding_source: 'General Fund', description: 'Meals and snacks for 485 households | Implementing: Barangay Council' },
  { aip_reference_code: '9000-2', title: 'Liga ng Barangay', department: 'General Administration', category: 'MOOE', allocated_amount: '4000.00', funding_source: 'General Fund', description: 'Brgy Council Attendance | Implementing: Barangay Council' },
  // BDRRMF (5%)
  { aip_reference_code: '9000-3.1.1', title: 'BDRRMF: Training and Seminars', department: 'Disaster Risk Reduction (BDRRMF)', category: 'MOOE', allocated_amount: '10000.00', funding_source: 'BDRRMF 5%', description: 'A resilient barangay | Implementing: Barangay Council' },
  { aip_reference_code: '9000-3.1.3', title: 'BDRRMF: Purchase of Food and Non-Food Supply', department: 'Disaster Risk Reduction (BDRRMF)', category: 'MOOE', allocated_amount: '37617.80', funding_source: 'BDRRMF 5%', description: 'A resilient barangay | Implementing: Barangay Council' },
  { aip_reference_code: '9000-3.1.4', title: 'BDRRMF: Purchase of Fuel / Lubricants', department: 'Disaster Risk Reduction (BDRRMF)', category: 'MOOE', allocated_amount: '10000.00', funding_source: 'BDRRMF 5%', description: 'A resilient barangay | Implementing: Barangay Council' },
  { aip_reference_code: '9000-3.1.5', title: 'BDRRMF: Purchase of Rescue Uniform', department: 'Disaster Risk Reduction (BDRRMF)', category: 'MOOE', allocated_amount: '10000.00', funding_source: 'BDRRMF 5%', description: 'A resilient barangay | Implementing: Barangay Council' },
  { aip_reference_code: '9000-3.1.6', title: 'BDRRMF: Tree Planting', department: 'Disaster Risk Reduction (BDRRMF)', category: 'MOOE', allocated_amount: '5000.00', funding_source: 'BDRRMF 5%', description: 'A resilient barangay | Implementing: Barangay Council' },
  { aip_reference_code: '9000-3.1.7', title: 'BDRRMF: Purchase of Construction Materials for Rehabilitation of Damage', department: 'Disaster Risk Reduction (BDRRMF)', category: 'MOOE', allocated_amount: '5000.00', funding_source: 'BDRRMF 5%', description: 'A resilient barangay | Implementing: Barangay Council' },
  { aip_reference_code: '9000-3.1.8', title: 'BDRRMF: Insurance', department: 'Disaster Risk Reduction (BDRRMF)', category: 'MOOE', allocated_amount: '22000.00', funding_source: 'BDRRMF 5%', description: 'A resilient barangay | Implementing: Barangay Council' },
  { aip_reference_code: '9000-3.1.9', title: 'BDRRMF: Purchase of Rescue Equipment', department: 'Disaster Risk Reduction (BDRRMF)', category: 'Capital Outlay', allocated_amount: '50000.00', funding_source: 'BDRRMF 5%', description: 'A resilient barangay | Implementing: Barangay Council' },
  // Quick Response Fund
  { aip_reference_code: '9000-4.1', title: 'BDRRMF QRF: Purchase of Food and Non-Food Supply', department: 'Disaster Risk Reduction (BDRRMF)', category: 'MOOE', allocated_amount: '54121.91', funding_source: 'BDRRMF 5%', description: 'Quick Response Fund | Implementing: Barangay Council' },
  { aip_reference_code: '9000-4.2', title: 'BDRRMF QRF: Purchase of Fuel / Lubricants', department: 'Disaster Risk Reduction (BDRRMF)', category: 'MOOE', allocated_amount: '10000.00', funding_source: 'BDRRMF 5%', description: 'Quick Response Fund | Implementing: Barangay Council' },
  // Sangguniang Kabataan (SK)
  { aip_reference_code: '9000-5', title: 'Appropriation for Sangguniang Kabataan (SK)', department: 'Sangguniang Kabataan (SK)', category: 'Capital Outlay', allocated_amount: '427479.42', funding_source: 'SK Fund 10%', description: '10% Sangguniang Kabataan Allocation' }
];

export async function downloadOfficialAIPTemplate(year: number) {
  const rows: (string | number)[][] = [
    [`FY ${year || 2025} ANNUAL INVESTMENT PROGRAM (AIP)`],
    ['By Program / Project / Activity by Sector — Barangay Pagawan, Manticao, Misamis Oriental'],
    [],
    [
      'AIP Ref. Code',
      'Program/Project/Activity Description',
      'Implementing Office/Unit',
      'Start Date',
      'Completion Date',
      'Expected Outputs',
      'Funding Source',
      'Personal Services',
      'Maintenance & Other Operating Expenses (MOOE)',
      'Financial Expenses',
      'Capital Outlay',
      'Total'
    ]
  ];

  for (const item of STANDARD_PAGAWAN_AIP_TEMPLATE) {
    const refMatch = item.description.match(/AIP Ref:\s*([^\s|]+)/i);
    const refCode = item.aip_reference_code || (refMatch ? refMatch[1] : '');
    const amt = parseFloat(item.allocated_amount) || 0;
    rows.push([
      refCode,
      item.title,
      'Barangay Council',
      `January ${year || 2025}`,
      `December ${year || 2025}`,
      item.description.replace(/AIP Ref:\s*[^\s|]+\s*\|\s*/i, '').replace(/\s*\|\s*Implementing:.*$/i, ''),
      item.funding_source,
      item.category === 'Personal Services' ? amt : '',
      item.category === 'MOOE' ? amt : '',
      '',
      item.category === 'Capital Outlay' ? amt : '',
      amt
    ]);
  }

  await writeXlsxFile(rows, {
    sheet: `FY ${year || 2025} AIP`
  }).toFile(`Barangay_Pagawan_FY_${year || 2025}_AIP_Template.xlsx`);
}
