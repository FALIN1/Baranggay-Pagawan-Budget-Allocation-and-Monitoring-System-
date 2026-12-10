const { logAudit } = require('../db/database');

function roleCheck(allowedRoles = []) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Unauthorized. Authentication required.' });
    }

    if (!allowedRoles.includes(req.user.role)) {
      await logAudit(
        req.user.id,
        'UNAUTHORIZED_ACCESS_ATTEMPT',
        'security',
        null,
        `Role "${req.user.role}" attempted restricted action ${req.method} ${req.originalUrl}`,
        req.ip
      );
      return res.status(403).json({ message: 'Forbidden. You do not have permission to access this resource.' });
    }

    next();
  };
}

module.exports = roleCheck;
