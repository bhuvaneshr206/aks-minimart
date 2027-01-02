const { restoreDbFromCloud, backupDbToCloudNow, isCloudSyncEnabled } = require('../src/services/cloudSync');
const { dbPath, reopenDb, isDbDirty, clearDbDirty } = require('../src/db/schema');
const { seedDatabase } = require('../src/db/seed');
const app = require('../src/server');

let cloudRestored = false;

module.exports = async (req, res) => {
  if (!cloudRestored && isCloudSyncEnabled()) {
    cloudRestored = true;
    const restored = await restoreDbFromCloud(dbPath).catch(() => false);
    if (restored) {
      reopenDb(true);
      seedDatabase();
      clearDbDirty();
    }
  }

  if (isCloudSyncEnabled()) {
    let flushed = false;
    const flushCloud = async () => {
      if (flushed) return;
      flushed = true;
      if (isDbDirty()) {
        const version = getDbDirtyVersion();
        const saved = await backupDbToCloudNow(dbPath).catch(() => false);
        if (saved) clearDbDirty(version);
      }
    };

    const origJson = res.json.bind(res);
    const origSend = res.send.bind(res);
    const origRedirect = res.redirect.bind(res);

    res.json = (body) => {
      flushCloud().then(() => origJson(body)).catch(() => origJson(body));
      return res;
    };
    res.send = (body) => {
      flushCloud().then(() => origSend(body)).catch(() => origSend(body));
      return res;
    };
    res.redirect = (...args) => {
      flushCloud().then(() => origRedirect(...args)).catch(() => origRedirect(...args));
      return res;
    };
  }

  return app(req, res);
};
