const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const { db } = require('../db/schema');
const { CUSTOMER_JWT_SECRET, authenticateCustomer } = require('../middleware/auth');
const { normalizeEmail, isValidGmail, validateStrongPassword, generateOtpCode, hashOtp } = require('../utils/security');
const { sendOtpEmail } = require('../services/mailer');

const router = express.Router();
const googleClient = process.env.GOOGLE_CLIENT_ID ? new OAuth2Client(process.env.GOOGLE_CLIENT_ID) : null;

function signCustomerToken(customer) {
  return jwt.sign(
    {
      id: customer.id,
      email: customer.email,
      normalized_email: customer.normalized_email,
      full_name: customer.full_name,
      mobile: customer.mobile || null,
      type: 'customer',
      tv: customer.token_version,
    },
    CUSTOMER_JWT_SECRET,
    { expiresIn: '7d', audience: 'aks-customer' }
  );
}

function sanitizeCustomer(c) {
  return {
    id: c.id,
    full_name: c.full_name,
    email: c.email,
    normalized_email: c.normalized_email,
    mobile: c.mobile,
    auth_providers: JSON.parse(c.auth_providers || '[]'),
    email_verified: Boolean(c.email_verified),
    created_at: c.created_at,
  };
}

function issueCustomerOtp({ purpose, email, payload = {}, ttlMinutes = 10 }) {
  const norm = normalizeEmail(email);
  const recent = db.prepare(`
    SELECT COUNT(*) as cnt FROM email_otps
    WHERE purpose = ? AND normalized_email = ? AND created_at >= datetime('now', '-15 minutes')
  `).get(purpose, norm).cnt;
  if (recent >= 4) {
    throw new Error('Too many OTP requests. Please wait 15 minutes before trying again.');
  }

  const otp = generateOtpCode();
  const otpHash = hashOtp(otp);
  db.prepare(`
    INSERT INTO email_otps (purpose, email, normalized_email, otp_hash, payload, expires_at)
    VALUES (?, ?, ?, ?, ?, datetime('now', '+' || ? || ' minutes'))
  `).run(purpose, email.trim(), norm, otpHash, JSON.stringify(payload), ttlMinutes);

  const otpToken = jwt.sign(
    { purpose, normalized_email: norm, otp_hash: otpHash, payload },
    CUSTOMER_JWT_SECRET,
    { expiresIn: `${ttlMinutes}m`, audience: 'aks-customer-otp' }
  );

  return { otp, otpToken };
}

function verifyCustomerOtp({ purpose, email, otp, otpToken = null }) {
  const norm = normalizeEmail(email);
  const record = db.prepare(`
    SELECT * FROM email_otps
    WHERE purpose = ? AND normalized_email = ? AND used_at IS NULL
    ORDER BY id DESC LIMIT 1
  `).get(purpose, norm);

  if (record) {
    const expired = db.prepare("SELECT datetime('now') > ? as is_exp").get(record.expires_at).is_exp;
    if (expired) return { ok: false, error: 'Verification code has expired. Please request a new OTP.' };
    if (record.attempts >= record.max_attempts) return { ok: false, error: 'Maximum verification attempts exceeded. Request a new OTP.' };

    db.prepare('UPDATE email_otps SET attempts = attempts + 1 WHERE id = ?').run(record.id);
    if (hashOtp(String(otp).trim()) !== record.otp_hash) {
      return { ok: false, error: `Invalid OTP. ${record.max_attempts - (record.attempts + 1)} attempt(s) left.` };
    }
    db.prepare("UPDATE email_otps SET used_at = datetime('now') WHERE id = ?").run(record.id);
    return { ok: true, record };
  }

  // Fallback to signed stateless otpToken (handles serverless cold-starts on Vercel)
  if (otpToken) {
    try {
      const decoded = jwt.verify(otpToken, CUSTOMER_JWT_SECRET, { audience: 'aks-customer-otp' });
      if (decoded.purpose !== purpose || decoded.normalized_email !== norm) {
        return { ok: false, error: 'Invalid verification session.' };
      }
      if (hashOtp(String(otp).trim()) !== decoded.otp_hash) {
        return { ok: false, error: 'Invalid OTP.' };
      }
      return { ok: true, record: { payload: JSON.stringify(decoded.payload || {}) } };
    } catch (_) {
      return { ok: false, error: 'Verification code expired or invalid. Please request a new OTP.' };
    }
  }

  return { ok: false, error: 'No active verification code found. Please request a new OTP.' };
}

function upsertGoogleCustomer(googleUser) {
  const norm = normalizeEmail(googleUser.email);
  let customer = db.prepare('SELECT * FROM customers WHERE google_sub = ? OR normalized_email = ?').get(googleUser.sub, norm);

  if (customer && customer.deleted_at) {
    db.prepare('DELETE FROM customers WHERE id = ?').run(customer.id);
    customer = null;
  }

  if (customer) {
    const providers = new Set(JSON.parse(customer.auth_providers || '[]'));
    providers.add('google');
    db.prepare(`
      UPDATE customers
      SET google_sub = COALESCE(google_sub, ?),
          auth_providers = ?,
          email_verified = 1,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(googleUser.sub, JSON.stringify([...providers]), customer.id);
    customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(customer.id);
  } else {
    const r = db.prepare(`
      INSERT INTO customers (full_name, email, normalized_email, google_sub, auth_providers, email_verified, accepted_terms_at)
      VALUES (?, ?, ?, ?, '["google"]', 1, CURRENT_TIMESTAMP)
    `).run(googleUser.name, googleUser.email.trim(), norm, googleUser.sub);
    customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(r.lastInsertRowid);

    db.prepare(`
      INSERT INTO customer_notifications (customer_id, title, message, type)
      VALUES (?, 'Welcome to AKS MiniMart!', 'Your Google account is connected. Enjoy fresh groceries delivered fast.', 'success')
    `).run(customer.id);
  }
  return customer;
}

function getGoogleRedirectUri(req) {
  if (process.env.GOOGLE_REDIRECT_URI) {
    return process.env.GOOGLE_REDIRECT_URI.trim();
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host') || '';
  if (process.env.VERCEL && host.endsWith('.vercel.app') && host !== 'aks-minimart.vercel.app') {
    return 'https://aks-minimart.vercel.app/api/customer/auth/google/callback';
  }
  return `${proto}://${host}/api/customer/auth/google/callback`;
}

// Official Google OAuth 2.0 Redirect Flow
router.get('/google/start', (req, res) => {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    return res.redirect('/account?auth_error=' + encodeURIComponent('Google OAuth is not configured yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Vercel Environment Variables.'));
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host') || '';
  const callerOrigin = `${proto}://${host}`;
  const redirectUri = getGoogleRedirectUri(req);

  const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, redirectUri);
  const authUrl = client.generateAuthUrl({
    access_type: 'online',
    scope: ['openid', 'email', 'profile'],
    prompt: 'select_account',
    state: Buffer.from(JSON.stringify({ origin: callerOrigin })).toString('base64url'),
  });
  res.redirect(authUrl);
});

router.get('/google/callback', async (req, res) => {
  const { code, error, state } = req.query;
  let returnBase = '';
  if (state) {
    try {
      const parsed = JSON.parse(Buffer.from(String(state), 'base64url').toString('utf8'));
      if (parsed && typeof parsed.origin === 'string' && /^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(parsed.origin)) {
        returnBase = parsed.origin;
      }
    } catch (_) {}
  }
  if (error || !code) {
    return res.redirect(`${returnBase}/account?auth_error=` + encodeURIComponent(error || 'Google sign-in was cancelled.'));
  }
  try {
    const redirectUri = getGoogleRedirectUri(req);

    const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, redirectUri);
    const { tokens } = await client.getToken(String(code));
    const ticket = await client.verifyIdToken({
      idToken: tokens.id_token,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    if (!payload || !payload.email_verified) {
      return res.redirect(`${returnBase}/account?auth_error=` + encodeURIComponent('Google email is not verified.'));
    }

    const customer = upsertGoogleCustomer({
      sub: payload.sub,
      email: payload.email,
      name: payload.name || payload.email.split('@')[0],
    });
    const token = signCustomerToken(customer);
    res.cookie('aks_customer_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 });
    res.redirect(`${returnBase}/account?google_token=` + encodeURIComponent(token));
  } catch (err) {
    res.redirect(`${returnBase}/account?auth_error=` + encodeURIComponent('Google login failed: ' + err.message));
  }
});

// Option 1: Continue with Google (ID Token / API)
router.post('/google', async (req, res) => {
  const { id_token, dev_google_profile } = req.body || {};
  let googleUser = null;

  try {
    if (id_token && googleClient) {
      const ticket = await googleClient.verifyIdToken({
        idToken: id_token,
        audience: process.env.GOOGLE_CLIENT_ID,
      });
      const payload = ticket.getPayload();
      if (!payload || !payload.email_verified) {
        return res.status(401).json({ error: 'Google account email is not verified.' });
      }
      googleUser = { sub: payload.sub, email: payload.email, name: payload.name || payload.email.split('@')[0] };
    } else if (process.env.NODE_ENV !== 'production' && !googleClient && dev_google_profile && dev_google_profile.email) {
      googleUser = {
        sub: dev_google_profile.sub || `dev-google-${normalizeEmail(dev_google_profile.email)}`,
        email: dev_google_profile.email,
        name: dev_google_profile.name || dev_google_profile.email.split('@')[0],
      };
    } else {
      return res.status(400).json({ error: 'Google OAuth requires GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET configured on the server.' });
    }

    const customer = upsertGoogleCustomer(googleUser);
    const token = signCustomerToken(customer);
    res.cookie('aks_customer_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 });
    res.json({ token, customer: sanitizeCustomer(customer) });
  } catch (err) {
    res.status(401).json({ error: 'Google authentication failed: ' + err.message });
  }
});

// Option 2: Customer Registration Step 1 (Request Email OTP)
router.post('/register/request-otp', async (req, res) => {
  const { full_name, email, password, confirm_password, mobile, accept_terms } = req.body || {};

  if (!full_name || String(full_name).trim().length < 2) {
    return res.status(400).json({ error: 'Full name is required.' });
  }
  if (!isValidGmail(email)) {
    return res.status(400).json({ error: 'Please enter a valid Gmail address (@gmail.com).' });
  }
  if (!mobile || !/^[0-9+\-\s]{8,15}$/.test(String(mobile).trim())) {
    return res.status(400).json({ error: 'Please enter a valid mobile number.' });
  }
  if (!accept_terms) {
    return res.status(400).json({ error: 'You must accept the Terms & Conditions and Privacy Policy.' });
  }
  if (password !== confirm_password) {
    return res.status(400).json({ error: 'Password and Confirm Password do not match.' });
  }
  const pwCheck = validateStrongPassword(password);
  if (!pwCheck.valid) {
    return res.status(400).json({ error: pwCheck.error });
  }

  const norm = normalizeEmail(email);
  const existing = db.prepare('SELECT * FROM customers WHERE normalized_email = ? AND deleted_at IS NULL').get(norm);
  const passwordHash = bcrypt.hashSync(String(password), 12);

  if (existing) {
    const providers = JSON.parse(existing.auth_providers || '[]');
    if (providers.includes('password') && existing.password_hash) {
      return res.status(409).json({
        error: 'An account with this Gmail address already exists. Please sign in or use Forgot Password.',
      });
    }

    // Existing Google-only account -> offer secure OTP account linking instead of duplicate account
    try {
      const { otp, otpToken } = issueCustomerOtp({
        purpose: 'customer_link_google',
        email: email.trim(),
        payload: { customer_id: existing.id, password_hash: passwordHash, mobile: String(mobile).trim() },
      });
      const mailRes = await sendOtpEmail({
        to: email.trim(),
        subject: 'AKS MiniMart – Link Password to Your Google Account',
        otp,
        purposeLabel: 'Linking Gmail & Password login to your existing Google account',
      });
      return res.json({
        ok: true,
        requires_account_link: true,
        purpose: 'customer_link_google',
        otp_token: otpToken,
        message: 'This Gmail is already registered via Continue with Google. Enter the OTP to link password login to your existing profile.',
        ...(mailRes.dev_otp ? { dev_otp: mailRes.dev_otp } : {}),
        ...(mailRes.preview_url ? { preview_url: mailRes.preview_url } : {}),
      });
    } catch (err) {
      return res.status(429).json({ error: err.message });
    }
  }

  // New customer registration (account NOT created until OTP is verified)
  try {
    const { otp, otpToken } = issueCustomerOtp({
      purpose: 'customer_register',
      email: email.trim(),
      payload: {
        full_name: String(full_name).trim(),
        email: email.trim(),
        mobile: String(mobile).trim(),
        password_hash: passwordHash,
      },
    });
    const mailRes = await sendOtpEmail({
      to: email.trim(),
      subject: 'AKS MiniMart – Verify Your Gmail Address',
      otp,
      purposeLabel: 'Customer Account Registration',
    });
    res.json({
      ok: true,
      purpose: 'customer_register',
      otp_token: otpToken,
      message: mailRes.delivered === 'smtp' ? 'A 6-digit verification OTP has been sent to your Gmail address.' : 'Verification OTP generated.',
      ...(mailRes.dev_otp ? { dev_otp: mailRes.dev_otp } : {}),
      ...(mailRes.preview_url ? { preview_url: mailRes.preview_url } : {}),
    });
  } catch (err) {
    res.status(429).json({ error: err.message });
  }
});

// Option 2: Customer Registration Step 2 (Verify OTP & Activate Account)
router.post('/register/verify-otp', (req, res) => {
  const { email, otp, otp_token, purpose = 'customer_register' } = req.body || {};
  if (!isValidGmail(email) || !otp) {
    return res.status(400).json({ error: 'Gmail address and OTP are required.' });
  }
  if (!['customer_register', 'customer_link_google'].includes(purpose)) {
    return res.status(400).json({ error: 'Invalid verification purpose.' });
  }

  const check = verifyCustomerOtp({ purpose, email, otp, otpToken: otp_token });
  if (!check.ok) {
    return res.status(400).json({ error: check.error });
  }

  const payload = JSON.parse(check.record.payload || '{}');
  const norm = normalizeEmail(email);

  if (purpose === 'customer_link_google') {
    const existing = db.prepare('SELECT * FROM customers WHERE id = ?').get(payload.customer_id);
    if (!existing) return res.status(404).json({ error: 'Customer account not found.' });
    const providers = new Set(JSON.parse(existing.auth_providers || '[]'));
    providers.add('password');
    db.prepare(`
      UPDATE customers
      SET password_hash = ?, mobile = COALESCE(mobile, ?), auth_providers = ?, email_verified = 1, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(payload.password_hash, payload.mobile, JSON.stringify([...providers]), existing.id);

    const updated = db.prepare('SELECT * FROM customers WHERE id = ?').get(existing.id);
    const token = signCustomerToken(updated);
    res.cookie('aks_customer_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 });
    return res.json({ token, customer: sanitizeCustomer(updated), linked: true });
  }

  // Keep duplicate detection, legacy-row cleanup, account creation and welcome notification
  // in one SQLite transaction. Concurrent OTP submissions can otherwise pass the
  // pre-check together and leak a UNIQUE constraint error as HTTP 500.
  let customer;
  try {
    const created = db.transaction(() => {
      const dup = db.prepare('SELECT id FROM customers WHERE normalized_email = ? AND deleted_at IS NULL').get(norm);
      if (dup) return { duplicate: true };

      db.prepare('DELETE FROM customers WHERE normalized_email = ? AND deleted_at IS NOT NULL').run(norm);
      const r = db.prepare(`
        INSERT INTO customers (full_name, email, normalized_email, mobile, password_hash, auth_providers, email_verified, accepted_terms_at)
        VALUES (?, ?, ?, ?, ?, '["password"]', 1, CURRENT_TIMESTAMP)
      `).run(payload.full_name, payload.email, norm, payload.mobile, payload.password_hash);

      const newCustomer = db.prepare('SELECT * FROM customers WHERE id = ?').get(r.lastInsertRowid);
      db.prepare(`
        INSERT INTO customer_notifications (customer_id, title, message, type)
        VALUES (?, 'Welcome to AKS MiniMart!', 'Your Gmail is verified. Use code FRESH50 for ₹50 off orders above ₹499.', 'success')
      `).run(newCustomer.id);
      return { duplicate: false, customer: newCustomer };
    })();

    if (created.duplicate) {
      return res.status(409).json({ error: 'Account already exists for this Gmail address.' });
    }
    customer = created.customer;
  } catch (err) {
    if (String(err && err.message).includes('UNIQUE constraint failed: customers.normalized_email')) {
      return res.status(409).json({ error: 'Account already exists for this Gmail address.' });
    }
    console.error('[Customer Auth] Registration failed:', err);
    return res.status(500).json({ error: 'Could not complete registration. Please try again.' });
  }

  const token = signCustomerToken(customer);
  res.cookie('aks_customer_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 });
  res.status(201).json({ token, customer: sanitizeCustomer(customer) });
});

// Option 2: Login with Gmail & Password
router.post('/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: 'Gmail address and password are required.' });
  }

  const norm = normalizeEmail(email);
  const customer = db.prepare('SELECT * FROM customers WHERE normalized_email = ? AND deleted_at IS NULL').get(norm);
  if (!customer || !customer.is_active) {
    return res.status(401).json({ error: 'Invalid Gmail address or password.' });
  }
  if (!customer.password_hash) {
    return res.status(400).json({
      error: 'This account uses Google Sign-In. Click "Continue with Google" or use Forgot Password to set a password.',
    });
  }

  const valid = bcrypt.compareSync(String(password), customer.password_hash);
  if (!valid) {
    return res.status(401).json({ error: 'Invalid Gmail address or password.' });
  }

  const token = signCustomerToken(customer);
  res.cookie('aks_customer_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 });
  res.json({ token, customer: sanitizeCustomer(customer) });
});

// Forgot Password: Request OTP
router.post('/forgot-password', async (req, res) => {
  const { email } = req.body || {};
  if (!isValidGmail(email)) {
    return res.status(400).json({ error: 'Please enter a valid Gmail address.' });
  }
  const norm = normalizeEmail(email);
  const customer = db.prepare('SELECT * FROM customers WHERE normalized_email = ? AND deleted_at IS NULL AND is_active = 1').get(norm);
  if (!customer) {
    return res.json({ ok: true, message: 'If an account exists for that Gmail, a reset OTP has been sent.' });
  }

  try {
    const { otp, otpToken } = issueCustomerOtp({ purpose: 'customer_reset_password', email: customer.email });
    const mailRes = await sendOtpEmail({
      to: customer.email,
      subject: 'AKS MiniMart – Password Reset Code',
      otp,
      purposeLabel: 'Customer Password Reset',
    });
    res.json({
      ok: true,
      otp_token: otpToken,
      message: 'If an account exists for that Gmail, a reset OTP has been sent.',
      ...(mailRes.dev_otp ? { dev_otp: mailRes.dev_otp } : {}),
      ...(mailRes.preview_url ? { preview_url: mailRes.preview_url } : {}),
    });
  } catch (err) {
    res.status(429).json({ error: err.message });
  }
});

// Forgot Password: Verify OTP & Reset Password (invalidates old sessions!)
router.post('/reset-password', (req, res) => {
  const { email, otp, otp_token, new_password, confirm_password } = req.body || {};
  if (new_password !== confirm_password) {
    return res.status(400).json({ error: 'Passwords do not match.' });
  }
  const pwCheck = validateStrongPassword(new_password);
  if (!pwCheck.valid) {
    return res.status(400).json({ error: pwCheck.error });
  }

  const norm = normalizeEmail(email);
  const customer = db.prepare('SELECT * FROM customers WHERE normalized_email = ? AND deleted_at IS NULL').get(norm);
  if (!customer) {
    return res.status(400).json({ error: 'Invalid reset request.' });
  }

  const check = verifyCustomerOtp({ purpose: 'customer_reset_password', email: customer.email, otp, otpToken: otp_token });
  if (!check.ok) {
    return res.status(400).json({ error: check.error });
  }

  const hash = bcrypt.hashSync(String(new_password), 12);
  const providers = new Set(JSON.parse(customer.auth_providers || '[]'));
  providers.add('password');

  db.prepare(`
    UPDATE customers
    SET password_hash = ?, auth_providers = ?, token_version = token_version + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(hash, JSON.stringify([...providers]), customer.id);

  res.json({ ok: true, message: 'Password updated successfully. All previous sessions have been logged out.' });
});

router.post('/logout', (req, res) => {
  res.clearCookie('aks_customer_token');
  res.json({ ok: true });
});

router.get('/me', authenticateCustomer, (req, res) => {
  res.json({ customer: sanitizeCustomer(req.customer) });
});

module.exports = router;
