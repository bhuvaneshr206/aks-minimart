const fs = require('fs');
const zlib = require('zlib');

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
const SNAPSHOT_PREFIX = 'gzip-v1:';
const SQLITE_HEADER = Buffer.from('SQLite format 3\\0', 'binary');

function isValidSqliteBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length > 100 && buf.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER);
}
let lastSyncAt = 0;

async function restoreDbFromCloud(dbPath) {
  const { url, token } = getUpstashConfig();
  if (!url || !token) return false;
  try {
    const res = await fetch(`${url}/get/${CLOUD_KEY}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      console.warn('[Cloud Sync] Restore read failed with HTTP status:', res.status);
      return false;
    }
    const data = await res.json();
    if (data && typeof data.result === 'string' && data.result.length > 100) {
      const stored = data.result;
      const encoded = stored.startsWith(SNAPSHOT_PREFIX) ? stored.slice(SNAPSHOT_PREFIX.length) : stored;
      const compressedOrRaw = Buffer.from(encoded, 'base64');
      const buf = stored.startsWith(SNAPSHOT_PREFIX) ? zlib.gunzipSync(compressedOrRaw) : compressedOrRaw;
      if (isValidSqliteBuffer(buf)) {
        fs.writeFileSync(dbPath, buf);
        return true;
      }
      console.warn('[Cloud Sync] Restore snapshot rejected: invalid SQLite file header.');
    }
  } catch (err) {
    console.warn('[Cloud Sync] Restore failed:', err && err.name === 'TimeoutError' ? 'request timed out' : (err.message || 'request error'));
  }
  return false;
}

async function backupDbToCloudOnce(dbPath) {
  const { url, token } = getUpstashConfig();
  if (!url || !token || !fs.existsSync(dbPath)) return false;
  try {
    const raw = fs.readFileSync(dbPath);
    if (!isValidSqliteBuffer(raw)) {
      console.warn('[Cloud Sync] Backup skipped: local file is not a valid SQLite database.');
      return false;
    }
    const compressed = zlib.gzipSync(raw, { level: 6 });
    const payload = SNAPSHOT_PREFIX + compressed.toString('base64');
    const res = await fetch(`${url}/set/${CLOUD_KEY}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && data.result === 'OK') {
        lastSyncAt = Date.now();
        return true;
      }
      console.warn('[Cloud Sync] Backup endpoint returned an unexpected response.');
      return false;
    }
    console.warn('[Cloud Sync] Backup write failed with HTTP status:', res.status);
  } catch (err) {
    console.warn('[Cloud Sync] Database backup failed:', err && err.name === 'TimeoutError' ? 'request timed out' : (err.message || 'request error'));
  }
  return false;
}

let backupQueue = Promise.resolve();

function backupDbToCloudNow(dbPath) {
  const task = () => backupDbToCloudOnce(dbPath);
  const pending = backupQueue.then(task, task);
  backupQueue = pending.catch(() => false);
  return pending;
}

function scheduleCloudBackup(dbPath) {
  if (!isCloudSyncEnabled()) return;
  backupDbToCloudNow(dbPath).catch(() => {});
}

module.exports = {
  isCloudSyncEnabled,
  restoreDbFromCloud,
  backupDbToCloudNow,
  scheduleCloudBackup,
  getLastSyncAt: () => lastSyncAt,
};
