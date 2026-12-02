const jwt = require('jsonwebtoken');
const { db } = require('../db/database');

const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_key_for_barangay_budget';

function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ message: 'Authentication token required.' });
  }

  jwt.verify(token, JWT_SECRET, (err, decodedUser) => {
    if (err) {
      return res.status(403).json({ message: 'Invalid or expired token.' });
    }

    // Double check user status in database (in case they were suspended)
    try {
      const user = db.prepare('SELECT id, username, role, status, full_name FROM users WHERE id = ?').get(decodedUser.id);
      
      if (!user) {
        return res.status(404).json({ message: 'User no longer exists.' });
      }

      if (user.status !== 'active') {
        return res.status(403).json({ message: `Access denied. Your account is ${user.status}.` });
      }

      req.user = user;
      next();
    } catch (dbError) {
      return res.status(500).json({ message: 'Database error during authentication check.' });
    }
  });
}

module.exports = authenticateToken;
