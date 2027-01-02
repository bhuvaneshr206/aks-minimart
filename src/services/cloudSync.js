const fs = require('fs');

function getUpstashConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
  return { url: url.replace(/\/+$/, ''), token };
}

function isCloudSyncEnabled() {
  const { url, token } = getUpstashConfig();
  return Boolean(url && token);
}

const CLOUD_KEY = 'aks_minimart_db_snapshot_v1';
let lastSyncAt = 0;
let backupQueue = Promise.resolve();

async function restoreDbFromCloud(dbPath) {
  const { url, token } = getUpstashConfig();
  if (!url || !token) return false;
  try {
    const res = await fetch(`${url}/get/${CLOUD_KEY}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2500),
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

async function backupDbToCloudOnce(dbPath) {
  const { url, token } = getUpstashConfig();
  if (!url || !token || !fs.existsSync(dbPath)) return false;
  try {
    const b64 = fs.readFileSync(dbPath).toString('base64');
    const res = await fetch(`${url}/set/${CLOUD_KEY}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(b64),
      // Prevent a stalled Redis request from holding a Vercel function open.
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      lastSyncAt = Date.now();
      return true;
    }
  } catch (err) {
    console.warn('[Cloud Sync] Database backup failed:', err && err.name === 'TimeoutError' ? 'request timed out' : (err.message || 'request error'));
  }
  return false;
}

function backupDbToCloudNow(dbPath) {
  // Serialize snapshots so a slower, older request cannot overwrite a newer DB snapshot.
  const task = () => backupDbToCloudOnce(dbPath);
  const pending = backupQueue.then(task, task);
  backupQueue = pending.catch(() => false);
  return pending;
}

function scheduleCloudBackup(dbPath) {
  if (!isCloudSyncEnabled()) return;
  // Fire immediately (no setTimeout) so Vercel serverless does not freeze before syncing
  backupDbToCloudNow(dbPath).catch(() => {});
}

module.exports = {
  isCloudSyncEnabled,
  restoreDbFromCloud,
  backupDbToCloudNow,
  scheduleCloudBackup,
  getLastSyncAt: () => lastSyncAt,
};
