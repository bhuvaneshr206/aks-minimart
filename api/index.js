const { backupDbToCloudNow, isCloudSyncEnabled } = require('../src/services/cloudSync');
const { ensureCloudRestored, dbPath, isDbDirty, getDbDirtyVersion, clearDbDirty } = require('../src/db/schema');
const { seedDatabase } = require('../src/db/seed');
const app = require('../src/server');

let initialized = false;
let initializationPromise = null;

async function initializeDatabaseOnce() {
  if (initialized) return;
  if (!initializationPromise) {
    initializationPromise = (async () => {
      // Use the same cached restore promise as the Express middleware. This avoids
      // restoring the same Upstash snapshot twice during a Vercel cold start.
      await ensureCloudRestored();
      // server.js seeds before the cloud snapshot is loaded; run migrations/seeds
      // once more after restore so a restored database has the current schema.
      seedDatabase();
      initialized = true;
    })();
  }
  await initializationPromise;
}

module.exports = async (req, res) => {
  await initializeDatabaseOnce();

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
