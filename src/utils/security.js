const crypto = require('crypto');

function normalizeEmail(rawEmail) {
  const email = String(rawEmail || '').trim().toLowerCase();
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) return email;
  let local = email.slice(0, atIdx);
  let domain = email.slice(atIdx + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') {
    const plusIdx = local.indexOf('+');
    if (plusIdx !== -1) local = local.slice(0, plusIdx);
    local = local.replace(/\./g, '');
  }
  return `${local}@${domain}`;
}

function isValidGmail(email) {
  const e = String(email || '').trim().toLowerCase();
  return /^[^\s@]+@(gmail\.com|googlemail\.com)$/.test(e);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function validateStrongPassword(password) {
  const p = String(password || '');
  if (p.length < 8) return { valid: false, error: 'Password must be at least 8 characters long.' };
  if (!/[A-Z]/.test(p)) return { valid: false, error: 'Password must include at least one uppercase letter.' };
  if (!/[a-z]/.test(p)) return { valid: false, error: 'Password must include at least one lowercase letter.' };
  if (!/[0-9]/.test(p)) return { valid: false, error: 'Password must include at least one number.' };
  if (!/[^A-Za-z0-9]/.test(p)) return { valid: false, error: 'Password must include at least one special character (e.g. !@#$%).' };
  return { valid: true };
}

function generateOtpCode() {
  return String(crypto.randomInt(100000, 1000000));
}

function hashOtp(otp) {
  return crypto.createHash('sha256').update(String(otp)).digest('hex');
}

// RFC 6238 TOTP implementation (Base32 secret + 6-digit 30s code)
const BASE32_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function generateTotpSecret(length = 20) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += BASE32_CHARS[bytes[i] % 32];
  }
  return out;
}

function base32ToBuffer(base32) {
  const clean = String(base32 || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const ch of clean) {
    const val = BASE32_CHARS.indexOf(ch);
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

function computeTotpAt(secret, counter) {
  const key = base32ToBuffer(secret);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

function verifyTotp(secret, token) {
  const cleanToken = String(token || '').trim();
  if (!/^\d{6}$/.test(cleanToken)) return false;
  const step = Math.floor(Date.now() / 1000 / 30);
  for (let delta = -1; delta <= 1; delta++) {
    if (computeTotpAt(secret, step + delta) === cleanToken) return true;
  }
  return false;
}

function buildTotpUri(secret, accountName, issuer = 'AKS MiniMart Admin') {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&digits=6&period=30`;
}

module.exports = {
  normalizeEmail,
  isValidGmail,
  isValidEmail,
  validateStrongPassword,
  generateOtpCode,
  hashOtp,
  generateTotpSecret,
  verifyTotp,
  buildTotpUri,
};
