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
      <div style="margin-bottom:14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
          <label style="font-size:0.84rem; font-weight:700;">Pin Your Location 📍 (Tap Map or Use GPS)</label>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button type="button" class="btn btn-outline-green btn-sm" onclick="useAccGpsLocation()">📍 Use My Current Location</button>
            <button type="button" class="btn btn-secondary btn-sm" id="acc-retry-gps-btn" onclick="useAccGpsLocation()" style="display:none;">🔄 Retry Location</button>
            <button type="button" class="btn btn-secondary btn-sm" id="acc-sat-btn" onclick="toggleAccSatellite()">🛰️ Satellite</button>
          </div>
        </div>
        <div style="display:flex; gap:8px; margin-bottom:8px;">
          <input type="text" id="a-pincode" placeholder="Search Street, Village, Landmark, or 6-digit Pin Code..." style="flex:1; padding:8px 10px; border:1px solid var(--slate-300); border-radius:8px; font-size:0.84rem;" />
          <button type="button" class="btn btn-secondary btn-sm" onclick="lookupAccPincode()">Find 📍</button>
        </div>
        <div id="acc-address-map" style="height:210px; width:100%; border-radius:10px; border:1px solid var(--slate-300); z-index:1;"></div>
        <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:6px; margin-top:4px; font-size:0.76rem;">
          <span id="acc-map-coords" style="color:var(--green-800); font-weight:600;">Tap on map, search, or click "Use My Current Location"</span>
          <span id="acc-gps-accuracy" style="color:var(--slate-600); font-weight:600;"></span>
        </div>
        <div id="acc-gps-help" style="display:none; margin-top:6px; padding:8px 10px; background:#fffbeb; border:1px solid #f59e0b; border-radius:8px; font-size:0.75rem; color:#92400e;"></div>
        <div id="acc-overwrite-prompt" style="display:none; margin-top:6px; background:#eff6ff; border:1px solid #93c5fd; border-radius:8px; padding:8px 10px; font-size:0.76rem; color:#1e40af; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;"></div>
      </div>
      <form id="addr-form" style="display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:10px; margin-bottom:18px; padding-bottom:16px; border-bottom:1px solid var(--slate-200);">
        <input type="text" id="a-label" placeholder="Label (Home/Work)" value="Home" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-rec" placeholder="Recipient Name" value="${d.profile.full_name}" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="tel" id="a-phone" placeholder="Mobile" value="${d.profile.mobile || ''}" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-loc" placeholder="Village / Post / Area" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-line" placeholder="Full Street Address (with Post, Village & Pin Code)" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px; grid-column:1/-1;" />
        <button type="submit" class="btn btn-primary btn-sm">+ Add Address</button>
      </form>
      ${d.addresses.length === 0 ? '<p style="color:var(--slate-500);">No saved addresses yet.</p>' : d.addresses.map((a) => `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:10px; border:1px solid var(--slate-200); border-radius:8px; margin-bottom:8px;">
          <div><strong>${a.label}</strong> • ${a.recipient_name} (${a.phone})<div style="font-size:0.84rem; color:var(--slate-600);">${a.address_line}, ${a.delivery_location}${a.lat && a.lng ? ` <span style="color:var(--green-700);font-size:0.75rem;">(📍 ${Number(a.lat).toFixed(4)}, ${Number(a.lng).toFixed(4)})</span>` : ''}</div></div>
          <button class="btn btn-danger btn-sm" onclick="deleteAddr(${a.id})">Delete</button>
        </div>
      `).join('')}
    `;
    accAddressManuallyEdited = false;
    accPinnedLat = null;
    accPinnedLng = null;
    accPinnedAccuracyM = null;
    accDetectedPincode = '';
    setTimeout(() => initAccAddressMap(), 50);
    const pinEl = document.getElementById('a-pincode');
    if (pinEl) {
      pinEl.addEventListener('input', (e) => {
        if (/^\d{6}$/.test(e.target.value.trim())) lookupAccPincode();
      });
    }
    const locEl = document.getElementById('a-loc');
    const lineEl = document.getElementById('a-line');
    if (locEl) locEl.addEventListener('input', () => { accAddressManuallyEdited = true; });
    if (lineEl) lineEl.addEventListener('input', () => { accAddressManuallyEdited = true; });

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
          pincode: accDetectedPincode || (/^\d{6}$/.test((document.getElementById('a-pincode')?.value || '').trim()) ? document.getElementById('a-pincode').value.trim() : null),
          lat: accPinnedLat,
          lng: accPinnedLng,
          accuracy_m: accPinnedAccuracyM,
          is_default: d.addresses.length === 0,
        }),
      });
      showToast('Address & coordinates saved!');
      loadDashboard();
    });
  } else if (tab === 'orders') {
    body.innerHTML = `<h2 style="margin-bottom:14px;">My Orders</h2>` + (d.orders.length === 0 ? '<p>No orders placed yet.</p>' : d.orders.map((o) => {
      const canCancel = o.status === 'placed' || o.status === 'preparing';
      return `
      <div style="border:1px solid var(--slate-200); border-radius:10px; padding:14px; margin-bottom:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; gap:8px; flex-wrap:wrap;">
          <strong>${o.order_number}</strong>
          <div style="display:flex; align-items:center; gap:6px;">
            <span class="badge ${o.status === 'cancelled' ? 'badge-red' : 'badge-green'}">${o.status.replace(/_/g, ' ')}</span>
            ${canCancel ? `<button type="button" class="btn btn-danger btn-sm" onclick="cancelCustomerOrder('${o.order_number}')">Cancel Order</button>` : ''}
          </div>
        </div>
        <div style="font-size:0.85rem; color:var(--slate-600);">${o.items.map((i) => `${i.product_name} × ${i.quantity}`).join(', ')}</div>
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-top:8px;">
          <div style="font-weight:700;">Total: ${fmtINR(o.total_amount)} <span style="font-size:0.78rem; font-weight:500; color:var(--slate-500);">(${o.payment_method || 'COD'} • ${o.payment_status || 'pending'})</span></div>
          ${o.delivery_otp && o.status !== 'cancelled' && o.status !== 'delivered' ? `<div style="background:var(--green-50); border:1px dashed var(--green-600); padding:4px 10px; border-radius:8px; font-size:0.82rem; font-weight:800; color:var(--green-800);">🔐 Delivery OTP: ${o.delivery_otp}</div>` : ''}
        </div>
      </div>`;
    }).join(''));
  } else if (tab === 'tracking') {
    const steps = ['placed', 'preparing', 'out_for_delivery', 'delivered'];
    body.innerHTML = `<h2 style="margin-bottom:14px;">Order Tracking</h2>` + (d.orders.length === 0 ? '<p>No active orders to track.</p>' : d.orders.slice(0, 5).map((o) => {
      const idx = steps.indexOf(o.status);
      const canCancel = o.status === 'placed' || o.status === 'preparing';
      return `
        <div style="border:1px solid var(--slate-200); border-radius:10px; padding:14px; margin-bottom:12px;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
            <div><strong>${o.order_number}</strong> — <span style="color:${o.status === 'cancelled' ? 'var(--red-600)' : 'var(--green-700)'}; font-weight:600;">${o.status.replace(/_/g, ' ').toUpperCase()}</span></div>
            <div style="display:flex; align-items:center; gap:8px;">
              ${o.delivery_otp && o.status !== 'cancelled' && o.status !== 'delivered' ? `<span style="background:var(--green-50); border:1px dashed var(--green-600); padding:3px 10px; border-radius:8px; font-size:0.82rem; font-weight:800; color:var(--green-800);">🔐 OTP: ${o.delivery_otp}</span>` : ''}
              ${canCancel ? `<button type="button" class="btn btn-danger btn-sm" onclick="cancelCustomerOrder('${o.order_number}')">Cancel</button>` : ''}
            </div>
          </div>
          ${o.status === 'cancelled' ? `<p style="font-size:0.82rem; color:var(--red-600); margin-top:8px;">This order was cancelled and stock has been restored.</p>` : `
          <div class="track-steps">
            ${steps.map((s, i) => `<div class="track-step ${i <= idx ? 'done' : ''}">${s.replace(/_/g, ' ')}</div>`).join('')}
          </div>`}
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
    const bs = d.brand_settings || {};
    body.innerHTML = `
      <h2 style="margin-bottom:14px;">Customer Support</h2>
      <div style="background:var(--green-50); border:1px solid var(--green-200); border-radius:12px; padding:14px 16px; margin-bottom:18px; display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:12px;">
        <div>
          <div style="font-size:0.75rem; text-transform:uppercase; font-weight:700; color:var(--slate-500);">Customer Care Phone</div>
          <a href="tel:${bs.support_phone || ''}" style="font-size:0.98rem; font-weight:800; color:var(--green-800);">${bs.support_phone || 'Not configured'}</a>
        </div>
        <div>
          <div style="font-size:0.75rem; text-transform:uppercase; font-weight:700; color:var(--slate-500);">Customer Care Gmail</div>
          <a href="mailto:${bs.support_email || ''}" style="font-size:0.95rem; font-weight:700; color:var(--green-800);">${bs.support_email || 'Not configured'}</a>
        </div>
        <div>
          <div style="font-size:0.75rem; text-transform:uppercase; font-weight:700; color:var(--slate-500);">Support Hours</div>
          <div style="font-size:0.9rem; font-weight:600; color:var(--slate-700);">${bs.support_hours || '9:00 AM – 9:00 PM'}</div>
        </div>
      </div>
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
    if (localStorage.getItem('aks_redirect_checkout') === '1') {
      localStorage.removeItem('aks_redirect_checkout');
      window.location.href = '/?checkout=1';
      return;
    }
    loadDashboard();
  } else {
    document.getElementById('customer-auth-view').style.display = 'flex';
    if (params.get('role') === 'admin') {
      switchLoginRole('admin');
    }
  }
})();

window.cancelCustomerOrder = async (orderNumber) => {
  if (!confirm(`Cancel order ${orderNumber}? Stock will be restored automatically.`)) return;
  try {
    const res = await custApi(`/api/public/orders/${encodeURIComponent(orderNumber)}/cancel`, { method: 'POST' });
    showToast(res.message || 'Order cancelled');
    loadDashboard();
  } catch (err) {
    showToast(err.message || 'Could not cancel order', 'error');
  }
};

function applyAccountTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
  const label = t === 'dark' ? '☀️ Light' : '🌙 Dark';
  ['acc-theme-btn', 'acc-auth-theme-btn'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.textContent = label;
  });
}

window.toggleAccountTheme = () => {
  const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  const next = current === 'dark' ? 'light' : 'dark';
  localStorage.setItem('aks_theme', next);
  applyAccountTheme(next);
};

applyAccountTheme(localStorage.getItem('aks_theme') || 'light');

let accMap = null;
let accMarker = null;
let accMapEngine = null; // 'google' | 'leaflet'
let accGoogleMapsPromise = null;
let accStreetLayer = null;
let accSatelliteLayer = null;
let accSatelliteActive = false;
let accPinnedLat = null;
let accPinnedLng = null;
let accPinnedAccuracyM = null;
let accDetectedPincode = '';
let accAddressManuallyEdited = false;
let accPendingDetectedGeo = null;
const accGeocodeCache = new Map();

function formatAccAccuracyLabel(accuracyM) {
  if (accuracyM === null || accuracyM === undefined || !Number.isFinite(Number(accuracyM))) return '';
  const m = Math.round(Number(accuracyM));
  if (m >= 1000) return `±${(m / 1000).toFixed(1)} km (${m} m)`;
  return `±${m} m`;
}

function getAccPreciseLocationHelpHtml() {
  return `
    <strong>How to enable Precise Location:</strong><br/>
    • <strong>Android (Chrome):</strong> Settings → Location → App permissions → Chrome → Allow &amp; turn ON <em>Use precise location</em>.<br/>
    • <strong>iPhone (Safari/Chrome):</strong> Settings → Privacy &amp; Security → Location Services → Browser → <em>While Using</em> &amp; turn ON <em>Precise Location</em>.
  `;
}

window.applyAccDetectedAddress = () => {
  if (!accPendingDetectedGeo) return;
  const { areaLabel, formattedAddress, pinCode } = accPendingDetectedGeo;
  const pinInput = document.getElementById('a-pincode');
  const locInput = document.getElementById('a-loc');
  const lineInput = document.getElementById('a-line');
  if (pinInput && pinCode) pinInput.value = pinCode;
  if (locInput) locInput.value = areaLabel;
  if (lineInput) lineInput.value = formattedAddress;
  accAddressManuallyEdited = false;
  const promptEl = document.getElementById('acc-overwrite-prompt');
  if (promptEl) promptEl.style.display = 'none';
  showToast('Address updated from map pin.');
};

window.dismissAccDetectedAddress = () => {
  const promptEl = document.getElementById('acc-overwrite-prompt');
  if (promptEl) promptEl.style.display = 'none';
};

async function ensureAccMapEngine() {
  if (accMapEngine) return accMapEngine;
  try {
    const cfg = await fetch('/api/public/maps-config').then((r) => r.json());
    if (cfg && cfg.google_maps_api_key) {
      if (!window.google || !window.google.maps) {
        if (!accGoogleMapsPromise) {
          accGoogleMapsPromise = new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(cfg.google_maps_api_key)}&libraries=places`;
            s.async = true;
            s.onload = () => resolve();
            s.onerror = () => reject(new Error('Google Maps failed to load'));
            document.head.appendChild(s);
          });
        }
        await accGoogleMapsPromise;
      }
      if (window.google && window.google.maps) {
        accMapEngine = 'google';
        return accMapEngine;
      }
    }
  } catch (_) {}
  accMapEngine = 'leaflet';
  return accMapEngine;
}

async function reverseGeocodeAccCoords(lat, lng) {
  const key = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  if (accGeocodeCache.has(key)) return accGeocodeCache.get(key);

  if (accMapEngine === 'google' && window.google && window.google.maps && window.google.maps.Geocoder) {
    try {
      const geocoder = new google.maps.Geocoder();
      const gResult = await new Promise((resolve, reject) => {
        geocoder.geocode({ location: { lat, lng } }, (results, status) => {
          if (status === 'OK' && Array.isArray(results) && results.length > 0) resolve(results[0]);
          else reject(new Error(status));
        });
      });
      const comp = gResult.address_components || [];
      const pick = (...types) => {
        const found = comp.find((c) => types.some((t) => c.types.includes(t)));
        return found ? found.long_name : '';
      };
      const parsed = {
        formatted_address: gResult.formatted_address || '',
        locality: pick('sublocality_level_1', 'sublocality', 'neighborhood'),
        city: pick('locality', 'administrative_area_level_3'),
        district: pick('administrative_area_level_2'),
        pincode: pick('postal_code'),
      };
      accGeocodeCache.set(key, parsed);
      return parsed;
    } catch (_) {}
  }

  const resp = await fetch(`/api/public/geocode/reverse?lat=${lat}&lng=${lng}`);
  if (resp.ok) {
    const geo = await resp.json();
    accGeocodeCache.set(key, geo);
    return geo;
  }
  return null;
}

async function setAccMapPin(lat, lng, extraPostInfo = null, accuracyM = null) {
  accPinnedLat = Number(Number(lat).toFixed(6));
  accPinnedLng = Number(Number(lng).toFixed(6));
  if (accuracyM !== null && Number.isFinite(Number(accuracyM))) {
    accPinnedAccuracyM = Math.round(Number(accuracyM));
  } else if (accuracyM === null) {
    accPinnedAccuracyM = null;
  }

  const coordsEl = document.getElementById('acc-map-coords');
  const accEl = document.getElementById('acc-gps-accuracy');
  if (coordsEl) coordsEl.textContent = `Pinned 📍 ${accPinnedLat}, ${accPinnedLng} (Fetching address...)`;
  if (accEl) {
    if (accPinnedAccuracyM) {
      const isPoor = accPinnedAccuracyM > 500;
      accEl.style.color = isPoor ? '#b45309' : 'var(--green-800)';
      accEl.textContent = `Reported Accuracy: ${formatAccAccuracyLabel(accPinnedAccuracyM)}${isPoor ? ' • Low accuracy' : ''}`;
    } else {
      accEl.style.color = 'var(--slate-600)';
      accEl.textContent = 'Manual Pin';
    }
  }

  if (accMap) {
    if (accMapEngine === 'google') {
      const pos = { lat: accPinnedLat, lng: accPinnedLng };
      if (accMarker) {
        accMarker.setPosition(pos);
      } else {
        accMarker = new google.maps.Marker({
          position: pos,
          map: accMap,
          draggable: true,
          title: 'Drag to your exact house / building',
        });
        accMarker.addListener('dragend', () => {
          const p = accMarker.getPosition();
          setAccMapPin(p.lat(), p.lng(), null, null);
        });
      }
      accMap.panTo(pos);
      if (accMap.getZoom() < 15) accMap.setZoom(16);
    } else if (window.L) {
      if (accMarker) {
        accMarker.setLatLng([accPinnedLat, accPinnedLng]);
      } else {
        accMarker = L.marker([accPinnedLat, accPinnedLng], { draggable: true }).addTo(accMap);
        accMarker.on('dragend', () => {
          const pos = accMarker.getLatLng();
          setAccMapPin(pos.lat, pos.lng, null, null);
        });
      }
      accMap.setView([accPinnedLat, accPinnedLng], Math.max(accMap.getZoom(), 15));
    }
  }

  try {
    const geo = await reverseGeocodeAccCoords(accPinnedLat, accPinnedLng);
    if (geo) {
      const pinCode = (extraPostInfo && extraPostInfo.pincode) || geo.pincode || '';
      accDetectedPincode = pinCode;
      const areaParts = [
        (extraPostInfo && extraPostInfo.name) || geo.locality,
        geo.city && geo.city !== geo.locality ? geo.city : '',
        pinCode ? `PIN ${pinCode}` : '',
      ].filter(Boolean);
      const areaLabel = areaParts.join(', ') || geo.district || 'Pinned Location';
      const formattedAddress = geo.formatted_address || areaLabel;

      const pinInput = document.getElementById('a-pincode');
      const locInput = document.getElementById('a-loc');
      const lineInput = document.getElementById('a-line');
      const promptEl = document.getElementById('acc-overwrite-prompt');

      const hasManualContent = Boolean(accAddressManuallyEdited && lineInput && lineInput.value.trim());
      if (hasManualContent) {
        accPendingDetectedGeo = { areaLabel, formattedAddress, pinCode };
        if (promptEl) {
          promptEl.style.display = 'flex';
          promptEl.innerHTML = `
            <span>New pin address detected: <strong>${areaLabel}</strong></span>
            <span style="display:flex; gap:6px;">
              <button type="button" class="btn btn-primary btn-sm" onclick="applyAccDetectedAddress()">Update Address</button>
              <button type="button" class="btn btn-secondary btn-sm" onclick="dismissAccDetectedAddress()">Keep Mine</button>
            </span>
          `;
        }
      } else {
        if (pinInput && pinCode && !/^\d{6}$/.test(pinInput.value.trim())) pinInput.value = pinCode;
        if (locInput) locInput.value = areaLabel;
        if (lineInput) lineInput.value = formattedAddress;
        if (promptEl) promptEl.style.display = 'none';
      }
      if (coordsEl) coordsEl.textContent = `Pinned 📍 ${accPinnedLat}, ${accPinnedLng} • ${areaLabel}`;
    }
  } catch (_) {
    if (coordsEl) coordsEl.textContent = `Pinned 📍 ${accPinnedLat}, ${accPinnedLng}`;
  }
}

async function initAccAddressMap() {
  const mapEl = document.getElementById('acc-address-map');
  if (!mapEl) return;
  const eng = await ensureAccMapEngine();
  accSatelliteActive = false;

  if (eng === 'google') {
    accMarker = null;
    accMap = new google.maps.Map(mapEl, {
      center: { lat: 11.4547, lng: 77.4422 },
      zoom: 13,
      mapTypeControl: true,
      streetViewControl: false,
      fullscreenControl: false,
      gestureHandling: 'greedy',
    });
    accMap.addListener('click', (e) => setAccMapPin(e.latLng.lat(), e.latLng.lng(), null, null));
    const searchInput = document.getElementById('a-pincode');
    if (searchInput && google.maps.places) {
      const ac = new google.maps.places.Autocomplete(searchInput, { componentRestrictions: { country: 'in' } });
      ac.addListener('place_changed', () => {
        const place = ac.getPlace();
        if (place && place.geometry && place.geometry.location) {
          setAccMapPin(place.geometry.location.lat(), place.geometry.location.lng(), null, null);
        }
      });
    }
    return;
  }

  if (!window.L) return;
  if (accMap && accMap.remove) {
    accMap.remove();
    accMap = null;
    accMarker = null;
  }
  accMap = L.map('acc-address-map').setView([11.4547, 77.4422], 13);
  accStreetLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap',
    maxZoom: 19,
  });
  accSatelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    attribution: '&copy; Esri Satellite',
    maxZoom: 19,
  });
  accStreetLayer.addTo(accMap);
  L.control.layers({ 'Street Map': accStreetLayer, 'Satellite': accSatelliteLayer }, null, { position: 'topright' }).addTo(accMap);

  accMap.on('click', (e) => setAccMapPin(e.latlng.lat, e.latlng.lng, null, null));
  setTimeout(() => { if (accMap) accMap.invalidateSize(); }, 200);
}

window.toggleAccSatellite = () => {
  const btn = document.getElementById('acc-sat-btn');
  if (accMapEngine === 'google' && accMap && window.google && window.google.maps) {
    accSatelliteActive = !accSatelliteActive;
    accMap.setMapTypeId(accSatelliteActive ? 'hybrid' : 'roadmap');
    if (btn) btn.textContent = accSatelliteActive ? '🗺️ Street Map' : '🛰️ Satellite';
    return;
  }
  if (!accMap || !accStreetLayer || !accSatelliteLayer) return;
  accSatelliteActive = !accSatelliteActive;
  if (accSatelliteActive) {
    if (accMap.hasLayer(accStreetLayer)) accMap.removeLayer(accStreetLayer);
    accSatelliteLayer.addTo(accMap);
  } else {
    if (accMap.hasLayer(accSatelliteLayer)) accMap.removeLayer(accSatelliteLayer);
    accStreetLayer.addTo(accMap);
  }
  if (btn) btn.textContent = accSatelliteActive ? '🗺️ Street Map' : '🛰️ Satellite';
};

window.useAccGpsLocation = () => {
  const coordsEl = document.getElementById('acc-map-coords');
  const accEl = document.getElementById('acc-gps-accuracy');
  const retryBtn = document.getElementById('acc-retry-gps-btn');
  const helpEl = document.getElementById('acc-gps-help');

  if (!navigator.geolocation) {
    if (coordsEl) coordsEl.textContent = 'GPS not supported on this device. Search or tap the map 📍';
    if (accEl) accEl.textContent = '';
    if (helpEl) {
      helpEl.style.display = 'block';
      helpEl.innerHTML = 'Your browser does not support GPS. Please search your area or drag the pin on the map.';
    }
    return showToast('GPS is not supported on this device. Search or tap the map.', 'warning');
  }

  if (coordsEl) coordsEl.textContent = 'Requesting device GPS location... (Allow Location if prompted)';
  if (accEl) accEl.textContent = 'Waiting for GPS...';
  if (helpEl) helpEl.style.display = 'none';

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const acc = Math.round(pos.coords.accuracy || 0);
      setAccMapPin(pos.coords.latitude, pos.coords.longitude, null, acc);
      if (retryBtn) retryBtn.style.display = 'inline-flex';
      if (acc > 500) {
        if (helpEl) {
          helpEl.style.display = 'block';
          helpEl.innerHTML = `
            <strong>Low GPS Accuracy (${formatAccAccuracyLabel(acc)}):</strong> Your device returned an approximate network/IP location, not precise GPS. Click <strong>Retry Location</strong> outdoors/near a window, or search &amp; drag the pin manually.<br/>
            ${getAccPreciseLocationHelpHtml()}
          `;
        }
        showToast(`Approximate location only (${formatAccAccuracyLabel(acc)}). Retry Location or drag pin manually.`, 'warning');
      } else {
        if (helpEl) helpEl.style.display = 'none';
        showToast(`Location detected (${formatAccAccuracyLabel(acc)})! Drag pin to fine-tune if needed.`);
      }
    },
    (err) => {
      if (retryBtn) retryBtn.style.display = 'inline-flex';
      let msg = 'Unable to detect GPS location.';
      if (err && err.code === 1) {
        msg = 'Location permission denied. Allow Location in browser settings, then click Retry Location.';
      } else if (err && err.code === 2) {
        msg = 'GPS position unavailable. Turn on device Location/GPS, then click Retry Location or tap the map.';
      } else if (err && err.code === 3) {
        msg = 'GPS request timed out. Move near a window or outdoors and click Retry Location, or search/tap the map.';
      }
      if (coordsEl) coordsEl.textContent = msg;
      if (accEl) accEl.textContent = 'GPS Unavailable';
      if (helpEl) {
        helpEl.style.display = 'block';
        helpEl.innerHTML = `<strong>${msg}</strong><br/>${getAccPreciseLocationHelpHtml()}`;
      }
      showToast(msg, 'warning');
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
  );
};

window.lookupAccPincode = async () => {
  const pinInput = document.getElementById('a-pincode');
  const raw = (pinInput ? pinInput.value : '').trim();
  if (!raw || raw.length < 3) return showToast('Enter a 6-digit Pin Code, street, or Village / Town name.', 'warning');
  const isPin = /^\d{6}$/.test(raw);
  let postInfo = { pincode: isPin ? raw : '', name: '' };
  if (isPin) {
    try {
      const poRes = await fetch(`https://api.postalpincode.in/pincode/${raw}`);
      if (poRes.ok) {
        const poData = await poRes.json();
        const offices = poData && poData[0] && poData[0].PostOffice;
        if (Array.isArray(offices) && offices.length > 0) {
          const po = offices[0];
          postInfo = { pincode: raw, name: `${po.Name} Post` };
        }
      }
    } catch (_) {}
  }

  if (accMapEngine === 'google' && window.google && window.google.maps && window.google.maps.Geocoder) {
    try {
      const geocoder = new google.maps.Geocoder();
      const loc = await new Promise((resolve, reject) => {
        geocoder.geocode({ address: raw, componentRestrictions: { country: 'IN' } }, (results, status) => {
          if (status === 'OK' && Array.isArray(results) && results.length > 0 && results[0].geometry) {
            resolve(results[0].geometry.location);
          } else {
            reject(new Error(status));
          }
        });
      });
      await setAccMapPin(loc.lat(), loc.lng(), postInfo, null);
      showToast(`Pinned "${raw}" on Google Maps!`);
      return;
    } catch (_) {}
  }

  try {
    const searchUrl = isPin
      ? `https://nominatim.openstreetmap.org/search?postalcode=${encodeURIComponent(raw)}&country=India&format=jsonv2&limit=1`
      : `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(raw)}&countrycodes=in&format=jsonv2&addressdetails=1&limit=1`;
    const nomRes = await fetch(searchUrl);
    if (nomRes.ok) {
      const places = await nomRes.json();
      if (Array.isArray(places) && places.length > 0) {
        if (!isPin && !postInfo.name) postInfo.name = raw;
        await setAccMapPin(parseFloat(places[0].lat), parseFloat(places[0].lon), postInfo, null);
        showToast(`Pinned ${places[0].name || raw} on map!`);
        return;
      }
    }
  } catch (_) {}
  if (postInfo.name && isPin) showToast(`Auto-filled ${postInfo.name} (${raw})!`);
  else showToast(`Could not find "${raw}" on map. Try another spelling or Pin Code.`, 'warning');
};
