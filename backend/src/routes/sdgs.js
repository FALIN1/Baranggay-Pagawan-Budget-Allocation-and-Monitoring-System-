const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const { getSdgDashboardSummary } = require('../utils/sdgs');

// GET /api/sdgs
router.get('/', authenticateToken, async (req, res) => {
  try {
    const sdgs = await db.all('SELECT id, number, name, color, icon FROM sdgs ORDER BY number ASC');
    res.json(sdgs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving Sustainable Development Goals.' });
  }
});

// GET /api/sdgs/summary
router.get('/summary', authenticateToken, async (req, res) => {
  try {
    const summary = await getSdgDashboardSummary(req.query.year || null, {
      approvedOnly: req.user.role === 'resident'
    });
    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving SDG alignment summary.' });
  }
});

module.exports = router;
