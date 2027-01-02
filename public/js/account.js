const custState = {
  token: localStorage.getItem('aks_customer_token') || null,
  dashboard: null,
  activeTab: 'profile',
  pendingRegEmail: null,
  pendingRegPurpose: 'customer_register',
  googleClientId: null,
};

(async function loadAccountBrand() {
  try {
    const res = await fetch('/api/public/brand-settings');
    if (!res.ok) return;
    const data = await res.json();
    const b = data.brand_settings;
    if (b && b.logo_url) {
      document.querySelectorAll('.brand-mark').forEach((el) => {
        el.innerHTML = `<img src="${b.logo_url}" alt="${b.store_name || 'AKS MiniMart'}" style="width:100%; height:100%; object-fit:contain; border-radius:8px; background:#fff;" />`;
        el.style.background = 'transparent';
        el.style.padding = '0';
      });
    }
  } catch (_) {}
})();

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
    const myEmail = (data.profile?.email || '').toLowerCase();
    try {
      const allLocal = JSON.parse(localStorage.getItem('aks_my_orders') || '[]');
      const myLocal = allLocal.filter((lo) => lo && lo.order_number && (!lo.customer_email || lo.customer_email.toLowerCase() === myEmail));
      const otherLocal = allLocal.filter((lo) => lo && lo.customer_email && lo.customer_email.toLowerCase() !== myEmail);
      const serverOrders = data.orders || [];
      const seenServer = new Set(serverOrders.map((o) => o.order_number));
      const missingOnServer = myLocal.filter((lo) => !seenServer.has(lo.order_number));

      if (missingOnServer.length > 0) {
        custApi('/api/customer/account/orders/sync', {
          method: 'POST',
          body: JSON.stringify({ orders: missingOnServer }),
        }).catch(() => {});
      }

      const merged = [...serverOrders, ...missingOnServer];
      merged.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      data.orders = merged;

      const updatedLocal = merged.map((o) => ({
        order_number: o.order_number,
        customer_email: o.customer_email || myEmail,
        customer_name: o.customer_name || data.profile?.full_name || '',
        customer_phone: o.customer_phone || data.profile?.mobile || '',
        delivery_location: o.delivery_location || '',
        delivery_address: o.delivery_address || '',
        delivery_otp: o.delivery_otp || '',
        subtotal: o.subtotal ?? o.total_amount,
        packing_fee: o.packing_fee ?? 0,
        cod_fee: o.cod_fee ?? 0,
        delivery_fee: o.delivery_fee ?? 0,
        total_amount: o.total_amount,
        payment_method: o.payment_method || 'Cash on Delivery',
        payment_status: o.payment_status || 'cod_pending',
        payment_ref: o.payment_ref || null,
        status: o.status || 'placed',
        items: o.items || [],
        created_at: o.created_at || '',
      }));
      localStorage.setItem('aks_my_orders', JSON.stringify([...updatedLocal, ...otherLocal].slice(0, 120)));
    } catch (_) {}
    custState.dashboard = data;
    document.getElementById('customer-auth-view').style.display = 'none';
    document.getElementById('customer-dashboard-view').style.display = 'block';
    document.getElementById('dash-cust-name').textContent = `Hi, ${data.profile.full_name}`;
    switchAccTab(custState.activeTab);
    connectCustomerSSE();
    if (!window._custLivePoll) {
      window._custLivePoll = setInterval(() => {
        if (!custState.token || document.hidden) return;
        if (['orders', 'tracking', 'payments', 'notifications'].includes(custState.activeTab)) {
          loadDashboard();
        }
      }, 15000);
    }
  } catch (_) {
    document.getElementById('customer-auth-view').style.display = 'flex';
    document.getElementById('customer-dashboard-view').style.display = 'none';
  }
}

function connectCustomerSSE() {
  if (!window.EventSource || window._custSse) return;
  try {
    const es = new EventSource('/api/events');
    window._custSse = es;
    const refresh = () => {
      if (custState.token && ['orders', 'tracking', 'payments', 'notifications'].includes(custState.activeTab)) {
        loadDashboard();
      }
    };
    es.addEventListener('order_updated', refresh);
    es.addEventListener('stock_updated', refresh);
  } catch (_) {}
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
        <div class="field-group"><label>Mobile Number</label><input type="tel" id="p-mobile" value="${d.profile.mobile || ''}" placeholder="Enter 10-digit mobile number" /></div>
        <button type="submit" class="btn btn-primary">Save Profile &amp; Next →</button>
      </form>
    `;
    document.getElementById('prof-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fullName = document.getElementById('p-name').value.trim();
      const mobileVal = document.getElementById('p-mobile').value.trim();
      await custApi('/api/customer/account/profile', {
        method: 'PATCH',
        body: JSON.stringify({ full_name: fullName, mobile: mobileVal }),
      });
      try {
        const emailKey = (d.profile.email || '').toLowerCase();
        if (emailKey) {
          const allSaved = JSON.parse(localStorage.getItem('aks_saved_checkout') || '{}');
          allSaved[emailKey] = {
            ...(allSaved[emailKey] || {}),
            customer_email: emailKey,
            customer_name: fullName,
            customer_phone: mobileVal,
          };
          localStorage.setItem('aks_saved_checkout', JSON.stringify(allSaved));
        }
      } catch (_) {}
      showToast('Profile saved! Now add or verify your delivery address.');
      custState.activeTab = 'addresses';
      loadDashboard();
    });
  } else if (tab === 'addresses') {
    body.innerHTML = `
      <h2 style="margin-bottom:14px;">My Addresses</h2>
      <form id="addr-form" style="display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:10px; margin-bottom:18px; padding-bottom:16px; border-bottom:1px solid var(--slate-200);">
        <input type="text" id="a-label" placeholder="Label (Home/Work)" value="Home" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-rec" placeholder="Recipient Name *" value="${d.profile.full_name}" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="tel" id="a-phone" placeholder="Mobile *" value="${d.profile.mobile || ''}" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-street" placeholder="Door No. / Street (Optional)" style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-village" placeholder="Village *" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-city" placeholder="City / Town *" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-post" placeholder="Post (Post Office) *" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-taluk" placeholder="Taluk *" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-district" placeholder="District *" required style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <input type="text" id="a-pincode" placeholder="PIN Code (6 digits) *" required maxlength="6" pattern="[0-9]{6}" style="padding:8px; border:1px solid var(--slate-300); border-radius:8px;" />
        <button type="submit" class="btn btn-primary btn-sm" style="grid-column:1/-1;">+ Save Address</button>
      </form>
      ${d.addresses.length === 0 ? '<p style="color:var(--slate-500);">No saved addresses yet.</p>' : d.addresses.map((a) => `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:10px; border:1px solid var(--slate-200); border-radius:8px; margin-bottom:8px;">
          <div><strong>${a.label}</strong> • ${a.recipient_name} (${a.phone})<div style="font-size:0.84rem; color:var(--slate-600);">${a.address_line}</div></div>
          <button class="btn btn-danger btn-sm" onclick="deleteAddr(${a.id})">Delete</button>
        </div>
      `).join('')}
    `;

    document.getElementById('addr-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const street = document.getElementById('a-street').value.trim();
      const village = document.getElementById('a-village').value.trim();
      const city = document.getElementById('a-city').value.trim();
      const post = document.getElementById('a-post').value.trim();
      const taluk = document.getElementById('a-taluk').value.trim();
      const district = document.getElementById('a-district').value.trim();
      const pincode = document.getElementById('a-pincode').value.trim();
      const addressLine = [
        street,
        `Village: ${village}`,
        `Post: ${post}`,
        `Taluk: ${taluk}`,
        `City: ${city}`,
        `District: ${district}`,
        `PIN: ${pincode}`,
      ].filter(Boolean).join(', ');
      await custApi('/api/customer/account/addresses', {
        method: 'POST',
        body: JSON.stringify({
          label: document.getElementById('a-label').value,
          recipient_name: document.getElementById('a-rec').value,
          phone: document.getElementById('a-phone').value,
          delivery_location: `${village}, ${district}, PIN ${pincode}`,
          address_line: addressLine,
          pincode,
          is_default: d.addresses.length === 0,
        }),
      });
      try {
        const emailKey = (d.profile.email || '').toLowerCase();
        if (emailKey) {
          const allSaved = JSON.parse(localStorage.getItem('aks_saved_checkout') || '{}');
          allSaved[emailKey] = {
            customer_email: emailKey,
            customer_name: document.getElementById('a-rec').value.trim(),
            customer_phone: document.getElementById('a-phone').value.trim(),
            street,
            village,
            city,
            post,
            taluk,
            district,
            pincode,
            delivery_address: addressLine,
          };
          localStorage.setItem('aks_saved_checkout', JSON.stringify(allSaved));
        }
      } catch (_) {}
      showToast('Address saved! It will auto-fill on your future orders.');
      loadDashboard();
    });
  } else if (tab === 'orders') {
    const allOrders = d.orders || [];
    const activeCount = allOrders.filter((o) => ['placed', 'preparing', 'out_for_delivery'].includes(o.status)).length;
    const historyCount = allOrders.filter((o) => ['delivered', 'cancelled'].includes(o.status)).length;

    body.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:14px;">
        <h2 style="margin:0;">My Orders (${allOrders.length})</h2>
        <input type="search" id="order-history-search" placeholder="Search Order ID or item..." style="padding:7px 12px; border:1px solid var(--slate-300); border-radius:8px; font-size:0.84rem; min-width:210px;" />
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px;" id="order-filter-tabs">
        <button type="button" class="btn btn-primary btn-sm" data-filter="all">All Orders (${allOrders.length})</button>
        <button type="button" class="btn btn-secondary btn-sm" data-filter="current">Current Orders (${activeCount})</button>
        <button type="button" class="btn btn-secondary btn-sm" data-filter="history">Order History (${historyCount})</button>
      </div>
      <div id="orders-list-wrap"></div>
    `;

    let currentFilter = 'all';
    const renderOrdersList = () => {
      const q = (document.getElementById('order-history-search')?.value || '').trim().toLowerCase();
      const filtered = allOrders.filter((o) => {
        if (currentFilter === 'current' && !['placed', 'preparing', 'out_for_delivery'].includes(o.status)) return false;
        if (currentFilter === 'history' && !['delivered', 'cancelled'].includes(o.status)) return false;
        if (q) {
          const hay = `${o.order_number} ${(o.items || []).map((i) => i.product_name).join(' ')} ${o.delivery_address || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const wrap = document.getElementById('orders-list-wrap');
      if (!wrap) return;
      if (filtered.length === 0) {
        wrap.innerHTML = '<p style="color:var(--slate-500); padding:14px 0;">No orders found in this view.</p>';
        return;
      }
      wrap.innerHTML = filtered.map((o) => {
        const canCancel = o.status === 'placed' || o.status === 'preparing';
        const isPaid = ['paid', 'bank_verified'].includes(String(o.payment_status || '').toLowerCase());
        const statusBadge = o.status === 'cancelled' ? 'badge-red' : o.status === 'delivered' ? 'badge-green' : 'badge-amber';
        return `
        <div style="border:1px solid var(--slate-200); border-radius:12px; padding:14px; margin-bottom:12px; background:var(--white);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; gap:8px; flex-wrap:wrap; border-bottom:1px solid var(--slate-100); padding-bottom:8px;">
            <div>
              <strong style="font-size:0.96rem;">${o.order_number}</strong>
              <div style="font-size:0.75rem; color:var(--slate-500);">Ordered on ${o.created_at || '-'}</div>
            </div>
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              <span class="badge ${statusBadge}">${String(o.status || 'placed').replace(/_/g, ' ').toUpperCase()}</span>
              <button type="button" class="btn btn-outline-green btn-sm" onclick="switchAccTab('tracking')">Track</button>
              ${canCancel ? `<button type="button" class="btn btn-danger btn-sm" onclick="cancelCustomerOrder('${o.order_number}')">Cancel</button>` : ''}
            </div>
          </div>
          <div style="font-size:0.86rem; color:var(--slate-700); font-weight:600; margin-bottom:6px;">
            ${(o.items || []).map((i) => `${i.product_name} × ${i.quantity}${i.line_total ? ` (${fmtINR(i.line_total)})` : ''}`).join(' • ')}
          </div>
          ${o.delivery_address ? `<div style="font-size:0.78rem; color:var(--slate-500); margin-bottom:8px;">📦 Deliver to: ${o.delivery_address}</div>` : ''}
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; padding-top:8px; border-top:1px dashed var(--slate-200);">
            <div style="font-size:0.84rem;">
              <strong>Total: ${fmtINR(o.total_amount)}</strong>
              <span class="badge ${isPaid ? 'badge-green' : 'badge-amber'}" style="margin-left:6px;">${o.payment_method || 'COD'} • ${String(o.payment_status || 'pending').replace(/_/g, ' ').toUpperCase()}</span>
              ${o.payment_ref ? `<span style="font-size:0.74rem; color:var(--slate-500); margin-left:6px;">Ref: ${o.payment_ref}</span>` : ''}
            </div>
            ${o.delivery_otp && o.status !== 'cancelled' && o.status !== 'delivered' ? `<div style="background:var(--green-50); border:1px dashed var(--green-600); padding:4px 10px; border-radius:8px; font-size:0.82rem; font-weight:800; color:var(--green-800);">🔐 Delivery OTP: ${o.delivery_otp}</div>` : ''}
          </div>
        </div>`;
      }).join('');
    };

    document.querySelectorAll('#order-filter-tabs button').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentFilter = btn.dataset.filter;
        document.querySelectorAll('#order-filter-tabs button').forEach((b) => {
          b.className = b.dataset.filter === currentFilter ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm';
        });
        renderOrdersList();
      });
    });
    document.getElementById('order-history-search')?.addEventListener('input', renderOrdersList);
    renderOrdersList();
  } else if (tab === 'tracking') {
    const steps = ['placed', 'preparing', 'out_for_delivery', 'delivered'];
    body.innerHTML = `<h2 style="margin-bottom:14px;">Order Tracking</h2>` + (d.orders.length === 0 ? '<p>No active orders to track.</p>' : d.orders.slice(0, 8).map((o) => {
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
    const orders = d.orders || [];
    const txByOrder = new Map((d.payment_transactions || []).map((t) => [t.order_number, t]));
    const totalSpent = orders.filter((o) => o.status !== 'cancelled').reduce((s, o) => s + Number(o.total_amount || 0), 0);
    const paidCount = orders.filter((o) => ['paid', 'bank_verified'].includes(String(o.payment_status || '').toLowerCase())).length;
    const codCount = orders.filter((o) => String(o.payment_method || '').toLowerCase().includes('cash')).length;

    body.innerHTML = `
      <h2 style="margin-bottom:14px;">Payment History (${orders.length})</h2>
      <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); gap:10px; margin-bottom:16px;">
        <div style="background:var(--green-50); border:1px solid var(--green-200); border-radius:10px; padding:10px 12px;">
          <div style="font-size:0.75rem; color:var(--slate-600);">Total Spent</div>
          <div style="font-size:1.15rem; font-weight:800; color:var(--green-800);">${fmtINR(totalSpent)}</div>
        </div>
        <div style="background:var(--slate-50); border:1px solid var(--slate-200); border-radius:10px; padding:10px 12px;">
          <div style="font-size:0.75rem; color:var(--slate-600);">Verified Paid</div>
          <div style="font-size:1.15rem; font-weight:800;">${paidCount}</div>
        </div>
        <div style="background:var(--slate-50); border:1px solid var(--slate-200); border-radius:10px; padding:10px 12px;">
          <div style="font-size:0.75rem; color:var(--slate-600);">Cash on Delivery</div>
          <div style="font-size:1.15rem; font-weight:800;">${codCount}</div>
        </div>
      </div>
      ${orders.length === 0 ? '<p>No payment records yet.</p>' : `
        <div style="overflow-x:auto;">
          <table>
            <thead><tr><th>Order ID</th><th>Reference / Txn</th><th>Method</th><th>Amount</th><th>Status</th><th>Date</th></tr></thead>
            <tbody>
              ${orders.map((o) => {
                const tx = txByOrder.get(o.order_number);
                const ref = (tx && (tx.gateway_payment_id || tx.payment_ref)) || o.payment_ref || '-';
                const isPaid = ['paid', 'bank_verified'].includes(String(o.payment_status || '').toLowerCase());
                return `
                  <tr>
                    <td><strong>${o.order_number}</strong></td>
                    <td style="font-size:0.78rem; color:var(--slate-600);">${ref}${tx && tx.vpa ? `<div>${tx.vpa}</div>` : ''}</td>
                    <td>${o.payment_method || 'COD'}</td>
                    <td><strong>${fmtINR(o.total_amount)}</strong></td>
                    <td><span class="badge ${o.status === 'cancelled' ? 'badge-red' : isPaid ? 'badge-green' : 'badge-amber'}">${String(o.payment_status || 'pending').replace(/_/g, ' ').toUpperCase()}</span></td>
                    <td style="font-size:0.78rem;">${o.created_at || '-'}</td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      `}
    `;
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

