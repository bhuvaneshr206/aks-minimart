const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { db } = require('../db/schema');
const { ADMIN_JWT_SECRET, authenticateAdmin, logAudit } = require('../middleware/auth');
const {
  normalizeEmail,
  isValidGmail,
  isValidEmail,
  validateStrongPassword,
  generateOtpCode,
  hashOtp,
  generateTotpSecret,
  verifyTotp,
  buildTotpUri,
} = require('../utils/security');
const { sendOtpEmail, isEmailConfigured } = require('../services/mailer');

const router = express.Router();

function hasSuperAdmin() {
  return db.prepare("SELECT COUNT(*) as cnt FROM admin_users WHERE role = 'super_admin' AND is_active = 1").get().cnt > 0;
}

function issueOtp({ purpose, email, payload = {}, ttlMinutes = 10 }) {
  const norm = normalizeEmail(email);
  // Check resend rate limit (max 4 in last 15 minutes)
  const recent = db.prepare(`
    SELECT COUNT(*) as cnt FROM email_otps
    WHERE purpose = ? AND normalized_email = ? AND created_at >= datetime('now', '-15 minutes')
  `).get(purpose, norm).cnt;
  if (recent >= 4) {
    throw new Error('Too many OTP requests. Please wait 15 minutes before requesting another code.');
  }

  const otp = generateOtpCode();
  const otpHash = hashOtp(otp);
  db.prepare(`
    INSERT INTO email_otps (purpose, email, normalized_email, otp_hash, payload, expires_at)
    VALUES (?, ?, ?, ?, ?, datetime('now', '+' || ? || ' minutes'))
  `).run(purpose, email.trim(), norm, otpHash, JSON.stringify(payload), ttlMinutes);

  return otp;
}

function verifyOtpRecord({ purpose, email, otp }) {
  const norm = normalizeEmail(email);
  const record = db.prepare(`
    SELECT * FROM email_otps
    WHERE purpose = ? AND normalized_email = ? AND used_at IS NULL
    ORDER BY id DESC LIMIT 1
  `).get(purpose, norm);

  if (!record) {
    return { ok: false, error: 'No active verification code found. Please request a new OTP.' };
  }
  const expired = db.prepare("SELECT datetime('now') > ? as is_exp").get(record.expires_at).is_exp;
  if (expired) {
    return { ok: false, error: 'Verification code has expired. Please request a new OTP.' };
  }
  if (record.attempts >= record.max_attempts) {
    return { ok: false, error: 'Maximum verification attempts exceeded. Please request a new OTP.' };
  }

  db.prepare('UPDATE email_otps SET attempts = attempts + 1 WHERE id = ?').run(record.id);

  if (hashOtp(String(otp).trim()) !== record.otp_hash) {
    const remaining = record.max_attempts - (record.attempts + 1);
    return { ok: false, error: `Invalid verification code. ${remaining} attempt(s) remaining.` };
  }

  db.prepare("UPDATE email_otps SET used_at = datetime('now') WHERE id = ?").run(record.id);
  return { ok: true, record };
}

function signAdminToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username, role: user.role, type: 'admin', tv: user.token_version },
    ADMIN_JWT_SECRET,
    { expiresIn: '12h', audience: 'aks-admin' }
  );
}

const loginAttempts = new Map();

function isProdEnv() {
  return Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');
}

// Public setup status (never exposes secrets)
router.get('/setup-status', (req, res) => {
  const needsSetup = !hasSuperAdmin();
  const hasSecretGate = Boolean(process.env.ADMIN_SETUP_SECRET && process.env.OWNER_ADMIN_EMAIL);
  const setupLocked = needsSetup && isProdEnv() && !hasSecretGate;

  res.json({
    needs_setup: needsSetup,
    setup_locked: setupLocked,
    requires_setup_secret: needsSetup && (isProdEnv() || Boolean(process.env.ADMIN_SETUP_SECRET)),
    google_client_id: process.env.GOOGLE_CLIENT_ID || null,
    email_delivery_configured: isEmailConfigured(),
  });
});

// 1. Initial Super Admin Setup: Request Email OTP (Locked in production unless OWNER_ADMIN_EMAIL + ADMIN_SETUP_SECRET match)
router.post('/setup/request-otp', async (req, res) => {
  if (hasSuperAdmin()) {
    return res.status(403).json({ error: 'Super Admin account already exists. Public setup is permanently disabled.' });
  }
  const { email, setup_secret } = req.body || {};

  if (isProdEnv() && (!process.env.ADMIN_SETUP_SECRET || !process.env.OWNER_ADMIN_EMAIL)) {
    return res.status(403).json({
      error: 'Public Super Admin registration is disabled. Set ADMIN_USERNAME and ADMIN_PASSWORD in Vercel Environment Variables.',
    });
  }

  if (process.env.ADMIN_SETUP_SECRET && setup_secret !== process.env.ADMIN_SETUP_SECRET) {
    return res.status(403).json({ error: 'Invalid Admin Setup Secret.' });
  }

  if (process.env.OWNER_ADMIN_EMAIL && normalizeEmail(email) !== normalizeEmail(process.env.OWNER_ADMIN_EMAIL)) {
    return res.status(403).json({ error: 'Only the configured OWNER_ADMIN_EMAIL can initialize Super Admin.' });
  }

  if (!isValidGmail(email)) {
    return res.status(400).json({ error: 'Please enter a valid official AKS MiniMart Gmail address (@gmail.com).' });
  }

  try {
    const otp = issueOtp({ purpose: 'superadmin_setup', email });
    const mailRes = await sendOtpEmail({
      to: email.trim(),
      subject: 'AKS MiniMart – Verify Super Admin Business Email',
      otp,
      purposeLabel: 'Initial Super Admin Account Setup',
    });
    res.json({
      ok: true,
      message: mailRes.delivered === 'smtp' ? 'Verification OTP sent to your Gmail address.' : 'Verification OTP generated.',
      ...(!isProdEnv() && mailRes.dev_otp ? { dev_otp: mailRes.dev_otp } : {}),
      ...(!isProdEnv() && mailRes.preview_url ? { preview_url: mailRes.preview_url } : {}),
    });
  } catch (err) {
    res.status(429).json({ error: err.message });
  }
});

// 2. Initial Super Admin Setup: Verify OTP & Create Super Admin
router.post('/setup/complete', (req, res) => {
  if (hasSuperAdmin()) {
    return res.status(403).json({ error: 'Super Admin account already exists. Public setup is permanently disabled.' });
  }
  const { email, otp, setup_secret, full_name, username, password, two_factor_method = 'totp' } = req.body || {};

  if (isProdEnv() && (!process.env.ADMIN_SETUP_SECRET || !process.env.OWNER_ADMIN_EMAIL)) {
    return res.status(403).json({ error: 'Public Super Admin registration is disabled in production.' });
  }
  if (process.env.ADMIN_SETUP_SECRET && setup_secret !== process.env.ADMIN_SETUP_SECRET) {
    return res.status(403).json({ error: 'Invalid Admin Setup Secret.' });
  }
  if (process.env.OWNER_ADMIN_EMAIL && normalizeEmail(email) !== normalizeEmail(process.env.OWNER_ADMIN_EMAIL)) {
    return res.status(403).json({ error: 'Unauthorized email for Super Admin setup.' });
  }

  if (!isValidGmail(email)) {
    return res.status(400).json({ error: 'Valid Gmail address is required.' });
  }
  if (!full_name || String(full_name).trim().length < 2) {
    return res.status(400).json({ error: 'Full name is required.' });
  }
  if (!username || !/^[a-zA-Z0-9_.-]{4,32}$/.test(String(username).trim())) {
    return res.status(400).json({ error: 'Username must be 4–32 characters (letters, numbers, _, ., -).' });
  }

  const pwCheck = validateStrongPassword(password);
  if (!pwCheck.valid) {
    return res.status(400).json({ error: pwCheck.error });
  }

  const otpCheck = verifyOtpRecord({ purpose: 'superadmin_setup', email, otp });
  if (!otpCheck.ok) {
    return res.status(400).json({ error: otpCheck.error });
  }

  const normEmail = normalizeEmail(email);
  const hash = bcrypt.hashSync(String(password), 12);
  const totpSecret = generateTotpSecret();
  const method = two_factor_method === 'email_otp' ? 'email_otp' : 'totp';

  try {
    const r = db.prepare(`
      INSERT INTO admin_users (
        username, email, email_verified, password_hash, full_name, role, permissions,
        two_factor_enabled, two_factor_method, two_factor_secret, token_version
      ) VALUES (?, ?, 1, ?, ?, 'super_admin', '["all"]', 1, ?, ?, 1)
    `).run(String(username).trim(), normEmail, hash, String(full_name).trim(), method, totpSecret);

    const user = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(r.lastInsertRowid);
    const token = signAdminToken(user);
    res.cookie('aks_admin_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 12 * 60 * 60 * 1000 });

    logAudit(user, 'initial_superadmin_setup', 'admin_user', user.id, null, { username: user.username, email: normEmail, two_factor_method: method }, req);

    res.status(201).json({
      token,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        full_name: user.full_name,
        role: user.role,
        two_factor_enabled: true,
        two_factor_method: method,
        permissions: ['all'],
      },
      totp_setup: method === 'totp' ? { secret: totpSecret, otpauth_uri: buildTotpUri(totpSecret, user.username) } : null,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 3. Admin Login (Step 1: Username + Password with brute-force lockout)
router.post('/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required.' });
  }

  const identifier = String(username).trim();
  const attemptKey = `${req.ip}:${identifier.toLowerCase()}`;
  const rec = loginAttempts.get(attemptKey);
  if (rec && rec.lockedUntil > Date.now()) {
    const mins = Math.ceil((rec.lockedUntil - Date.now()) / 60000);
    return res.status(429).json({ error: `Too many failed login attempts. Try again in ${mins} minute(s).` });
  }

  const user = db.prepare('SELECT * FROM admin_users WHERE username = ?').get(identifier);
  if (!user || !user.is_active || !bcrypt.compareSync(String(password), user.password_hash)) {
    const count = (rec ? rec.count : 0) + 1;
    loginAttempts.set(attemptKey, {
      count,
      lockedUntil: count >= 5 ? Date.now() + 15 * 60 * 1000 : 0,
    });
    return res.status(401).json({ error: 'Invalid admin username or password.' });
  }

  loginAttempts.delete(attemptKey);

  // If 2FA is enabled, issue a short-lived 2FA challenge instead of full session token
  if (user.two_factor_enabled) {
    const challengeToken = jwt.sign(
      { id: user.id, method: user.two_factor_method || 'email_otp', type: 'admin_2fa_challenge' },
      ADMIN_JWT_SECRET,
      { expiresIn: '10m', audience: 'aks-admin-2fa' }
    );

    let devOtp;
    if ((user.two_factor_method || 'email_otp') === 'email_otp' && user.email) {
      const otp = issueOtp({ purpose: 'admin_2fa', email: user.email });
      const mailRes = await sendOtpEmail({
        to: user.email,
        subject: 'AKS MiniMart Admin – 2FA Verification Code',
        otp,
        purposeLabel: 'Admin Dashboard Sign-In (2FA)',
      });
      devOtp = mailRes.dev_otp;
    }

    return res.json({
      requires_2fa: true,
      method: user.two_factor_method || 'email_otp',
      challenge_token: challengeToken,
      ...(!isProdEnv() && devOtp ? { dev_otp: devOtp } : {}),
    });
  }

  const token = signAdminToken(user);
  res.cookie('aks_admin_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 12 * 60 * 60 * 1000 });
  logAudit(user, 'admin_login', 'admin_user', user.id, null, { username: user.username, role: user.role }, req);

  res.json({
    token,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      full_name: user.full_name,
      role: user.role,
      two_factor_enabled: Boolean(user.two_factor_enabled),
      two_factor_method: user.two_factor_method,
      permissions: JSON.parse(user.permissions || '[]'),
    },
  });
});

// 4. Admin Login (Step 2: Verify 2FA Code)
router.post('/login/verify-2fa', (req, res) => {
  const { challenge_token, code } = req.body || {};
  if (!challenge_token || !code) {
    return res.status(400).json({ error: 'Verification code is required.' });
  }

  try {
    const decoded = jwt.verify(challenge_token, ADMIN_JWT_SECRET, { audience: 'aks-admin-2fa' });
    const user = db.prepare('SELECT * FROM admin_users WHERE id = ? AND is_active = 1').get(decoded.id);
    if (!user) return res.status(401).json({ error: 'Admin account not found.' });

    if (decoded.method === 'totp') {
      if (!verifyTotp(user.two_factor_secret, code)) {
        return res.status(400).json({ error: 'Invalid authenticator 2FA code.' });
      }
    } else {
      const check = verifyOtpRecord({ purpose: 'admin_2fa', email: user.email, otp: code });
      if (!check.ok) {
        return res.status(400).json({ error: check.error });
      }
    }

    const token = signAdminToken(user);
    res.cookie('aks_admin_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 12 * 60 * 60 * 1000 });
    logAudit(user, 'admin_login_2fa', 'admin_user', user.id, null, { method: decoded.method }, req);

    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        full_name: user.full_name,
        role: user.role,
        two_factor_enabled: true,
        two_factor_method: user.two_factor_method,
        permissions: JSON.parse(user.permissions || '[]'),
      },
    });
  } catch (_) {
    return res.status(401).json({ error: '2FA challenge expired. Please sign in again.' });
  }
});

// 5. Admin Password Recovery via Verified Business Email
router.post('/admin/forgot-password', async (req, res) => {
  if (isProdEnv() && !isEmailConfigured()) {
    return res.status(503).json({
      error: 'Admin password recovery via email is disabled because email delivery (RESEND_API_KEY or SMTP) is not configured. Update ADMIN_PASSWORD in Vercel Environment Variables.',
    });
  }
  const { email } = req.body || {};
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  const norm = normalizeEmail(email);
  const user = db.prepare('SELECT * FROM admin_users WHERE email = ? AND email_verified = 1 AND is_active = 1').get(norm);
  if (!user) {
    // Do not leak whether email exists
    return res.json({ ok: true, message: 'If a verified admin account matches that email, a recovery OTP has been sent.' });
  }

  try {
    const otp = issueOtp({ purpose: 'admin_recovery', email: user.email });
    const mailRes = await sendOtpEmail({
      to: user.email,
      subject: 'AKS MiniMart Admin – Password Recovery Code',
      otp,
      purposeLabel: 'Admin Password Recovery',
    });
    res.json({
      ok: true,
      message: 'If a verified admin account matches that email, a recovery OTP has been sent.',
      ...(!isProdEnv() && mailRes.dev_otp ? { dev_otp: mailRes.dev_otp } : {}),
    });
  } catch (err) {
    res.status(429).json({ error: err.message });
  }
});

router.post('/admin/reset-password', (req, res) => {
  const { email, otp, new_password } = req.body || {};
  const pwCheck = validateStrongPassword(new_password);
  if (!pwCheck.valid) return res.status(400).json({ error: pwCheck.error });

  const norm = normalizeEmail(email);
  const user = db.prepare('SELECT * FROM admin_users WHERE email = ? AND email_verified = 1 AND is_active = 1').get(norm);
  if (!user) return res.status(400).json({ error: 'Invalid recovery request.' });

  const check = verifyOtpRecord({ purpose: 'admin_recovery', email: user.email, otp });
  if (!check.ok) return res.status(400).json({ error: check.error });

  const hash = bcrypt.hashSync(String(new_password), 12);
  db.prepare('UPDATE admin_users SET password_hash = ?, token_version = token_version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(hash, user.id);

  logAudit(user, 'admin_password_reset', 'admin_user', user.id, null, { email: norm }, req);
  res.json({ ok: true, message: 'Admin password reset successfully. All previous sessions have been invalidated.' });
});

router.post('/logout', (req, res) => {
  res.clearCookie('aks_admin_token');
  res.json({ ok: true });
});

router.get('/me', authenticateAdmin, (req, res) => {
  res.json({
    user: {
      id: req.admin.id,
      username: req.admin.username,
      email: req.admin.email,
      full_name: req.admin.full_name,
      role: req.admin.role,
      two_factor_enabled: Boolean(req.admin.two_factor_enabled),
      two_factor_method: req.admin.two_factor_method,
      permissions: JSON.parse(req.admin.permissions || '[]'),
    },
  });
});

// 6. Super Admin Staff & Role Management
router.get('/admin/users', authenticateAdmin, (req, res) => {
  if (req.admin.role !== 'super_admin') {
    return res.status(403).json({ error: 'Only Super Admin can manage staff accounts.' });
  }
  const users = db.prepare(`
    SELECT id, username, email, email_verified, full_name, role, permissions, two_factor_enabled, two_factor_method, is_active, created_at
    FROM admin_users
    ORDER BY id ASC
  `).all();
  res.json({ users: users.map((u) => ({ ...u, permissions: JSON.parse(u.permissions || '[]') })) });
});

router.post('/admin/users', authenticateAdmin, (req, res) => {
  if (req.admin.role !== 'super_admin') {
    return res.status(403).json({ error: 'Only Super Admin can create staff accounts.' });
  }
  const { username, email, full_name, password, role, permissions = [], enable_2fa = false, two_factor_method = 'email_otp' } = req.body || {};

  if (!username || !/^[a-zA-Z0-9_.-]{4,32}$/.test(String(username).trim())) {
    return res.status(400).json({ error: 'Username must be 4–32 characters.' });
  }
  if (!['inventory_manager', 'store_manager', 'delivery_staff', 'staff'].includes(role)) {
    return res.status(400).json({ error: 'Invalid staff role. Allowed: inventory_manager, store_manager, delivery_staff, staff.' });
  }
  const pwCheck = validateStrongPassword(password);
  if (!pwCheck.valid) return res.status(400).json({ error: pwCheck.error });

  const normEmail = email ? normalizeEmail(email) : null;
  const hash = bcrypt.hashSync(String(password), 12);
  const secret = generateTotpSecret();

  try {
    const r = db.prepare(`
      INSERT INTO admin_users (username, email, email_verified, password_hash, full_name, role, permissions, two_factor_enabled, two_factor_method, two_factor_secret)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(username).trim(),
      normEmail,
      normEmail ? 1 : 0,
      hash,
      String(full_name || username).trim(),
      role,
      JSON.stringify(Array.isArray(permissions) ? permissions : []),
      enable_2fa ? 1 : 0,
      two_factor_method,
      secret
    );
    logAudit(req.admin, 'create_staff_user', 'admin_user', r.lastInsertRowid, null, { username, role, permissions }, req);
    res.status(201).json({ id: r.lastInsertRowid });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/admin/users/:id', authenticateAdmin, (req, res) => {
  if (req.admin.role !== 'super_admin') {
    return res.status(403).json({ error: 'Only Super Admin can update staff accounts.' });
  }
  const target = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Staff user not found.' });

  const { role, permissions, is_active, two_factor_enabled } = req.body || {};
  db.prepare(`
    UPDATE admin_users
    SET role = COALESCE(?, role),
        permissions = COALESCE(?, permissions),
        is_active = COALESCE(?, is_active),
        two_factor_enabled = COALESCE(?, two_factor_enabled),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    role && ['inventory_manager', 'store_manager', 'delivery_staff', 'staff', 'super_admin'].includes(role) ? role : null,
    Array.isArray(permissions) ? JSON.stringify(permissions) : null,
    is_active !== undefined ? (is_active ? 1 : 0) : null,
    two_factor_enabled !== undefined ? (two_factor_enabled ? 1 : 0) : null,
    target.id
  );
  logAudit(req.admin, 'update_staff_user', 'admin_user', target.id, { role: target.role, is_active: target.is_active }, req.body, req);
  res.json({ ok: true });
});

router.delete('/admin/users/:id', authenticateAdmin, (req, res) => {
  if (req.admin.role !== 'super_admin') {
    return res.status(403).json({ error: 'Only Super Admin can remove admin or staff accounts.' });
  }
  const target = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Admin user not found.' });
  if (target.id === req.admin.id) {
    return res.status(400).json({ error: 'You cannot remove your own currently signed-in account.' });
  }
  if (target.role === 'super_admin') {
    const remaining = db.prepare("SELECT COUNT(*) as cnt FROM admin_users WHERE role = 'super_admin' AND is_active = 1 AND id != ?").get(target.id);
    if (!remaining || remaining.cnt < 1) {
      return res.status(400).json({ error: 'Cannot remove the last active Super Admin.' });
    }
  }
  db.prepare('DELETE FROM admin_users WHERE id = ?').run(target.id);
  logAudit(req.admin, 'delete_staff_user', 'admin_user', target.id, { username: target.username, role: target.role }, null, req);
  res.json({ ok: true });
});

module.exports = router;
