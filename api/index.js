const { app, initDatabase } = require('../backend/src/app');

module.exports = async (req, res) => {
  await initDatabase();
  return app(req, res);
};
