const path = require('path');
const { restoreDbFromCloud, isCloudSyncEnabled } = require('../src/services/cloudSync');
const app = require('../src/server');

let cloudRestored = false;
const dbPath = process.env.VERCEL
  ? '/tmp/aks-minimart-data/aks_minimart.db'
  : path.join(__dirname, '../data/aks_minimart.db');

module.exports = async (req, res) => {
  if (!cloudRestored && isCloudSyncEnabled()) {
    cloudRestored = true;
    await restoreDbFromCloud(dbPath).catch(() => {});
  }
  return app(req, res);
};
