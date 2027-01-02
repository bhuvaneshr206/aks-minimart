const fs = require('fs');

function isCloudSyncEnabled() {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

const CLOUD_KEY = 'aks_minimart_db_snapshot_v1';
let syncTimer = null;
let lastSyncAt = 0;

async function restoreDbFromCloud(dbPath) {
  if (!isCloudSyncEnabled()) return false;
  try {
    const url = `${process.env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, '')}/get/${CLOUD_KEY}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}` },
    });
    if (!res.ok) return false;
    const data = await res.json();
    if (data && typeof data.result === 'string' && data.result.length > 100) {
      const buf = Buffer.from(data.result, 'base64');
      fs.writeFileSync(dbPath, buf);
      return true;
    }
  } catch (_) {}
  return false;
}

async function backupDbToCloudNow(dbPath) {
  if (!isCloudSyncEnabled() || !fs.existsSync(dbPath)) return false;
  try {
    const b64 = fs.readFileSync(dbPath).toString('base64');
    const url = `${process.env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, '')}/set/${CLOUD_KEY}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(b64),
    });
    if (res.ok) {
      lastSyncAt = Date.now();
      return true;
    }
  } catch (_) {}
  return false;
}

function scheduleCloudBackup(dbPath) {
  if (!isCloudSyncEnabled()) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    backupDbToCloudNow(dbPath).catch(() => {});
  }, 1200);
}

module.exports = {
  isCloudSyncEnabled,
  restoreDbFromCloud,
  backupDbToCloudNow,
  scheduleCloudBackup,
  getLastSyncAt: () => lastSyncAt,
};
