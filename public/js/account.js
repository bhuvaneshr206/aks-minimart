const custState = {
  token: localStorage.getItem('aks_customer_token') || null,
  dashboard: null,
  activeTab: 'profile',
  pendingRegEmail: null,
  pendingRegPurpose: 'customer_register',
  googleClientId: null,
};

function fmtINR(val) {
  const num = Number(val || 0);
  return '₹' + num.toLocaleString('en-IN', { minimumFractionDigits: num % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 });
}

function showToast(msg, type = 'success') {
  const c = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  c.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

window.togglePw = (id, btn) => {
  const inp = document.getElementById(id);
  const isPw = inp.type === 'password';
  inp.type = isPw ? 'text' : 'password';
  if (btn) btn.textContent = isPw ? 'Hide' : 'Show';
};

let pendingAdmin2FA = null;

window.switchLoginRole = (role) => {
  const isCust = role === 'customer';
  const cBtn = document.getElementById('role-tab-customer');
  const aBtn = document.getElementById('role-tab-admin');
  if (cBtn && aBtn) {
    cBtn.style.background = isCust ? 'var(--white)' : 'transparent';
    cBtn.style.color = isCust ? 'var(--green-800)' : 'var(--slate-600)';
    cBtn.style.boxShadow = isCust ? 'var(--shadow-sm)' : 'none';
    aBtn.style.background = !isCust ? 'var(--white)' : 'transparent';
    aBtn.style.color = !isCust ? 'var(--green-800)' : 'var(--slate-600)';
    aBtn.style.boxShadow = !isCust ? 'var(--shadow-sm)' : 'none';
  }
  showAuthPanel(isCust ? 'login' : 'admin-login');
};

window.showAuthPanel = (panel) => {
  ['login', 'admin-login', 'register', 'otp', 'forgot'].forEach((p) => {
    const el = document.getElementById(`panel-${p}`);
    if (el) el.style.display = p === panel ? 'block' : 'none';
  });
};

async function custApi(url, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (custState.token) headers['Authorization'] = `Bearer ${custState.token}`;
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    customerLogout();
    throw new Error(data.error || 'Session expired');
  }
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// Option 1: Continue with Google (Official Google OAuth 2.0 Redirect)
window.handleGoogleContinue = () => {
  window.location.href = '/api/customer/auth/google/start';
};

// Option 2: Gmail + Password Login
document.getElementById('cust-login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('cl-error');
  errEl.style.display = 'none';
  try {
    const res = await fetch('/api/customer/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('cl-email').value.trim(),
        password: document.getElementById('cl-password').value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Login failed');
    custState.token = data.token;
    localStorage.setItem('aks_customer_token', data.token);
    if (localStorage.getItem('aks_redirect_checkout') === '1') {
      localStorage.removeItem('aks_redirect_checkout');
      window.location.href = '/?checkout=1';
    } else {
      window.location.href = '/';
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
});

// Registration Step 1: Request OTP
document.getElementById('cust-register-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('cr-error');
  errEl.style.display = 'none';
  const email = document.getElementById('cr-email').value.trim();
  try {
    const res = await fetch('/api/customer/auth/register/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: document.getElementById('cr-name').value.trim(),
        email,
        mobile: document.getElementById('cr-mobile').value.trim(),
        password: document.getElementById('cr-password').value,
        confirm_password: document.getElementById('cr-confirm').value,
        accept_terms: document.getElementById('cr-terms').checked,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Registration failed');

    custState.pendingRegEmail = email;
    custState.pendingRegPurpose = data.purpose || 'customer_register';
    custState.pendingOtpToken = data.otp_token || null;
    document.getElementById('otp-msg').innerHTML = data.message +
      (data.dev_otp ? ` <br/>OTP Code: <strong>${data.dev_otp}</strong>` : '') +
      (data.preview_url ? ` • <a href="${data.preview_url}" target="_blank" style="color:var(--green-800); text-decoration:underline;">Open Email Preview</a>` : '');
    showAuthPanel('otp');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
});

// Registration Step 2: Verify OTP
document.getElementById('cust-otp-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('co-error');
  errEl.style.display = 'none';
  try {
    const res = await fetch('/api/customer/auth/register/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: custState.pendingRegEmail,
        otp: document.getElementById('co-otp').value.trim(),
        otp_token: custState.pendingOtpToken,
        purpose: custState.pendingRegPurpose,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Verification failed');
    custState.token = data.token;
    localStorage.setItem('aks_customer_token', data.token);
    showToast(data.linked ? 'Password linked to your Google account!' : 'Account verified & created!');
    if (localStorage.getItem('aks_redirect_checkout') === '1') {
      localStorage.removeItem('aks_redirect_checkout');
      window.location.href = '/?checkout=1';
    } else {
      window.location.href = '/';
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
});

// Forgot Password
window.sendCustResetOtp = async () => {
  const email = document.getElementById('cf-email').value.trim();
  const info = document.getElementById('cf-info');
  const errEl = document.getElementById('cf-error');
  errEl.style.display = 'none';
  try {
    const res = await fetch('/api/customer/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed');
    info.textContent = data.dev_otp ? `Reset OTP sent (Dev Code: ${data.dev_otp})` : data.message;
    info.style.display = 'block';
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
};

document.getElementById('cust-forgot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('cf-error');
  errEl.style.display = 'none';
  try {
    const res = await fetch('/api/customer/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('cf-email').value.trim(),
        otp: document.getElementById('cf-otp').value.trim(),
        new_password: document.getElementById('cf-pw').value,
        confirm_password: document.getElementById('cf-confirm').value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Reset failed');
    showToast('Password reset! Please sign in.');
    showAuthPanel('login');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
});

// Dashboard
async function loadDashboard() {
  if (localStorage.getItem('aks_redirect_checkout') === '1') {
    localStorage.removeItem('aks_redirect_checkout');
    window.location.href = '/?checkout=1';
    return;
  }
  try {
    const data = await custApi('/api/customer/account/dashboard');
    custState.dashboard = data;
    document.getElementById('customer-auth-view').style.display = 'none';
    document.getElementById('customer-dashboard-view').style.display = 'block';
    document.getElementById('dash-cust-name').textContent = `Hi, ${data.profile.full_name}`;
    switchAccTab(custState.activeTab);
  } catch (_) {
    document.getElementById('customer-auth-view').style.display = 'flex';
    document.getElementById('customer-dashboard-view').style.display = 'none';
  }
}

window.customerLogout = () => {
  fetch('/api/customer/auth/logout', { method: 'POST' });
  custState.token = null;
  custState.dashboard = null;
  localStorage.removeItem('aks_customer_token');
  document.getElementById('customer-dashboard-view').style.display = 'none';
  document.getElementById('customer-auth-view').style.display = 'flex';
  showAuthPanel('login');
};

window.switchAccTab = (tab) => {
  custState.activeTab = tab;
  document.querySelectorAll('.acc-nav-btn[data-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  const body = document.getElementById('acc-panel-body');
  const d = custState.dashboard;
  if (!d) return;

  if (tab === 'profile') {
    body.innerHTML = `
      <h2 style="margin-bottom:14px;">My Profile</h2>
      <p style="font-size:0.84rem; color:var(--slate-600); margin-bottom:14px;">
        Verified Email: <strong>${d.profile.email}</strong> • Connected Sign-in Methods: <strong>${d.profile.auth_providers.join(', ')}</strong>
      </p>
      <form id="prof-form" style="max-width:420px;">
        <div class="field-group"><label>Full Name</label><input type="text" id="p-name" value="${d.profile.full_name}" required /></div>
        <div class="field-group"><label>Mobile Number</label><input type="tel" id="p-mobile" value="${d.profile.mobile || ''}" /></div>
        <button type="submit" class="btn btn-primary">Save Profile</button>
      </form>
    `;
    document.getElementById('prof-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await custApi('/api/customer/account/profile', {
        method: 'PATCH',
        body: JSON.stringify({ full_name: document.getElementById('p-name').value, mobile: document.getElementById('p-mobile').value }),
      });
      showToast('Profile updated!');
      loadDashboard();
    });
  } else if (tab === 'addresses') {
    body.innerHTML = `
      <h2 style="margin-bottom:14px;">My Addresses</h2>
      <form id="addr-form" style="display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:10px; margin-bottom:18px; padding-bottom:16px; border-bottom:1px solid var(--slate-200);">
        <input type="text" id="a-label" placeholder="Label (Home/Work)" value="Home" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-rec" placeholder="Recipient Name" value="${d.profile.full_name}" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="tel" id="a-phone" placeholder="Mobile" value="${d.profile.mobile || ''}" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-loc" placeholder="Area / Town / Landmark" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-line" placeholder="Full Street Address" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px; grid-column:1/-1;" />
        <button type="submit" class="btn btn-primary btn-sm">+ Add Address</button>
      </form>
      ${d.addresses.length === 0 ? '<p style="color:var(--slate-500);">No saved addresses yet.</p>' : d.addresses.map((a) => `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:10px; border:1px solid var(--slate-200); border-radius:8px; margin-bottom:8px;">
          <div><strong>${a.label}</strong> • ${a.recipient_name} (${a.phone})<div style="font-size:0.84rem; color:var(--slate-600);">${a.address_line}, ${a.delivery_location}</div></div>
          <button class="btn btn-danger btn-sm" onclick="deleteAddr(${a.id})">Delete</button>
        </div>
      `).join('')}
    `;
    document.getElementById('addr-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await custApi('/api/customer/account/addresses', {
        method: 'POST',
        body: JSON.stringify({
          label: document.getElementById('a-label').value,
          recipient_name: document.getElementById('a-rec').value,
          phone: document.getElementById('a-phone').value,
          delivery_location: document.getElementById('a-loc').value,
          address_line: document.getElementById('a-line').value,
        }),
      });
      showToast('Address saved!');
      loadDashboard();
    });
  } else if (tab === 'orders') {
    body.innerHTML = `<h2 style="margin-bottom:14px;">My Orders</h2>` + (d.orders.length === 0 ? '<p>No orders placed yet.</p>' : d.orders.map((o) => `
      <div style="border:1px solid var(--slate-200); border-radius:10px; padding:14px; margin-bottom:12px;">
        <div style="display:flex; justify-content:space-between; margin-bottom:6px;">
          <strong>${o.order_number}</strong>
          <span class="badge badge-green">${o.status.replace(/_/g, ' ')}</span>
        </div>
        <div style="font-size:0.85rem; color:var(--slate-600);">${o.items.map((i) => `${i.product_name} × ${i.quantity}`).join(', ')}</div>
        <div style="font-weight:700; margin-top:6px;">Total: ${fmtINR(o.total_amount)}</div>
      </div>
    `).join(''));
  } else if (tab === 'tracking') {
    const steps = ['placed', 'preparing', 'out_for_delivery', 'delivered'];
    body.innerHTML = `<h2 style="margin-bottom:14px;">Order Tracking</h2>` + (d.orders.length === 0 ? '<p>No active orders to track.</p>' : d.orders.slice(0, 3).map((o) => {
      const idx = steps.indexOf(o.status);
      return `
        <div style="border:1px solid var(--slate-200); border-radius:10px; padding:14px; margin-bottom:12px;">
          <strong>${o.order_number}</strong> — <span style="color:var(--green-700); font-weight:600;">${o.status.replace(/_/g, ' ').toUpperCase()}</span>
          <div class="track-steps">
            ${steps.map((s, i) => `<div class="track-step ${i <= idx ? 'done' : ''}">${s.replace(/_/g, ' ')}</div>`).join('')}
          </div>
        </div>
      `;
    }).join(''));
  } else if (tab === 'payments') {
    body.innerHTML = `<h2 style="margin-bottom:14px;">Payment History</h2>` + (d.orders.length === 0 ? '<p>No payment records yet.</p>' : `
      <table><thead><tr><th>Order</th><th>Method</th><th>Amount</th><th>Status</th><th>Date</th></tr></thead><tbody>
        ${d.orders.map((o) => `<tr><td>${o.order_number}</td><td>${o.payment_method || 'COD'}</td><td><strong>${fmtINR(o.total_amount)}</strong></td><td>${o.payment_status || 'paid'}</td><td>${o.created_at}</td></tr>`).join('')}
      </tbody></table>
    `);
  } else if (tab === 'saved') {
    body.innerHTML = `<h2 style="margin-bottom:14px;">Saved Products</h2>` + (d.saved_products.length === 0 ? '<p>No saved products yet.</p>' : `
      <div style="display:grid; grid-template-columns:repeat(auto-fill,minmax(180px,1fr)); gap:12px;">
        ${d.saved_products.map((p) => `
          <div style="border:1px solid var(--slate-200); border-radius:8px; padding:10px;">
            <img src="${p.image_url || '/images/cat-minimart.png'}" style="width:100%; height:90px; object-fit:contain;" />
            <div style="font-weight:700; font-size:0.88rem; margin-top:6px;">${p.name}</div>
            <div style="font-weight:800; color:var(--green-800);">${fmtINR(p.selling_price)}</div>
          </div>
        `).join('')}
      </div>
    `);
  } else if (tab === 'coupons') {
    body.innerHTML = `<h2 style="margin-bottom:14px;">Coupons &amp; Offers</h2>` + d.coupons.map((c) => `
      <div style="border:1px dashed var(--green-600); background:var(--green-50); padding:12px 16px; border-radius:10px; margin-bottom:10px; display:flex; justify-content:space-between; align-items:center;">
        <div><strong>${c.title}</strong><div style="font-size:0.82rem; color:var(--slate-600);">${c.description}</div></div>
        <span class="badge badge-green" style="font-size:0.9rem; padding:6px 12px;">${c.code}</span>
      </div>
    `).join('');
  } else if (tab === 'notifications') {
    body.innerHTML = `<h2 style="margin-bottom:14px;">Notifications</h2>` + (d.notifications.length === 0 ? '<p>No notifications.</p>' : d.notifications.map((n) => `
      <div style="padding:10px 12px; border-bottom:1px solid var(--slate-200);">
        <strong>${n.title}</strong>
        <div style="font-size:0.84rem; color:var(--slate-600);">${n.message}</div>
      </div>
    `).join(''));
  } else if (tab === 'support') {
    body.innerHTML = `
      <h2 style="margin-bottom:14px;">Customer Support</h2>
      <form id="sup-form" style="max-width:460px; margin-bottom:20px;">
        <div class="field-group"><label>Subject</label><input type="text" id="sup-sub" required placeholder="Order or product question" /></div>
        <div class="field-group"><label>Message</label><textarea id="sup-msg" rows="3" required></textarea></div>
        <button type="submit" class="btn btn-primary">Submit Ticket</button>
      </form>
      ${d.support_tickets.map((t) => `<div style="padding:10px; border:1px solid var(--slate-200); border-radius:8px; margin-bottom:8px;"><strong>${t.subject}</strong> <span class="badge badge-blue">${t.status}</span><p style="font-size:0.84rem;">${t.message}</p></div>`).join('')}
    `;
    document.getElementById('sup-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await custApi('/api/customer/account/support', {
        method: 'POST',
        body: JSON.stringify({ subject: document.getElementById('sup-sub').value, message: document.getElementById('sup-msg').value }),
      });
      showToast('Support ticket submitted!');
      loadDashboard();
    });
  } else if (tab === 'password') {
    body.innerHTML = `
      <h2 style="margin-bottom:14px;">Change Password</h2>
      <form id="cpw-form" style="max-width:420px;">
        ${d.profile.auth_providers.includes('password') ? `<div class="field-group"><label>Current Password</label><input type="password" id="cpw-old" required /></div>` : ''}
        <div class="field-group"><label>New Strong Password</label><input type="password" id="cpw-new" required /></div>
        <div class="field-group"><label>Confirm New Password</label><input type="password" id="cpw-conf" required /></div>
        <button type="submit" class="btn btn-primary">Update Password</button>
      </form>
    `;
    document.getElementById('cpw-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await custApi('/api/customer/account/change-password', {
          method: 'POST',
          body: JSON.stringify({
            current_password: document.getElementById('cpw-old')?.value,
            new_password: document.getElementById('cpw-new').value,
            confirm_password: document.getElementById('cpw-conf').value,
          }),
        });
        custState.token = res.token;
        localStorage.setItem('aks_customer_token', res.token);
        showToast('Password updated!');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  } else if (tab === 'delete') {
    body.innerHTML = `
      <h2 style="color:var(--red-600); margin-bottom:10px;">Delete Customer Account</h2>
      <p style="font-size:0.9rem; color:var(--slate-600); margin-bottom:16px;">This permanently deactivates your AKS MiniMart customer profile and logs you out of all devices.</p>
      <button class="btn btn-danger" onclick="confirmDeleteAccount()">Permanently Delete My Account</button>
    `;
  }
};

window.deleteAddr = async (id) => {
  await custApi(`/api/customer/account/addresses/${id}`, { method: 'DELETE' });
  loadDashboard();
};

window.confirmDeleteAccount = async () => {
  if (!confirm('Are you sure you want to permanently delete your customer account?')) return;
  await custApi('/api/customer/account', { method: 'DELETE' });
  showToast('Account deleted.');
  customerLogout();
};

// Unified Admin Login -> redirects directly to Admin Panel (/admin)
const uaForm = document.getElementById('unified-admin-login-form');
if (uaForm) {
  uaForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('ua-error');
    errEl.style.display = 'none';
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('ua-username').value.trim(),
          password: document.getElementById('ua-password').value,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Admin login failed');

      if (data.requires_2fa) {
        pendingAdmin2FA = data.challenge_token;
        uaForm.style.display = 'none';
        document.getElementById('unified-admin-2fa-form').style.display = 'block';
        document.getElementById('ua-2fa-msg').textContent = data.method === 'totp'
          ? 'Enter the 6-digit code from your Authenticator App.'
          : `Enter the 6-digit 2FA code sent to your verified Gmail.${data.dev_otp ? ` (Dev Code: ${data.dev_otp})` : ''}`;
        return;
      }

      localStorage.setItem('aks_admin_token', data.token);
      window.location.href = '/admin';
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
    }
  });
}

const ua2faForm = document.getElementById('unified-admin-2fa-form');
if (ua2faForm) {
  ua2faForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('ua-2fa-error');
    errEl.style.display = 'none';
    try {
      const res = await fetch('/api/auth/login/verify-2fa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challenge_token: pendingAdmin2FA,
          code: document.getElementById('ua-2fa-code').value.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '2FA verification failed');
      localStorage.setItem('aks_admin_token', data.token);
      window.location.href = '/admin';
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
    }
  });
}

(async function init() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('redirect') === 'checkout') {
    localStorage.setItem('aks_redirect_checkout', '1');
  }
  const googleToken = params.get('google_token');
  const authError = params.get('auth_error');

  if (googleToken) {
    custState.token = googleToken;
    localStorage.setItem('aks_customer_token', googleToken);
    if (localStorage.getItem('aks_redirect_checkout') === '1') {
      localStorage.removeItem('aks_redirect_checkout');
      window.location.href = '/?checkout=1';
      return;
    }
    window.location.href = '/';
    return;
  } else if (authError) {
    window.history.replaceState({}, '', '/account');
    setTimeout(() => {
      const errEl = document.getElementById('cl-error');
      if (errEl) {
        errEl.textContent = authError;
        errEl.style.display = 'block';
      }
      showToast(authError, 'error');
    }, 100);
  }

  try {
    const st = await fetch('/api/auth/setup-status').then((r) => r.json());
    custState.googleClientId = st.google_client_id;
    if (st.needs_setup) {
      const notice = document.getElementById('admin-setup-notice');
      if (notice) notice.style.display = 'block';
    }
  } catch (_) {}

  if (custState.token) {
    loadDashboard();
  } else {
    document.getElementById('customer-auth-view').style.display = 'flex';
    if (params.get('role') === 'admin') {
      switchLoginRole('admin');
    }
  }
})();
