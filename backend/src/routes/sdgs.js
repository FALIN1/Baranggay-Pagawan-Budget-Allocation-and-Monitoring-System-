const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const { getSdgDashboardSummary } = require('../utils/sdgs');

// GET /api/sdgs - list all 17 UN Sustainable Development Goals
router.get('/', authenticateToken, (req, res) => {
  try {
    const sdgs = db.prepare('SELECT id, number, name, color, icon FROM sdgs ORDER BY number ASC').all();
    res.json(sdgs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving Sustainable Development Goals.' });
  }
});

// GET /api/sdgs/summary - real-time project & budget stats per SDG (no double-counting on overall total)
router.get('/summary', authenticateToken, (req, res) => {
  try {
    const summary = getSdgDashboardSummary(req.query.year || null);
    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving SDG alignment summary.' });
  }
});

module.exports = router;
