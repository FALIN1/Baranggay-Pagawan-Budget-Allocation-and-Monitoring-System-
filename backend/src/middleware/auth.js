const jwt = require('jsonwebtoken');
const { db } = require('../db/database');
const { getJwtSecret } = require('../config/security');

function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ message: 'Authentication token required.' });
  }

  let secret;
  try {
    secret = getJwtSecret();
  } catch (cfgErr) {
    return res.status(500).json({ message: 'Server authentication configuration error.' });
  }

  jwt.verify(token, secret, (err, decodedUser) => {
    if (err) {
      return res.status(403).json({ message: 'Invalid or expired token.' });
    }

    try {
      if (decodedUser.jti) {
        const revoked = db.prepare('SELECT 1 FROM revoked_tokens WHERE jti = ?').get(decodedUser.jti);
        if (revoked) {
          return res.status(403).json({ message: 'Session has been logged out or revoked. Please log in again.' });
        }
      }

      const user = db.prepare('SELECT id, username, role, status, full_name, COALESCE(token_version, 0) AS token_version FROM users WHERE id = ?').get(decodedUser.id);

      if (!user) {
        return res.status(404).json({ message: 'User no longer exists.' });
      }

      if (user.status !== 'active') {
        return res.status(403).json({ message: `Access denied. Your account is ${user.status}.` });
      }

      const tokenVersion = Number(decodedUser.tv || 0);
      if (tokenVersion !== Number(user.token_version || 0)) {
        return res.status(403).json({ message: 'Session expired due to security update. Please log in again.' });
      }

      req.user = user;
      req.tokenJti = decodedUser.jti || null;
      req.tokenExp = decodedUser.exp || null;
      next();
    } catch (dbError) {
      return res.status(500).json({ message: 'Database error during authentication check.' });
    }
  });
}

module.exports = authenticateToken;
