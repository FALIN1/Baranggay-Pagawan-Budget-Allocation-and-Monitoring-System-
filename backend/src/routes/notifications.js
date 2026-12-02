const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const authenticateToken = require('../middleware/auth');

// GET /api/notifications - get current user's notifications
router.get('/', authenticateToken, (req, res) => {
  try {
    const notifications = db.prepare(`
      SELECT * FROM notifications 
      WHERE user_id = ? 
      ORDER BY created_at DESC 
      LIMIT 50
    `).all(req.user.id);
    
    // Map is_read 0/1 to boolean for frontend consistency
    const formatted = notifications.map(n => ({
      ...n,
      is_read: n.is_read === 1
    }));
    
    res.json(formatted);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving notifications.' });
  }
});

// PUT /api/notifications/:id/read - mark notification as read
router.put('/:id/read', authenticateToken, (req, res) => {
  try {
    const notif = db.prepare('SELECT * FROM notifications WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!notif) {
      return res.status(404).json({ message: 'Notification not found.' });
    }

    db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ?').run(req.params.id);
    res.json({ message: 'Notification marked as read.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating notification status.' });
  }
});

// PUT /api/notifications/read-all - mark all user notifications as read
router.put('/read-all', authenticateToken, (req, res) => {
  try {
    db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.user.id);
    res.json({ message: 'All notifications marked as read.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating notifications.' });
  }
});

module.exports = router;
