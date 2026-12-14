const jwt = require('jsonwebtoken');
const { db } = require('../db/database');
const { getJwtSecret } = require('../config/security');

async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ message: 'Authentication token required.' });
  }

  let secret;
  try {
    secret = getJwtSecret();
  } catch {
    return res.status(500).json({ message: 'Server authentication configuration error.' });
  }

  let decodedUser;
  try {
    decodedUser = jwt.verify(token, secret, { algorithms: ['HS256'] });
  } catch {
    return res.status(403).json({ message: 'Invalid or expired token.' });
  }

  try {
    const user = decodedUser.jti
      ? await db.get(
          `SELECT u.id, u.username, u.role, u.status, u.full_name, u.email,
                  COALESCE(u.token_version, 0) AS token_version,
                  EXISTS(SELECT 1 FROM revoked_tokens rt WHERE rt.jti = $2) AS is_revoked
           FROM users u
           WHERE u.id = $1`,
          [decodedUser.id, decodedUser.jti]
        )
      : await db.get(
          'SELECT id, username, role, status, full_name, email, COALESCE(token_version, 0) AS token_version, FALSE AS is_revoked FROM users WHERE id = $1',
          [decodedUser.id]
        );

    if (user?.is_revoked) {
      return res.status(403).json({ message: 'Session has been logged out or revoked. Please log in again.' });
    }

    if (!user) {
      return res.status(404).json({ message: 'User no longer exists.' });
    }

    if (user.status === 'suspended') {
      return res.status(403).json({
        code: 'ACCOUNT_SUSPENDED',
        message: 'Your account has been temporarily suspended. Please visit the Barangay Office to inquire about the reason for your suspension or submit an appeal to request account restoration.'
      });
    }

    if (user.status === 'deleted') {
      return res.status(403).json({
        code: 'ACCOUNT_DELETED',
        message: 'Your account has been deleted and is no longer accessible. Please contact the Barangay Office if you believe this action was made in error.'
      });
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
    console.error('Authentication check error:', dbError.message);
    return res.status(500).json({ message: 'Database error during authentication check.' });
  }
}

module.exports = authenticateToken;
