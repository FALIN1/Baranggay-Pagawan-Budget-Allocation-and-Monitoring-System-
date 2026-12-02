/**
 * Import script for FY 2024 Annual Investment Program (AIP)
 * Barangay Pagawan, Municipality of Manticao, Misamis Oriental
 * Total: PHP 4,274,794.20
 */

const Database = require('better-sqlite3');
const path = require('path');

const dbPath = path.join(__dirname, '../data/barangay.db');
const db = new Database(dbPath);

const aipItems2024 = [
  // --- GENERAL SERVICES (1000) ---
  // Administrative and Legislative Services (1000-1)
  {
    title: 'Honorarium (11 Barangay Officials)',
    department: 'General Administration',
    category: 'Personal Services',
    allocated_amount: 1510731.12,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-1.1 | 11 Barangay Officials Honorarium | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Mid-Year Bonus',
    department: 'General Administration',
    category: 'Personal Services',
    allocated_amount: 125894.25,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-1.2 | 11 Barangay Officials Mid-Year Bonus | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Year-End Bonus',
    department: 'General Administration',
    category: 'Personal Services',
    allocated_amount: 125894.25,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-1.3 | 11 Barangay Officials Year-End Bonus | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Cash Gift',
    department: 'General Administration',
    category: 'Personal Services',
    allocated_amount: 60000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-1.4 | 11 Barangay Officials Cash Gift | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Leave Benefits',
    department: 'General Administration',
    category: 'Personal Services',
    allocated_amount: 180565.34,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-1.5 | 11 Barangay Officials Leave Benefits | Implementing: Barangay Council',
    status: 'planned'
  },

  // Maintenance & Other Operating Expenses (1000-2)
  {
    title: 'Traveling Expenses',
    department: 'General Administration',
    category: 'MOOE',
    allocated_amount: 30000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-2.1 | Official travel and conferences | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Trainings & Seminars',
    department: 'General Administration',
    category: 'MOOE',
    allocated_amount: 37022.51,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-2.2 | Seminars and capacity development | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Supplies and Materials',
    department: 'General Administration',
    category: 'MOOE',
    allocated_amount: 70000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-2.3 | Office operations supplies | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Gasoline, Oil & Lubricants',
    department: 'General Administration',
    category: 'MOOE',
    allocated_amount: 10000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-2.4 | Fast delivery on basic services vehicle fuel | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Electricity Expenses',
    department: 'General Administration',
    category: 'MOOE',
    allocated_amount: 40000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-2.5 | Whole year electricity paid | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Bond Premium',
    department: 'General Administration',
    category: 'MOOE',
    allocated_amount: 2000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-2.6 | Fidelity bond premium for accountable officials | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Auditing Services',
    department: 'General Administration',
    category: 'MOOE',
    allocated_amount: 5000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-2.7 | Auditing and accounting compliance services',
    status: 'planned'
  },
  {
    title: 'Other Expenses',
    department: 'General Administration',
    category: 'MOOE',
    allocated_amount: 114624.86,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 1000-2.8 | Other general operating expenses',
    status: 'planned'
  },

  // --- ECONOMIC SERVICES (8000) ---
  {
    title: 'Improvement/Rehabilitation of Barangay Road',
    department: 'Infrastructure',
    category: 'Capital Outlay',
    allocated_amount: 200000.00,
    funding_source: '20% BDF',
    aip_year: 2024,
    description: 'AIP Ref: 8000-1 | Barangay Road rehabilitated | Implementing: Barangay Council',
    status: 'planned'
  },

  // --- ENVIRONMENTAL SERVICES (9000) ---
  {
    title: 'Construction of Concrete Canal',
    department: 'Infrastructure',
    category: 'Capital Outlay',
    allocated_amount: 355094.80,
    funding_source: '20% BDF',
    aip_year: 2024,
    description: 'AIP Ref: 9000-1 | Drainage canal concreted | Implementing: Barangay Council',
    status: 'planned'
  },

  // --- SOCIAL SERVICES (3000) ---
  {
    title: 'Construction of Perimeter Fence for Multi-Purpose Building (Health Center)',
    department: 'Infrastructure',
    category: 'Capital Outlay',
    allocated_amount: 150000.00,
    funding_source: '20% BDF',
    aip_year: 2024,
    description: 'AIP Ref: 3000-1 | Perimeter fence constructed at Health Center | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Improvement/Rehab of Water System',
    department: 'Infrastructure',
    category: 'Capital Outlay',
    allocated_amount: 100000.00,
    funding_source: '20% BDF',
    aip_year: 2024,
    description: 'AIP Ref: 3000-2 | Barangay water system improved | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Aid to KALAHI-CIDDS NCDDP',
    department: 'Social Services',
    category: 'MOOE',
    allocated_amount: 36000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-3 | Kalahi maintenance and counterpart | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Aid to Utility-II',
    department: 'Social Services',
    category: 'MOOE',
    allocated_amount: 60000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-4 | Utility worker honorarium | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Aid to Education',
    department: 'Education',
    category: 'MOOE',
    allocated_amount: 30000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-5 | Education assistance and learning support | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Aid to BRK',
    department: 'Social Services',
    category: 'MOOE',
    allocated_amount: 60000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-6 | Barangay health/community honorarium | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Aid to Senior Citizen',
    department: 'Social Services',
    category: 'MOOE',
    allocated_amount: 27747.94,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-7 | 200 senior citizens benefited | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Aid to PWD',
    department: 'Social Services',
    category: 'MOOE',
    allocated_amount: 15000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-8 | 30 PWDs assisted | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: "Aid to Child Development Workers (2 CDW's)",
    department: 'Social Services',
    category: 'MOOE',
    allocated_amount: 12000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-9 | Assistance to 2 Day Care Workers | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: "Aid to Child Development Center (CDC's)",
    department: 'Social Services',
    category: 'MOOE',
    allocated_amount: 10000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: "AIP Ref: 3000-10 | Assistance to 2 Child Dev't Centers | Implementing: Barangay Council",
    status: 'planned'
  },

  // Peace and Order (3000-11)
  {
    title: 'Aid to Lupon',
    department: 'Social Services',
    category: 'MOOE',
    allocated_amount: 2000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-11.1 | 4 Lupon Tagapamayapa members | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Aid to Tanod',
    department: 'Social Services',
    category: 'MOOE',
    allocated_amount: 90000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-11.2 | Assistance to 18 Barangay Tanods | Implementing: Barangay Council',
    status: 'planned'
  },

  // Health and Nutrition (3000-12)
  {
    title: 'Aid to BNS',
    department: 'Health',
    category: 'MOOE',
    allocated_amount: 12000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-12.1 | Assistance to Barangay Nutrition Scholar activities | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Aid to BHW',
    department: 'Health',
    category: 'MOOE',
    allocated_amount: 16000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-12.2 | 12 Barangay Health Workers benefited | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Aid to Health Programs',
    department: 'Health',
    category: 'MOOE',
    allocated_amount: 50000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-12.3 | Community health programs and medicine assistance | Implementing: Barangay Council',
    status: 'planned'
  },

  // Other Services (3000-13 to 3000-15)
  {
    title: 'Bookkeeper',
    department: 'General Administration',
    category: 'MOOE',
    allocated_amount: 6000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-13 | Bookkeeper honorarium | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Road Clearing Program',
    department: 'Infrastructure',
    category: 'MOOE',
    allocated_amount: 36000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-14 | Expenses during road clearing operations | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Aid to Agriculture',
    department: 'Agriculture',
    category: 'MOOE',
    allocated_amount: 30000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 3000-15 | Agriculture support and farmer assistance | Implementing: Barangay Council',
    status: 'planned'
  },

  // Others Services (9000-1, 9000-2)
  {
    title: 'SOBA (General Assembly Day)',
    department: 'General Administration',
    category: 'MOOE',
    allocated_amount: 20000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 9000-1 | State of Barangay Address: Meals and snacks for 485 households | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'Liga ng Barangay',
    department: 'General Administration',
    category: 'MOOE',
    allocated_amount: 4000.00,
    funding_source: 'General Fund',
    aip_year: 2024,
    description: 'AIP Ref: 9000-2 | Barangay Council Liga attendance and dues | Implementing: Barangay Council',
    status: 'planned'
  },

  // --- BDRRMF (Disaster Preparedness, Prevention, Mitigation) ---
  {
    title: 'BDRRMF: Training and Seminars',
    department: 'Disaster Risk Reduction (BDRRMF)',
    category: 'MOOE',
    allocated_amount: 10000.00,
    funding_source: 'BDRRMF 5%',
    aip_year: 2024,
    description: 'AIP Ref: 9000-3.1.1 | Disaster preparedness training and seminars | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'BDRRMF: Purchase of Food and Non-Food Supply',
    department: 'Disaster Risk Reduction (BDRRMF)',
    category: 'MOOE',
    allocated_amount: 37617.80,
    funding_source: 'BDRRMF 5%',
    aip_year: 2024,
    description: 'AIP Ref: 9000-3.1.2 | Relief prepositioning food and supplies | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'BDRRMF: Purchase of Fuel / Lubricants',
    department: 'Disaster Risk Reduction (BDRRMF)',
    category: 'MOOE',
    allocated_amount: 10000.00,
    funding_source: 'BDRRMF 5%',
    aip_year: 2024,
    description: 'AIP Ref: 9000-3.1.3 | Fuel for disaster rescue vehicles | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'BDRRMF: Purchase of Rescue Uniform',
    department: 'Disaster Risk Reduction (BDRRMF)',
    category: 'MOOE',
    allocated_amount: 10000.00,
    funding_source: 'BDRRMF 5%',
    aip_year: 2024,
    description: 'AIP Ref: 9000-3.1.4 | Rescue responder uniform and gear | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'BDRRMF: Tree Planting',
    department: 'Disaster Risk Reduction (BDRRMF)',
    category: 'MOOE',
    allocated_amount: 5000.00,
    funding_source: 'BDRRMF 5%',
    aip_year: 2024,
    description: 'AIP Ref: 9000-3.1.5 | Climate change and flood mitigation tree planting | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'BDRRMF: Purchase of Construction Materials for Rehabilitation of Damage',
    department: 'Disaster Risk Reduction (BDRRMF)',
    category: 'MOOE',
    allocated_amount: 5000.00,
    funding_source: 'BDRRMF 5%',
    aip_year: 2024,
    description: 'AIP Ref: 9000-3.1.6 | Emergency damage repair construction materials | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'BDRRMF: Insurance',
    department: 'Disaster Risk Reduction (BDRRMF)',
    category: 'MOOE',
    allocated_amount: 22000.00,
    funding_source: 'BDRRMF 5%',
    aip_year: 2024,
    description: 'AIP Ref: 9000-3.1.7 | Calamity and responder insurance coverage | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'BDRRMF: Purchase of Rescue Equipment',
    department: 'Disaster Risk Reduction (BDRRMF)',
    category: 'Capital Outlay',
    allocated_amount: 50000.00,
    funding_source: 'BDRRMF 5%',
    aip_year: 2024,
    description: 'AIP Ref: 9000-3.1.8 | Emergency disaster rescue equipment | Implementing: Barangay Council',
    status: 'planned'
  },

  // --- QUICK RESPONSE FUND (30% of 5% BDRRMF) ---
  {
    title: 'BDRRMF QRF: Purchase of Food and Non-Food Supply',
    department: 'Disaster Risk Reduction (BDRRMF)',
    category: 'MOOE',
    allocated_amount: 54121.91,
    funding_source: 'BDRRMF 5%',
    aip_year: 2024,
    description: 'AIP Ref: 9000-4.1 | Quick Response Fund standby relief supplies | Implementing: Barangay Council',
    status: 'planned'
  },
  {
    title: 'BDRRMF QRF: Purchase of Fuel / Lubricants',
    department: 'Disaster Risk Reduction (BDRRMF)',
    category: 'MOOE',
    allocated_amount: 10000.00,
    funding_source: 'BDRRMF 5%',
    aip_year: 2024,
    description: 'AIP Ref: 9000-4.2 | Quick Response Fund standby fuel | Implementing: Barangay Council',
    status: 'planned'
  },

  // --- SANGGUNIANG KABATAAN (10% SK FUND) ---
  {
    title: 'Appropriation for Sangguniang Kabataan (SK)',
    department: 'Sangguniang Kabataan (SK)',
    category: 'Capital Outlay',
    allocated_amount: 427479.42,
    funding_source: '10% SK Fund',
    aip_year: 2024,
    description: 'AIP Ref: 9000-5 | 10% Barangay fund statutory allocation for Sangguniang Kabataan youth development programs',
    status: 'planned'
  }
];

// Execution function
function import2024AIP() {
  console.log(`Starting import of ${aipItems2024.length} FY 2024 AIP items for Barangay Pagawan...`);
  
  // Calculate total
  const sum = aipItems2024.reduce((acc, curr) => acc + curr.allocated_amount, 0);
  console.log(`Computed total: PHP ${sum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

  const captain = db.prepare("SELECT id FROM users WHERE role = 'captain' LIMIT 1").get();
  const createdBy = captain ? captain.id : 1;

  const insert = db.prepare(`
    INSERT INTO budget_items (title, department, category, allocated_amount, used_amount, status, funding_source, aip_year, description, created_by)
    VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
  `);

  const deleteExisting = db.prepare("DELETE FROM budget_items WHERE aip_year = 2024");
  
  const transaction = db.transaction(() => {
    deleteExisting.run();
    for (const item of aipItems2024) {
      insert.run(
        item.title,
        item.department,
        item.category,
        item.allocated_amount,
        item.status,
        item.funding_source,
        item.aip_year,
        item.description,
        createdBy
      );
    }
  });

  transaction();
  console.log('✅ Successfully imported all 46 items into budget_items table!');
}

if (require.main === module) {
  import2024AIP();
}

module.exports = { aipItems2024, import2024AIP };
