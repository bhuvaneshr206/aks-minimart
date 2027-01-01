const assert = require('assert');

const BASE = 'http://localhost:3000';

async function req(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function runAuthTests() {
  console.log('Running AKS MiniMart Auth & Security Acceptance Tests...\n');

  // 1. Fresh install Super Admin setup
  const st1 = await req('/api/auth/setup-status');
  assert.strictEqual(st1.status, 200);
  assert.strictEqual(st1.data.needs_setup, true, 'Fresh DB must require initial Super Admin setup');

  const ownerEmail = 'aksminimart.admin@gmail.com';
  const otpReq = await req('/api/auth/setup/request-otp', {
    method: 'POST',
    body: JSON.stringify({ email: ownerEmail }),
  });
  assert.strictEqual(otpReq.status, 200);
  assert.ok(otpReq.data.dev_otp);

  const setupDone = await req('/api/auth/setup/complete', {
    method: 'POST',
    body: JSON.stringify({
      email: ownerEmail,
      otp: otpReq.data.dev_otp,
      full_name: 'Arun Kumar',
      username: 'aks_superadmin',
      password: 'AksM!n1Mart#2027_Strong',
      two_factor_method: 'email_otp',
    }),
  });
  assert.strictEqual(setupDone.status, 201);
  assert.ok(setupDone.data.token);
  const firstAdminToken = setupDone.data.token;
  console.log('✓ 1. Initial Super Admin setup with Email OTP & 2FA passed');

  // 2. Public Super Admin registration permanently disabled after first setup
  const st2 = await req('/api/auth/setup-status');
  assert.strictEqual(st2.data.needs_setup, false);
  const blockedSetup = await req('/api/auth/setup/request-otp', {
    method: 'POST',
    body: JSON.stringify({ email: 'attacker@gmail.com' }),
  });
  assert.strictEqual(blockedSetup.status, 403);
  console.log('✓ 2. Public Super Admin setup permanently disabled after creation (403)');

  // 3. Admin Login with 2FA
  const login1 = await req('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'aks_superadmin', password: 'AksM!n1Mart#2027_Strong' }),
  });
  assert.strictEqual(login1.status, 200);
  assert.strictEqual(login1.data.requires_2fa, true);
  assert.ok(login1.data.dev_otp);

  const login2 = await req('/api/auth/login/verify-2fa', {
    method: 'POST',
    body: JSON.stringify({ challenge_token: login1.data.challenge_token, code: login1.data.dev_otp }),
  });
  assert.strictEqual(login2.status, 200);
  assert.ok(login2.data.token);
  console.log('✓ 3. Admin 2FA login flow passed');

  // 4. Admin Password Recovery invalidates old sessions
  const recOtp = await req('/api/auth/admin/forgot-password', {
    method: 'POST',
    body: JSON.stringify({ email: ownerEmail }),
  });
  assert.strictEqual(recOtp.status, 200);
  const recReset = await req('/api/auth/admin/reset-password', {
    method: 'POST',
    body: JSON.stringify({
      email: ownerEmail,
      otp: recOtp.data.dev_otp,
      new_password: 'NewAks#2027_AdminPw!',
    }),
  });
  assert.strictEqual(recReset.status, 200);

  const oldTokenCheck = await req('/api/auth/me', {
    headers: { Authorization: `Bearer ${firstAdminToken}` },
  });
  assert.strictEqual(oldTokenCheck.status, 401, 'Old admin session must be invalidated after password reset');
  console.log('✓ 4. Admin password recovery & old session invalidation passed');

  // 5. Re-login with new admin password & create Staff account
  const newLogin1 = await req('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'aks_superadmin', password: 'NewAks#2027_AdminPw!' }),
  });
  const newLogin2 = await req('/api/auth/login/verify-2fa', {
    method: 'POST',
    body: JSON.stringify({ challenge_token: newLogin1.data.challenge_token, code: newLogin1.data.dev_otp }),
  });
  const superToken = newLogin2.data.token;

  const staffCreate = await req('/api/auth/admin/users', {
    method: 'POST',
    headers: { Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({
      full_name: 'Priya Inventory',
      username: 'priya_inv',
      email: 'priya.inv@gmail.com',
      password: 'InvMgr#2027_Strong!',
      role: 'inventory_manager',
    }),
  });
  assert.strictEqual(staffCreate.status, 201);
  console.log('✓ 5. Super Admin staff creation passed');

  // 6. Customer Registration: Weak password rejected, OTP required, Normalized Gmail duplicate blocked
  const weakPw = await req('/api/customer/auth/register/request-otp', {
    method: 'POST',
    body: JSON.stringify({
      full_name: 'Rahul K',
      email: 'rahul.k.test@gmail.com',
      mobile: '9840012345',
      password: 'weak',
      confirm_password: 'weak',
      accept_terms: true,
    }),
  });
  assert.strictEqual(weakPw.status, 400);

  const custOtp = await req('/api/customer/auth/register/request-otp', {
    method: 'POST',
    body: JSON.stringify({
      full_name: 'Rahul K',
      email: 'rahul.k.test@gmail.com',
      mobile: '9840012345',
      password: 'Rahul#2027_Strong!',
      confirm_password: 'Rahul#2027_Strong!',
      accept_terms: true,
    }),
  });
  assert.strictEqual(custOtp.status, 200);
  assert.ok(custOtp.data.dev_otp);

  const custVerify = await req('/api/customer/auth/register/verify-otp', {
    method: 'POST',
    body: JSON.stringify({ email: 'rahul.k.test@gmail.com', otp: custOtp.data.dev_otp }),
  });
  assert.strictEqual(custVerify.status, 201);
  const custToken = custVerify.data.token;
  const custId = custVerify.data.customer.id;

  // Duplicate normalized Gmail (dots/plus stripped)
  const dupNorm = await req('/api/customer/auth/register/request-otp', {
    method: 'POST',
    body: JSON.stringify({
      full_name: 'Rahul Dup',
      email: 'rahulktest+spam@gmail.com',
      mobile: '9840012345',
      password: 'Rahul#2027_Strong!',
      confirm_password: 'Rahul#2027_Strong!',
      accept_terms: true,
    }),
  });
  assert.strictEqual(dupNorm.status, 409, 'Normalized Gmail duplicate must be rejected');
  console.log('✓ 6. Customer registration, OTP verification & normalized Gmail duplicate protection passed');

  // 7. Strict Admin vs Customer Separation
  const custHitsAdmin = await req('/api/admin/products', {
    headers: { Authorization: `Bearer ${custToken}` },
  });
  assert.ok([401, 403].includes(custHitsAdmin.status), 'Customer token must NEVER access admin endpoints');

  const custHitsStaff = await req('/api/auth/admin/users', {
    headers: { Authorization: `Bearer ${custToken}` },
  });
  assert.ok([401, 403].includes(custHitsStaff.status), 'Customer token must NEVER access staff management');
  console.log('✓ 7. Strict Admin vs Customer security separation passed');

  // 8. Google OAuth Login & Account Linking (Same Customer Profile)
  const gEmail = 'google.user.test@gmail.com';
  const gLogin = await req('/api/customer/auth/google', {
    method: 'POST',
    body: JSON.stringify({ dev_google_profile: { email: gEmail, name: 'Google Shopper' } }),
  });
  assert.strictEqual(gLogin.status, 200);
  const gCustId = gLogin.data.customer.id;

  // Registering same Gmail offers OTP account-linking instead of duplicate
  const linkReq = await req('/api/customer/auth/register/request-otp', {
    method: 'POST',
    body: JSON.stringify({
      full_name: 'Google Shopper',
      email: gEmail,
      mobile: '9840055555',
      password: 'Linked#2027_Password!',
      confirm_password: 'Linked#2027_Password!',
      accept_terms: true,
    }),
  });
  assert.strictEqual(linkReq.status, 200);
  assert.strictEqual(linkReq.data.requires_account_link, true);

  const linkVerify = await req('/api/customer/auth/register/verify-otp', {
    method: 'POST',
    body: JSON.stringify({ email: gEmail, otp: linkReq.data.dev_otp, purpose: 'customer_link_google' }),
  });
  assert.strictEqual(linkVerify.status, 200);
  assert.strictEqual(linkVerify.data.customer.id, gCustId, 'Linked login must access the exact same customer profile');
  console.log('✓ 8. Google OAuth & secure account linking passed');

  // 9. Customer Account Dashboard, Support & Forgot Password Session Invalidation
  const dash = await req('/api/customer/account/dashboard', {
    headers: { Authorization: `Bearer ${custToken}` },
  });
  assert.strictEqual(dash.status, 200);
  assert.strictEqual(dash.data.profile.id, custId);
  assert.ok(dash.data.coupons.length >= 2);

  const cForgot = await req('/api/customer/auth/forgot-password', {
    method: 'POST',
    body: JSON.stringify({ email: 'rahul.k.test@gmail.com' }),
  });
  const cReset = await req('/api/customer/auth/reset-password', {
    method: 'POST',
    body: JSON.stringify({
      email: 'rahul.k.test@gmail.com',
      otp: cForgot.data.dev_otp,
      new_password: 'NewRahul#2027_Pass!',
      confirm_password: 'NewRahul#2027_Pass!',
    }),
  });
  assert.strictEqual(cReset.status, 200);

  const oldCustCheck = await req('/api/customer/account/dashboard', {
    headers: { Authorization: `Bearer ${custToken}` },
  });
  assert.strictEqual(oldCustCheck.status, 401, 'Old customer token must be invalidated after password reset');
  console.log('✓ 9. Customer dashboard & password reset session invalidation passed');

  console.log('\nALL AUTH & SECURITY ACCEPTANCE TESTS PASSED!');
}

runAuthTests().catch((err) => {
  console.error('❌ Auth test failed:', err);
  process.exit(1);
});
