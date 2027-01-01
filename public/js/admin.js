const adminState = {
  user: null,
  token: localStorage.getItem('aks_admin_token') || null,
  section: 'dashboard',
  scannerTab: 'single',
  categories: [],
  subcategories: [],
  suppliers: [],
  html5QrCode: null,
  cameraRunning: false,
  cameras: [],
  torchOn: false,
  bulkBatchId: null,
  bulkItems: [],
  selectedBulkIds: new Set(),
  currentLookup: null,
  formImages: [],
};

function fmtINR(val) {
  const num = Number(val || 0);
  return '₹' + num.toLocaleString('en-IN', { minimumFractionDigits: num % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 });
}

function showToast(msg, type = 'success') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function api(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (adminState.token) headers['Authorization'] = `Bearer ${adminState.token}`;
  if (!(opts.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    logout();
    throw new Error(data.error || 'Session expired');
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function can(perm) {
  if (!adminState.user) return false;
  if (adminState.user.role === 'super_admin') return true;
  const roleMap = {
    inventory_manager: ['scanner:use', 'products:view', 'products:create', 'products:edit_stock', 'products:view_cost', 'inventory:manage', 'suppliers:manage', 'dashboard:view'],
    store_manager: ['scanner:use', 'products:view', 'products:create', 'products:publish', 'products:edit_price', 'products:view_cost', 'orders:manage', 'dashboard:view'],
    staff: ['products:view', 'orders:view', 'dashboard:view'],
  };
  const perms = new Set([...(roleMap[adminState.user.role] || []), ...(adminState.user.permissions || [])]);
  return perms.has('all') || perms.has(perm);
}

let pending2FAChallenge = null;

window.togglePwVisibility = (inputId, btn) => {
  const inp = document.getElementById(inputId);
  if (!inp) return;
  const isPw = inp.type === 'password';
  inp.type = isPw ? 'text' : 'password';
  if (btn) btn.textContent = isPw ? 'Hide' : 'Show';
};

window.requestSetupOtp = async () => {
  const email = document.getElementById('setup-email').value.trim();
  const setup_secret = document.getElementById('setup-secret')?.value || '';
  const errEl = document.getElementById('setup-error');
  const infoEl = document.getElementById('setup-otp-info');
  errEl.style.display = 'none';
  try {
    const res = await fetch('/api/auth/setup/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, setup_secret }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to send OTP');
    infoEl.innerHTML = data.dev_otp
      ? `OTP Code: <strong>${data.dev_otp}</strong>${data.preview_url ? ` • <a href="${data.preview_url}" target="_blank" style="color:var(--green-800); text-decoration:underline;">Open Email Preview</a>` : ''}`
      : 'Verification OTP sent to your Gmail address.';
    infoEl.style.display = 'block';
    showToast('Verification OTP sent!');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
};

document.getElementById('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('setup-error');
  errEl.style.display = 'none';
  try {
    const res = await fetch('/api/auth/setup/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        setup_secret: document.getElementById('setup-secret')?.value || '',
        email: document.getElementById('setup-email').value.trim(),
        otp: document.getElementById('setup-otp').value.trim(),
        full_name: document.getElementById('setup-fullname').value.trim(),
        username: document.getElementById('setup-username').value.trim(),
        password: document.getElementById('setup-password').value,
        two_factor_method: document.getElementById('setup-2fa-method').value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Setup failed');
    adminState.token = data.token;
    adminState.user = data.user;
    localStorage.setItem('aks_admin_token', data.token);
    if (data.totp_setup) {
      alert(`Super Admin Created!\n\nSave your TOTP Authenticator Secret:\n${data.totp_setup.secret}\n\nURI: ${data.totp_setup.otpauth_uri}`);
    } else {
      showToast('Super Admin account created & verified!');
    }
    enterAdminShell();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
});

document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('login-error');
  errEl.style.display = 'none';
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: document.getElementById('login-username').value,
        password: document.getElementById('login-password').value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Login failed');

    if (data.requires_2fa) {
      pending2FAChallenge = data.challenge_token;
      document.getElementById('login-form').style.display = 'none';
      document.getElementById('login-2fa-form').style.display = 'flex';
      document.getElementById('login-2fa-msg').textContent = data.method === 'totp'
        ? 'Enter the 6-digit code from your Authenticator App.'
        : `Enter the 6-digit 2FA code sent to your verified Gmail.${data.dev_otp ? ` (Dev Code: ${data.dev_otp})` : ''}`;
      return;
    }

    adminState.token = data.token;
    adminState.user = data.user;
    localStorage.setItem('aks_admin_token', data.token);
    enterAdminShell();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
});

document.getElementById('login-2fa-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('login-2fa-error');
  errEl.style.display = 'none';
  try {
    const res = await fetch('/api/auth/login/verify-2fa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challenge_token: pending2FAChallenge,
        code: document.getElementById('login-2fa-code').value.trim(),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '2FA verification failed');
    adminState.token = data.token;
    adminState.user = data.user;
    localStorage.setItem('aks_admin_token', data.token);
    enterAdminShell();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
});

window.showAdminRecovery = () => {
  document.getElementById('login-form').style.display = 'none';
  document.getElementById('login-2fa-form').style.display = 'none';
  document.getElementById('admin-recovery-form').style.display = 'flex';
};

window.backToAdminLogin = () => {
  document.getElementById('admin-recovery-form').style.display = 'none';
  document.getElementById('login-2fa-form').style.display = 'none';
  document.getElementById('login-form').style.display = 'flex';
};

window.requestAdminRecoveryOtp = async () => {
  const email = document.getElementById('rec-email').value.trim();
  const info = document.getElementById('rec-otp-info');
  const errEl = document.getElementById('rec-error');
  errEl.style.display = 'none';
  try {
    const res = await fetch('/api/auth/admin/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    info.textContent = data.dev_otp ? `Recovery OTP sent (Dev Code: ${data.dev_otp})` : data.message;
    info.style.display = 'block';
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
};

document.getElementById('admin-recovery-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('rec-error');
  errEl.style.display = 'none';
  try {
    const res = await fetch('/api/auth/admin/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('rec-email').value.trim(),
        otp: document.getElementById('rec-otp').value.trim(),
        new_password: document.getElementById('rec-new-pw').value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Reset failed');
    showToast('Password reset! Sign in with your new password.');
    backToAdminLogin();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
});

function logout() {
  stopCameraScanner();
  adminState.token = null;
  adminState.user = null;
  localStorage.removeItem('aks_admin_token');
  document.getElementById('admin-shell').style.display = 'none';
  document.getElementById('setup-view').style.display = 'none';
  document.getElementById('login-view').style.display = 'flex';
  backToAdminLogin();
}

document.getElementById('logout-btn').addEventListener('click', () => {
  fetch('/api/auth/logout', { method: 'POST' });
  logout();
});

async function enterAdminShell() {
  document.getElementById('setup-view').style.display = 'none';
  document.getElementById('login-view').style.display = 'none';
  document.getElementById('admin-shell').style.display = 'flex';
  document.getElementById('admin-user-name').textContent = adminState.user.full_name;
  document.getElementById('admin-role-badge').textContent = adminState.user.role.replace('_', ' ').toUpperCase();
  const staffBtn = document.getElementById('nav-staff-btn');
  if (staffBtn) staffBtn.style.display = adminState.user.role === 'super_admin' ? 'flex' : 'none';

  try {
    const [catData, supData, brandData] = await Promise.all([
      api('/api/admin/categories'),
      api('/api/admin/suppliers'),
      api('/api/admin/brand-settings'),
    ]);
    adminState.categories = catData.categories || [];
    adminState.subcategories = catData.subcategories || [];
    adminState.suppliers = supData.suppliers || [];
    applyAdminBrand(brandData.brand);
  } catch (_) {}

  navigateTo('dashboard');
}

function applyAdminBrand(brand) {
  if (!brand) return;
  const nameEl = document.getElementById('admin-brand-name');
  const markEl = document.getElementById('admin-brand-mark');
  const imgEl = document.getElementById('admin-brand-logo-img');
  if (nameEl && brand.store_name) nameEl.textContent = brand.store_name;
  if (brand.logo_url && imgEl && markEl) {
    imgEl.src = brand.logo_url;
    imgEl.style.display = 'block';
    markEl.style.display = 'none';
  } else if (imgEl && markEl) {
    imgEl.style.display = 'none';
    markEl.style.display = 'flex';
  }
}

// Sidebar Navigation
document.querySelectorAll('.sidebar-link[data-section]').forEach((btn) => {
  btn.addEventListener('click', () => {
    navigateTo(btn.dataset.section);
  });
});

function navigateTo(section) {
  if (adminState.section === 'scanner' && section !== 'scanner') {
    stopCameraScanner();
  }
  adminState.section = section;
  document.querySelectorAll('.sidebar-link[data-section]').forEach((b) => {
    b.classList.toggle('active', b.dataset.section === section);
  });

  const titles = {
    dashboard: ['Executive Dashboard', 'Blinkit / Amazon-style store KPIs, payment analytics, top products & alerts'],
    scanner: ['Products & Inventory → Barcode Scanner', 'Camera, USB, Bluetooth, Manual & Bulk Barcode Management'],
    products: ['Products Catalog', 'Manage Draft, Active, Disabled, and Archived products'],
    inventory: ['Inventory & Low Stock Alerts', 'Stock levels, adjustments & movement audit trail'],
    suppliers: ['Suppliers & Stock Purchases', 'Record supplier invoices without auto-changing selling prices'],
    orders: ['Orders Management', 'Track customer orders & verify bank-side payments'],
    customers: ['Customers CRM', 'Registered customers, order counts & lifetime spend'],
    support: ['Customer Care & Support Desk', 'Respond to customer tickets & send instant support updates'],
    coupons: ['Coupons & Offers', 'Create and manage promotional discount codes'],
    brand: ['Brand, Logo & Customer Care Settings', 'Upload Store Logo, set Store Tagline & Support Contact'],
    payments: ['Payment & QR Code Settings', 'Configure UPI ID, Bank Name, custom QR image, and payment methods'],
    staff: ['Staff & Role Management', 'Create staff accounts with granular roles, permissions, and 2FA'],
    audit: ['Admin Audit Logs', 'Complete security & change history across all roles'],
  };
  const [title, sub] = titles[section] || ['Admin', ''];
  document.getElementById('topbar-title').textContent = title;
  document.getElementById('topbar-subtitle').textContent = sub;

  if (section === 'dashboard') renderDashboard();
  else if (section === 'scanner') renderScannerSection();
  else if (section === 'products') renderProductsSection();
  else if (section === 'inventory') renderInventorySection();
  else if (section === 'suppliers') renderSuppliersSection();
  else if (section === 'orders') renderOrdersSection();
  else if (section === 'zones') renderDeliveryZonesSection();
  else if (section === 'customers') renderCustomersSection();
  else if (section === 'support') renderSupportSection();
  else if (section === 'coupons') renderCouponsSection();
  else if (section === 'brand') renderBrandSection();
  else if (section === 'payments') renderPaymentsSection();
  else if (section === 'staff') renderStaffSection();
  else if (section === 'audit') renderAuditSection();
}

// ---------------- USB / BLUETOOTH KEYBOARD WEDGE LISTENER ----------------
let wedgeBuffer = '';
let wedgeLastTime = 0;
document.addEventListener('keydown', (e) => {
  if (!adminState.user || adminState.section !== 'scanner') return;
  const activeTag = document.activeElement?.tagName;
  const isManualInput = document.activeElement?.id === 'manual-barcode-input' || document.activeElement?.id === 'bulk-barcode-input';
  if ((activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') && !isManualInput) {
    return;
  }
  const now = Date.now();
  if (now - wedgeLastTime > 120) {
    wedgeBuffer = '';
  }
  wedgeLastTime = now;

  if (e.key === 'Enter' && wedgeBuffer.length >= 4) {
    if (!isManualInput) {
      e.preventDefault();
      const scanned = wedgeBuffer;
      wedgeBuffer = '';
      if (adminState.scannerTab === 'bulk') {
        handleBulkScan(scanned, 'usb');
      } else {
        handleSingleLookup(scanned, null, 'usb');
      }
    }
    wedgeBuffer = '';
  } else if (e.key.length === 1) {
    wedgeBuffer += e.key;
  }
});

// ---------------- 1. DASHBOARD ----------------
async function renderDashboard() {
  const el = document.getElementById('admin-content');
  el.innerHTML = '<p>Loading dashboard...</p>';
  try {
    const data = await api('/api/admin/dashboard');
    const os = data.orderStats;
    const ps = data.productStats;

    el.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Total Orders</div>
          <div class="kpi-value">${os.total_orders}</div>
          <span class="badge badge-green">${os.delivered_orders} Delivered</span>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Total Revenue</div>
          <div class="kpi-value">${fmtINR(os.total_revenue)}</div>
          <span class="badge badge-blue">Avg Order: ${fmtINR(os.avg_order_value)}</span>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Registered Customers</div>
          <div class="kpi-value">${data.customerCount || 0}</div>
          <button class="btn btn-secondary btn-sm" style="margin-top:6px;" onclick="navigateTo('customers')">View CRM</button>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Customer Care Tickets</div>
          <div class="kpi-value" style="color:${data.openTicketsCount ? 'var(--amber-500)' : 'var(--green-700)'};">${data.openTicketsCount || 0} Open</div>
          <button class="btn btn-secondary btn-sm" style="margin-top:6px;" onclick="navigateTo('support')">Open Support Desk</button>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Active Products</div>
          <div class="kpi-value">${ps.active_products} / ${ps.total_products}</div>
          <span class="badge badge-amber">${ps.draft_products} Drafts Pending</span>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Low Stock Alerts</div>
          <div class="kpi-value" style="color:${data.lowStockAlerts.length ? 'var(--red-600)' : 'var(--green-700)'};">${data.lowStockAlerts.length}</div>
          <button class="btn btn-outline-green btn-sm" style="margin-top:6px;" onclick="navigateTo('scanner')">Open Barcode Scanner</button>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(320px, 1fr)); gap:20px; margin-bottom:20px;">
        <div class="panel">
          <div class="panel-header"><h3 class="panel-title">Payment Method Breakdown</h3><button class="btn btn-secondary btn-sm" onclick="navigateTo('payments')">QR Settings</button></div>
          ${(data.paymentBreakdown || []).length === 0 ? '<p style="color:var(--slate-500);">No orders yet.</p>' : (data.paymentBreakdown || []).map((pb) => {
            const pct = os.total_revenue > 0 ? Math.round((pb.amount / os.total_revenue) * 100) : 0;
            return `
              <div style="margin-bottom:10px;">
                <div style="display:flex; justify-content:space-between; font-size:0.84rem; margin-bottom:4px;">
                  <strong>${pb.method} (${pb.count})</strong>
                  <span>${fmtINR(pb.amount)} (${pct}%)</span>
                </div>
                <div style="height:8px; background:var(--slate-100); border-radius:999px; overflow:hidden;">
                  <div style="height:100%; width:${pct}%; background:var(--green-600);"></div>
                </div>
              </div>
            `;
          }).join('')}
        </div>

        <div class="panel">
          <div class="panel-header"><h3 class="panel-title">Top Selling Products</h3><button class="btn btn-secondary btn-sm" onclick="navigateTo('products')">Catalog</button></div>
          <table>
            <thead><tr><th>Product</th><th>Price</th><th>Sold</th><th>Stock</th></tr></thead>
            <tbody>
              ${(data.topProducts || []).map((tp) => `
                <tr>
                  <td><strong>${tp.name}</strong></td>
                  <td>${fmtINR(tp.selling_price)}</td>
                  <td><span class="badge badge-green">${tp.sold_quantity}</span></td>
                  <td>${tp.available_stock}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(320px, 1fr)); gap:20px;">
        <div class="panel">
          <div class="panel-header">
            <h3 class="panel-title">Recent Orders</h3>
            <button class="btn btn-secondary btn-sm" onclick="navigateTo('orders')">View All</button>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Order ID</th><th>Customer</th><th>Amount</th><th>Status</th></tr></thead>
              <tbody>
                ${data.recentOrders.map((o) => `
                  <tr>
                    <td><strong>${o.order_number}</strong></td>
                    <td>${o.customer_name}</td>
                    <td>${fmtINR(o.total_amount)}</td>
                    <td><span class="badge badge-green">${o.status.replace(/_/g, ' ')}</span></td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>

        <div class="panel">
          <div class="panel-header">
            <h3 class="panel-title">Low Stock Alerts</h3>
            <button class="btn btn-secondary btn-sm" onclick="navigateTo('inventory')">Manage Stock</button>
          </div>
          ${data.lowStockAlerts.length === 0 ? '<p style="color:var(--slate-500);">All stock levels are healthy.</p>' : `
            <div style="display:flex; flex-direction:column; gap:10px;">
              ${data.lowStockAlerts.map((a) => `
                <div style="display:flex; align-items:center; justify-content:space-between; padding:8px 12px; border:1px solid var(--red-100); background:#fff5f5; border-radius:8px;">
                  <div style="display:flex; align-items:center; gap:10px;">
                    <img src="${a.primary_image || '/images/cat-minimart.png'}" style="width:36px; height:36px; object-fit:contain; border-radius:6px;" />
                    <div>
                      <div style="font-weight:600; font-size:0.88rem;">${a.name}</div>
                      <div style="font-size:0.76rem; color:var(--slate-500);">Min level: ${a.min_stock_level} ${a.stock_unit}</div>
                    </div>
                  </div>
                  <span class="badge badge-red">${a.available_stock} left</span>
                </div>
              `).join('')}
            </div>
          `}
        </div>
      </div>
    `;
  } catch (err) {
    el.innerHTML = `<div class="panel"><p style="color:var(--red-600);">${err.message}</p></div>`;
  }
}

// ---------------- 2. BARCODE SCANNER MODULE ----------------
function renderScannerSection() {
  if (!can('scanner:use')) {
    document.getElementById('admin-content').innerHTML = `<div class="panel"><p style="color:var(--red-600);">Access denied: Your role (${adminState.user.role}) does not have permission to use the Barcode Scanner.</p></div>`;
    return;
  }

  const el = document.getElementById('admin-content');
  el.innerHTML = `
    <div class="sub-tabs">
      <button class="sub-tab ${adminState.scannerTab === 'single' ? 'active' : ''}" onclick="switchScannerTab('single')">📷 Single Scan &amp; Register</button>
      <button class="sub-tab ${adminState.scannerTab === 'bulk' ? 'active' : ''}" onclick="switchScannerTab('bulk')">📦 Bulk Scan Products</button>
      <button class="sub-tab ${adminState.scannerTab === 'history' ? 'active' : ''}" onclick="switchScannerTab('history')">🕒 Scan History</button>
      <button class="sub-tab ${adminState.scannerTab === 'pending' ? 'active' : ''}" onclick="switchScannerTab('pending')">📝 Pending Products (Drafts)</button>
      <button class="sub-tab ${adminState.scannerTab === 'imported' ? 'active' : ''}" onclick="switchScannerTab('imported')">📥 Imported Products</button>
    </div>
    <div id="scanner-tab-body"></div>
  `;

  if (adminState.scannerTab === 'single') renderSingleScannerTab();
  else if (adminState.scannerTab === 'bulk') renderBulkScannerTab();
  else if (adminState.scannerTab === 'history') renderScanHistoryTab();
  else if (adminState.scannerTab === 'pending') renderPendingProductsTab();
  else if (adminState.scannerTab === 'imported') renderImportedProductsTab();
}

window.switchScannerTab = (tab) => {
  stopCameraScanner();
  adminState.scannerTab = tab;
  renderScannerSection();
};

function renderSingleScannerTab() {
  const body = document.getElementById('scanner-tab-body');
  body.innerHTML = `
    <div class="scanner-grid">
      <div>
        <div class="panel">
          <div class="panel-header">
            <h3 class="panel-title">Scanner Controls</h3>
            <span class="badge badge-green" id="scan-status-badge">Ready</span>
          </div>

          <div class="scanner-controls-bar">
            <button class="btn btn-primary btn-sm" id="btn-start-scanner" onclick="startCameraScanner()">▶ Start Scanner</button>
            <button class="btn btn-danger btn-sm" id="btn-stop-scanner" onclick="stopCameraScanner()" disabled>⏹ Stop Scanner</button>
            <button class="btn btn-secondary btn-sm" id="btn-torch-toggle" onclick="toggleTorch()" style="display:none;">🔦 Flashlight</button>
            <button class="btn btn-secondary btn-sm" onclick="focusUsbScanner()">⌨️ USB Scanner</button>
            <button class="btn btn-secondary btn-sm" onclick="showBluetoothGuide()">📶 Bluetooth Scanner</button>
          </div>

          <div id="camera-select-wrap" style="margin-bottom:10px; display:none;">
            <select id="camera-select" style="width:100%; padding:7px 10px; border:1px solid var(--slate-300); border-radius:8px;"></select>
          </div>

          <div class="camera-box" id="camera-preview-box">
            <div id="qr-reader" style="width:100%;"></div>
            <div id="camera-placeholder" style="text-align:center; padding:30px;">
              <div style="font-size:2.2rem; margin-bottom:8px;">📷</div>
              <p style="font-size:0.9rem;">Click <strong>Start Scanner</strong> to scan EAN-13, EAN-8, UPC-A, UPC-E, Code 128, Code 39, or Product QR codes.</p>
              <p style="font-size:0.78rem; color:#94a3b8; margin-top:6px;">Works on Android, iPhone, Tablet, Laptop &amp; Desktop.</p>
            </div>
            <div class="scan-frame-overlay"></div>
          </div>

          <div id="camera-error-box" style="display:none; margin-top:10px; padding:10px 12px; background:var(--red-100); color:#991b1b; border-radius:8px; font-size:0.84rem;"></div>

          <div style="margin-top:16px; padding-top:14px; border-top:1px solid var(--slate-200);">
            <label style="display:block; font-size:0.82rem; font-weight:700; margin-bottom:6px;">Enter Barcode Manually / USB / Bluetooth Input</label>
            <div style="display:flex; gap:8px;">
              <input type="text" id="manual-barcode-input" placeholder="e.g. 8901719110023 or 3017620422003" style="flex:1; padding:9px 12px; border:1px solid var(--slate-300); border-radius:8px;" />
              <button class="btn btn-primary" onclick="triggerManualLookup()">Lookup</button>
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:8px;">
              <span style="font-size:0.75rem; color:var(--slate-500);">Quick test:</span>
              <button type="button" class="btn btn-secondary btn-sm" onclick="handleSingleLookup('8901719110023', null, 'manual')">Existing (Parle-G)</button>
              <button type="button" class="btn btn-secondary btn-sm" onclick="handleSingleLookup('3017620422003', null, 'manual')">External (Nutella)</button>
              <button type="button" class="btn btn-secondary btn-sm" onclick="handleSingleLookup('8909999000119', null, 'manual')">Unknown Barcode</button>
            </div>
          </div>

          <div style="margin-top:14px; padding-top:14px; border-top:1px solid var(--slate-200);">
            <label style="display:block; font-size:0.82rem; font-weight:700; margin-bottom:6px;">Search Existing Product</label>
            <div style="display:flex; gap:8px;">
              <input type="search" id="scanner-existing-search" placeholder="Search by product name or brand..." style="flex:1; padding:8px 12px; border:1px solid var(--slate-300); border-radius:8px;" />
              <button class="btn btn-secondary btn-sm" onclick="searchExistingInScanner()">Search</button>
            </div>
            <div id="scanner-search-results" style="margin-top:8px;"></div>
          </div>
        </div>
      </div>

      <div id="scanner-result-pane">
        <div class="panel" style="text-align:center; padding:48px 24px; color:var(--slate-500);">
          <div style="font-size:2.5rem; margin-bottom:10px;">🏷️</div>
          <h3 style="font-size:1.05rem; color:var(--slate-800); margin-bottom:6px;">Scan or Enter a Barcode</h3>
          <p style="font-size:0.88rem;">The system will check AKS MiniMart’s internal database first, then query Open Food Facts, and automatically open the product registration form.</p>
        </div>
      </div>
    </div>
  `;

  document.getElementById('manual-barcode-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      triggerManualLookup();
    }
  });
}

window.focusUsbScanner = () => {
  const inp = document.getElementById('manual-barcode-input');
  if (inp) inp.focus();
  showToast('USB HID Scanner mode active. Scan any barcode now.');
};

window.showBluetoothGuide = () => {
  showToast('Pair your Bluetooth scanner in HID Keyboard mode in OS Settings, then scan directly into this page.');
};

window.startCameraScanner = async () => {
  const errBox = document.getElementById('camera-error-box');
  errBox.style.display = 'none';

  if (!window.Html5Qrcode) {
    errBox.textContent = 'Camera barcode library not loaded. Use Manual/USB input instead.';
    errBox.style.display = 'block';
    return;
  }

  try {
    const cameras = await Html5Qrcode.getCameras();
    if (!cameras || cameras.length === 0) {
      throw new Error('No camera detected on this device.');
    }
    adminState.cameras = cameras;
    const selWrap = document.getElementById('camera-select-wrap');
    const sel = document.getElementById('camera-select');
    sel.innerHTML = cameras.map((c, i) => `<option value="${c.id}">${c.label || 'Camera ' + (i + 1)}</option>`).join('');
    // Prefer back camera on mobile
    const backCam = cameras.find((c) => /back|rear|environment/i.test(c.label));
    if (backCam) sel.value = backCam.id;
    selWrap.style.display = cameras.length > 1 ? 'block' : 'none';

    document.getElementById('camera-placeholder').style.display = 'none';
    adminState.html5QrCode = new Html5Qrcode('qr-reader');

    const config = {
      fps: 10,
      qrbox: { width: 250, height: 150 },
      formatsToSupport: [
        Html5QrcodeSupportedFormats.EAN_13,
        Html5QrcodeSupportedFormats.EAN_8,
        Html5QrcodeSupportedFormats.UPC_A,
        Html5QrcodeSupportedFormats.UPC_E,
        Html5QrcodeSupportedFormats.CODE_128,
        Html5QrcodeSupportedFormats.CODE_39,
        Html5QrcodeSupportedFormats.QR_CODE,
      ],
    };

    await adminState.html5QrCode.start(
      sel.value,
      config,
      (decodedText, decodedResult) => {
        const fmt = decodedResult?.result?.format?.formatName || null;
        stopCameraScanner();
        if (adminState.scannerTab === 'bulk') {
          handleBulkScan(decodedText, 'camera');
        } else {
          handleSingleLookup(decodedText, fmt, 'camera');
        }
      },
      () => {}
    );

    adminState.cameraRunning = true;
    document.getElementById('btn-start-scanner').disabled = true;
    document.getElementById('btn-stop-scanner').disabled = false;
    document.getElementById('scan-status-badge').textContent = 'Scanning...';

    // Show torch button if supported
    try {
      const caps = adminState.html5QrCode.getRunningTrackCameraCapabilities();
      if (caps && caps.torchFeature && caps.torchFeature().isSupported()) {
        document.getElementById('btn-torch-toggle').style.display = 'inline-flex';
      }
    } catch (_) {}
  } catch (err) {
    const msg = String(err?.message || err);
    errBox.innerHTML = `<strong>Camera Unavailable / Permission Denied:</strong> ${msg}. You can still enter barcodes manually or use a USB/Bluetooth scanner.`;
    errBox.style.display = 'block';
    document.getElementById('camera-placeholder').style.display = 'block';
  }
};

window.stopCameraScanner = async () => {
  if (adminState.html5QrCode && adminState.cameraRunning) {
    try {
      await adminState.html5QrCode.stop();
      adminState.html5QrCode.clear();
    } catch (_) {}
  }
  adminState.cameraRunning = false;
  adminState.torchOn = false;
  const startBtn = document.getElementById('btn-start-scanner');
  const stopBtn = document.getElementById('btn-stop-scanner');
  const torchBtn = document.getElementById('btn-torch-toggle');
  const badge = document.getElementById('scan-status-badge');
  const placeholder = document.getElementById('camera-placeholder');
  if (startBtn) startBtn.disabled = false;
  if (stopBtn) stopBtn.disabled = true;
  if (torchBtn) torchBtn.style.display = 'none';
  if (badge) badge.textContent = 'Ready';
  if (placeholder) placeholder.style.display = 'block';
};

window.toggleTorch = async () => {
  if (!adminState.html5QrCode || !adminState.cameraRunning) return;
  try {
    adminState.torchOn = !adminState.torchOn;
    await adminState.html5QrCode.applyVideoConstraints({ advanced: [{ torch: adminState.torchOn }] });
  } catch (_) {
    showToast('Flashlight not supported on this camera.', 'warning');
  }
};

window.triggerManualLookup = () => {
  const val = document.getElementById('manual-barcode-input').value.trim();
  if (!val) return showToast('Enter a barcode first.', 'warning');
  handleSingleLookup(val, null, 'manual');
};

window.handleSingleLookup = async (barcode, format = null, scanMode = 'manual') => {
  const pane = document.getElementById('scanner-result-pane');
  pane.innerHTML = `<div class="panel"><p>Looking up barcode <strong>${barcode}</strong> in AKS MiniMart &amp; Open Food Facts...</p></div>`;

  try {
    const res = await api('/api/admin/scanner/lookup', {
      method: 'POST',
      body: JSON.stringify({ barcode, format, scan_mode: scanMode }),
    });

    if (!res.valid) {
      pane.innerHTML = `
        <div class="panel" style="border-color:var(--red-600);">
          <h3 style="color:var(--red-600); margin-bottom:6px;">Invalid Barcode</h3>
          <p style="font-size:0.9rem;">${res.error}</p>
        </div>
      `;
      return;
    }

    adminState.currentLookup = res;

    if (res.duplicate && res.existing_product) {
      renderDuplicateProductCard(res.existing_product, res.barcode);
      return;
    }

    // Open automatic product registration form
    const r = res.retrieved || { barcode: res.barcode };
    adminState.formImages = r.image_url ? [{ image_url: r.image_url, is_primary: 1 }] : [];
    renderProductForm({
      mode: 'create',
      barcode: res.barcode,
      data_source: res.source,
      field_sources: res.field_sources || {},
      warning: res.warning || (!res.found ? 'Product not found in external databases. Please enter missing details manually.' : null),
      product: {
        name: r.name || '',
        brand: r.brand || '',
        primary_barcode: res.barcode,
        description: r.description || '',
        weight: r.weight || '',
        weight_unit: r.weight_unit || 'g',
        packaging_type: r.packaging_type || '',
        manufacturer: r.manufacturer || '',
        ingredients: r.ingredients || '',
        category_name: r.category_suggestion || 'Mini Mart',
        purchase_price: '',
        selling_price: '',
        mrp: '',
        available_stock: 10,
        min_stock_level: 10,
        stock_unit: 'Packet',
        status: 'active',
      },
    });
  } catch (err) {
    pane.innerHTML = `<div class="panel"><p style="color:var(--red-600);">${err.message}</p></div>`;
  }
};

function renderDuplicateProductCard(ep, scannedBarcode) {
  const pane = document.getElementById('scanner-result-pane');
  const canViewCost = can('products:view_cost') && ep.purchase_price !== undefined;

  pane.innerHTML = `
    <div class="panel" style="border:2px solid var(--amber-500);">
      <div class="panel-header">
        <div>
          <span class="badge badge-amber">Duplicate Barcode Detected</span>
          <h3 class="panel-title" style="margin-top:6px;">Product Already Exists in AKS MiniMart</h3>
        </div>
        <span class="badge badge-slate">${scannedBarcode}</span>
      </div>

      <div style="display:flex; gap:16px; align-items:center; flex-wrap:wrap; padding:12px; background:var(--slate-100); border-radius:10px; margin-bottom:16px;">
        <img src="${ep.primary_image || '/images/cat-minimart.png'}" alt="${ep.name}" style="width:84px; height:84px; object-fit:contain; background:var(--white); border-radius:8px; padding:4px;" />
        <div style="flex:1;">
          <div style="font-size:1.08rem; font-weight:700;">${ep.name}</div>
          <div style="font-size:0.84rem; color:var(--slate-600);">${ep.brand || ''} • ${ep.category_name || 'Uncategorized'}</div>
          <div style="display:flex; gap:14px; flex-wrap:wrap; margin-top:8px; font-size:0.86rem;">
            <span>Selling Price: <strong>${fmtINR(ep.selling_price)}</strong></span>
            ${canViewCost ? `<span>Purchase Price: <strong>${fmtINR(ep.purchase_price)}</strong></span>` : ''}
            <span>Available Stock: <strong>${ep.available_stock} ${ep.stock_unit || ''}</strong></span>
            <span>Status: <span class="badge badge-${ep.status === 'active' ? 'green' : 'amber'}">${ep.status}</span></span>
          </div>
        </div>
      </div>

      <p style="font-size:0.84rem; color:var(--slate-600); margin-bottom:14px;">
        Duplicate products are prevented automatically. Choose an action below:
      </p>

      <div style="display:flex; flex-wrap:wrap; gap:8px;">
        <button class="btn btn-primary btn-sm" onclick="editProductInScanner(${ep.id})">✏️ Update Existing Product</button>
        <button class="btn btn-outline-green btn-sm" onclick="quickStockUpdate(${ep.id}, ${ep.available_stock})">📦 Update Stock</button>
        <button class="btn btn-outline-green btn-sm" onclick="editProductInScanner(${ep.id})">💰 Update Prices</button>
        <a href="/" target="_blank" class="btn btn-secondary btn-sm">👁️ View Product</a>
        <button class="btn btn-secondary btn-sm" onclick="resetScannerPane()">Cancel</button>
      </div>
    </div>
  `;
}

window.resetScannerPane = () => {
  document.getElementById('scanner-result-pane').innerHTML = `
    <div class="panel" style="text-align:center; padding:48px 24px; color:var(--slate-500);">
      <p>Ready for next scan.</p>
    </div>
  `;
};

window.quickStockUpdate = async (productId, currentStock) => {
  const val = prompt(`Enter new available stock quantity (current: ${currentStock}):`, currentStock);
  if (val === null) return;
  try {
    await api(`/api/admin/inventory/${productId}/adjust`, {
      method: 'POST',
      body: JSON.stringify({ available_stock: parseInt(val, 10), notes: 'Updated from Duplicate Barcode Scanner' }),
    });
    showToast('Stock updated and synced to website!');
    handleSingleLookup(adminState.currentLookup.barcode, null, 'manual');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.editProductInScanner = async (productId) => {
  try {
    const data = await api(`/api/admin/products/${productId}`);
    const p = data.product;
    adminState.formImages = (p.images || []).map((img) => ({ image_url: img.image_url, is_primary: img.is_primary }));
    renderProductForm({
      mode: 'edit',
      productId: p.id,
      barcode: p.primary_barcode,
      data_source: p.data_source,
      field_sources: JSON.parse(p.field_sources || '{}'),
      product: p,
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.searchExistingInScanner = async () => {
  const q = document.getElementById('scanner-existing-search').value.trim();
  const resEl = document.getElementById('scanner-search-results');
  if (!q) return;
  const data = await api(`/api/admin/products?search=${encodeURIComponent(q)}`);
  if (!data.products.length) {
    resEl.innerHTML = '<small style="color:var(--slate-500);">No matching products.</small>';
    return;
  }
  resEl.innerHTML = data.products.slice(0, 5).map((p) => `
    <div style="display:flex; justify-content:space-between; align-items:center; padding:6px 8px; border-bottom:1px solid var(--slate-200); font-size:0.82rem;">
      <span><strong>${p.name}</strong> (${p.primary_barcode || 'No barcode'}) • ${fmtINR(p.selling_price)}</span>
      <button class="btn btn-secondary btn-sm" onclick="editProductInScanner(${p.id})">Edit</button>
    </div>
  `).join('');
};

function renderProductForm({ mode, productId, barcode, data_source, field_sources = {}, warning = null, product }) {
  const pane = document.getElementById('scanner-result-pane');
  const matchedCat = adminState.categories.find((c) => c.id === product.category_id || c.name === product.category_name);
  const catId = matchedCat ? matchedCat.id : (adminState.categories[1]?.id || adminState.categories[0]?.id || '');

  const srcBadge = (field) => {
    const s = field_sources[field];
    if (s === 'open_food_facts') return `<span class="source-tag source-fetched">Fetched</span>`;
    if (mode === 'create') return `<span class="source-tag source-manual">Manual</span>`;
    return '';
  };

  pane.innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <div>
          <h3 class="panel-title">${mode === 'edit' ? 'Edit Existing Product' : 'Automatic Product Registration Form'}</h3>
          <span style="font-size:0.78rem; color:var(--slate-500);">Source: <strong>${data_source || 'manual'}</strong> • Barcode: <strong>${barcode || 'N/A'}</strong></span>
        </div>
        <span class="badge badge-${mode === 'edit' ? 'blue' : 'green'}">${mode === 'edit' ? 'Update Mode' : 'New Product'}</span>
      </div>

      ${warning ? `<div style="background:var(--amber-100); color:#92400e; padding:10px 12px; border-radius:8px; font-size:0.84rem; margin-bottom:14px;">⚠️ ${warning}</div>` : ''}

      <form id="product-reg-form" style="display:flex; flex-direction:column; gap:16px;">
        <!-- Product Information -->
        <div>
          <h4 style="font-size:0.9rem; font-weight:700; margin-bottom:10px; color:var(--green-800);">1. Product Information</h4>
          <div class="form-grid">
            <div class="form-field">
              <label>Product Name * ${srcBadge('name')}</label>
              <input type="text" id="pf-name" required value="${product.name || ''}" placeholder="e.g. Parle-G Biscuits" />
            </div>
            <div class="form-field">
              <label>Brand ${srcBadge('brand')}</label>
              <input type="text" id="pf-brand" value="${product.brand || ''}" placeholder="e.g. Parle" />
            </div>
            <div class="form-field">
              <label>Barcode</label>
              <input type="text" id="pf-barcode" value="${barcode || product.primary_barcode || ''}" ${mode === 'edit' ? 'readonly' : ''} />
            </div>
            <div class="form-field">
              <label>Category *</label>
              <select id="pf-category">
                ${adminState.categories.map((c) => `<option value="${c.id}" ${c.id == catId ? 'selected' : ''}>${c.name}</option>`).join('')}
              </select>
            </div>
            <div class="form-field">
              <label>Weight / Size ${srcBadge('weight')}</label>
              <input type="number" step="0.01" id="pf-weight" value="${product.weight || ''}" placeholder="e.g. 200" />
            </div>
            <div class="form-field">
              <label>Weight Unit</label>
              <select id="pf-weight-unit">
                ${['g', 'kg', 'ml', 'L', 'Piece', 'Packet'].map((u) => `<option value="${u}" ${product.weight_unit === u ? 'selected' : ''}>${u}</option>`).join('')}
              </select>
            </div>
            <div class="form-field">
              <label>Manufacturer ${srcBadge('manufacturer')}</label>
              <input type="text" id="pf-manufacturer" value="${product.manufacturer || ''}" />
            </div>
            <div class="form-field">
              <label>Packaging Type ${srcBadge('packaging_type')}</label>
              <input type="text" id="pf-packaging" value="${product.packaging_type || ''}" placeholder="Packet, Bottle, Box..." />
            </div>
          </div>
          <div class="form-grid" style="margin-top:10px;">
            <div class="form-field">
              <label>Description ${srcBadge('description')}</label>
              <textarea id="pf-description" rows="2">${product.description || ''}</textarea>
            </div>
            <div class="form-field">
              <label>Ingredients ${srcBadge('ingredients')}</label>
              <textarea id="pf-ingredients" rows="2">${product.ingredients || ''}</textarea>
            </div>
          </div>
        </div>

        <!-- Product Image Management -->
        <div>
          <h4 style="font-size:0.9rem; font-weight:700; margin-bottom:10px; color:var(--green-800);">2. Product Image Management</h4>
          <div id="pf-images-preview" style="display:flex; gap:10px; flex-wrap:wrap; margin-bottom:10px;"></div>
          <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
            <input type="file" id="pf-image-upload" accept="image/png,image/jpeg,image/webp" style="font-size:0.82rem;" />
            <button type="button" class="btn btn-secondary btn-sm" onclick="uploadProductImage()">⬆️ Upload &amp; Compress Image</button>
          </div>
        </div>

        <!-- Pricing Information (₹) -->
        <div>
          <h4 style="font-size:0.9rem; font-weight:700; margin-bottom:10px; color:var(--green-800);">3. Pricing &amp; Gross Profit (₹)</h4>
          <div class="form-grid">
            <div class="form-field">
              <label>Purchase Price (₹) *</label>
              <input type="number" step="0.01" min="0" id="pf-purchase-price" value="${product.purchase_price ?? ''}" required oninput="recalcProfit()" />
            </div>
            <div class="form-field">
              <label>Selling Price (₹) *</label>
              <input type="number" step="0.01" min="0" id="pf-selling-price" value="${product.selling_price ?? ''}" required oninput="recalcProfit()" />
            </div>
            <div class="form-field">
              <label>MRP (₹)</label>
              <input type="number" step="0.01" min="0" id="pf-mrp" value="${product.mrp ?? ''}" />
            </div>
            <div class="form-field">
              <label>GST / Tax (%)</label>
              <input type="number" step="0.1" min="0" id="pf-tax" value="${product.tax_rate ?? 0}" />
            </div>
          </div>
          <div id="pf-profit-box" style="margin-top:8px; padding:10px 12px; background:var(--green-50); border:1px solid var(--green-100); border-radius:8px; font-size:0.86rem;">
            Gross Profit per Unit: <strong id="pf-profit-unit">₹0.00</strong> • Gross Margin: <strong id="pf-profit-pct">0%</strong>
            <span style="color:var(--slate-500); font-size:0.76rem; margin-left:6px;">(Gross profit before operating expenses)</span>
          </div>
        </div>

        <!-- Stock Information -->
        <div>
          <h4 style="font-size:0.9rem; font-weight:700; margin-bottom:10px; color:var(--green-800);">4. Stock &amp; Inventory</h4>
          <div class="form-grid">
            <div class="form-field">
              <label>Available / Initial Stock *</label>
              <input type="number" min="0" id="pf-stock" value="${product.available_stock ?? 10}" required />
            </div>
            <div class="form-field">
              <label>Minimum Stock Alert Level</label>
              <input type="number" min="0" id="pf-min-stock" value="${product.min_stock_level ?? 10}" />
            </div>
            <div class="form-field">
              <label>Stock Unit</label>
              <select id="pf-stock-unit">
                ${['Piece', 'Packet', 'Box', 'Bottle', 'Kilogram', 'Gram', 'Litre', 'Millilitre'].map((u) => `<option value="${u}" ${product.stock_unit === u ? 'selected' : ''}>${u}</option>`).join('')}
              </select>
            </div>
            <div class="form-field">
              <label>Storage Location</label>
              <input type="text" id="pf-location" value="${product.storage_location || ''}" placeholder="e.g. Aisle 2 Shelf 4" />
            </div>
            <div class="form-field">
              <label>Supplier</label>
              <select id="pf-supplier">
                <option value="">-- Select Supplier --</option>
                ${adminState.suppliers.map((s) => `<option value="${s.id}" ${product.supplier_id == s.id ? 'selected' : ''}>${s.name}</option>`).join('')}
              </select>
            </div>
          </div>
        </div>

        <!-- Actions -->
        <div style="display:flex; flex-wrap:wrap; gap:10px; padding-top:10px; border-top:1px solid var(--slate-200);">
          <button type="button" class="btn btn-secondary" onclick="submitProductForm('${mode}', ${productId || 'null'}, 'draft')">Save as Draft</button>
          ${can('products:publish') ? `
            <button type="button" class="btn btn-primary" onclick="submitProductForm('${mode}', ${productId || 'null'}, 'active')">
              ${mode === 'edit' ? 'Update & Publish' : 'Save & Publish'}
            </button>
          ` : ''}
          ${mode === 'edit' && can('products:publish') ? `
            <button type="button" class="btn btn-danger btn-sm" onclick="changeProductStatus(${productId}, 'disabled')">Disable Product</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="changeProductStatus(${productId}, 'archived')">Archive Product</button>
          ` : ''}
        </div>
      </form>
    </div>
  `;

  renderFormImages();
  recalcProfit();
}

function renderFormImages() {
  const box = document.getElementById('pf-images-preview');
  if (!box) return;
  if (adminState.formImages.length === 0) {
    box.innerHTML = `<span style="font-size:0.82rem; color:var(--slate-500);">No product image attached yet. Upload one below.</span>`;
    return;
  }
  box.innerHTML = adminState.formImages.map((img, idx) => `
    <div style="position:relative; border:1px solid var(--slate-200); border-radius:8px; padding:6px; background:var(--white);">
      <img src="${img.image_url}" style="width:76px; height:76px; object-fit:contain;" onerror="this.src='/images/cat-minimart.png'" />
      <button type="button" onclick="removeFormImage(${idx})" style="position:absolute; top:-6px; right:-6px; background:var(--red-600); color:#fff; width:20px; height:20px; border-radius:999px; font-size:0.7rem;">✕</button>
    </div>
  `).join('');
}

window.removeFormImage = (idx) => {
  adminState.formImages.splice(idx, 1);
  renderFormImages();
};

window.uploadProductImage = async () => {
  const fileInput = document.getElementById('pf-image-upload');
  if (!fileInput.files || !fileInput.files[0]) {
    return showToast('Choose an image file first.', 'warning');
  }
  const fd = new FormData();
  fd.append('image', fileInput.files[0]);
  try {
    const data = await api('/api/admin/products/upload-image', { method: 'POST', body: fd });
    adminState.formImages.push({ image_url: data.image_url, is_primary: adminState.formImages.length === 0 ? 1 : 0 });
    renderFormImages();
    fileInput.value = '';
    showToast('Image uploaded and compressed!');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.recalcProfit = () => {
  const buy = parseFloat(document.getElementById('pf-purchase-price')?.value);
  const sell = parseFloat(document.getElementById('pf-selling-price')?.value);
  const unitEl = document.getElementById('pf-profit-unit');
  const pctEl = document.getElementById('pf-profit-pct');
  if (!unitEl || !pctEl) return;

  if (Number.isFinite(buy) && Number.isFinite(sell) && sell > 0) {
    const profit = sell - buy;
    const margin = (profit / sell) * 100;
    unitEl.textContent = fmtINR(profit);
    unitEl.style.color = profit >= 0 ? 'var(--green-800)' : 'var(--red-600)';
    pctEl.textContent = margin.toFixed(1) + '%';
  } else {
    unitEl.textContent = '₹0.00';
    pctEl.textContent = '0%';
  }
};

window.submitProductForm = async (mode, productId, status) => {
  const payload = {
    name: document.getElementById('pf-name').value.trim(),
    brand: document.getElementById('pf-brand').value.trim(),
    barcode: document.getElementById('pf-barcode').value.trim(),
    category_id: document.getElementById('pf-category').value || null,
    weight: document.getElementById('pf-weight').value || null,
    weight_unit: document.getElementById('pf-weight-unit').value,
    manufacturer: document.getElementById('pf-manufacturer').value.trim(),
    packaging_type: document.getElementById('pf-packaging').value.trim(),
    description: document.getElementById('pf-description').value.trim(),
    ingredients: document.getElementById('pf-ingredients').value.trim(),
    purchase_price: document.getElementById('pf-purchase-price').value || 0,
    selling_price: document.getElementById('pf-selling-price').value || 0,
    mrp: document.getElementById('pf-mrp').value || null,
    tax_rate: document.getElementById('pf-tax').value || 0,
    initial_stock: document.getElementById('pf-stock').value || 0,
    available_stock: document.getElementById('pf-stock').value || 0,
    min_stock_level: document.getElementById('pf-min-stock').value || 10,
    stock_unit: document.getElementById('pf-stock-unit').value,
    storage_location: document.getElementById('pf-location').value.trim(),
    supplier_id: document.getElementById('pf-supplier').value || null,
    images: adminState.formImages,
    status,
    data_source: adminState.currentLookup?.source || 'manual',
    field_sources: adminState.currentLookup?.field_sources || {},
  };

  try {
    if (mode === 'edit' && productId) {
      await api(`/api/admin/products/${productId}`, { method: 'PUT', body: JSON.stringify(payload) });
      showToast(`Product updated (${status}) and synced to website!`);
    } else {
      await api('/api/admin/products', { method: 'POST', body: JSON.stringify(payload) });
      showToast(`Product saved as ${status}!`);
    }
    resetScannerPane();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.changeProductStatus = async (productId, status) => {
  try {
    await api(`/api/admin/products/${productId}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
    showToast(`Product marked as ${status}.`);
    if (adminState.section === 'products') renderProductsSection();
    else resetScannerPane();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ---------------- BULK SCANNER TAB ----------------
async function renderBulkScannerTab() {
  const body = document.getElementById('scanner-tab-body');
  body.innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <div>
          <h3 class="panel-title">Bulk Barcode Scanning</h3>
          <span style="font-size:0.8rem; color:var(--slate-500);">Scan multiple products continuously, verify prices &amp; stock, then save or publish selected rows.</span>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn btn-secondary btn-sm" onclick="exportBulkCsv()">⬇️ Export CSV</button>
          <label class="btn btn-secondary btn-sm" style="margin:0;">
            ⬆️ Import CSV
            <input type="file" accept=".csv" style="display:none;" onchange="importBulkCsv(this)" />
          </label>
        </div>
      </div>

      <div style="display:flex; gap:8px; margin-bottom:14px; flex-wrap:wrap;">
        <input type="text" id="bulk-barcode-input" placeholder="Scan or type barcode & press Enter..." style="flex:1; min-width:220px; padding:9px 12px; border:1px solid var(--slate-300); border-radius:8px;" />
        <button class="btn btn-primary" onclick="triggerBulkManual()">+ Add to Bulk List</button>
      </div>

      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
        <button class="btn btn-secondary btn-sm" onclick="bulkSelectAll(true)">Select All</button>
        <button class="btn btn-secondary btn-sm" onclick="bulkSelectAll(false)">Deselect All</button>
        <button class="btn btn-danger btn-sm" onclick="bulkRemoveSelected()">Remove Selected</button>
        <button class="btn btn-outline-green btn-sm" onclick="bulkSaveSelected(false)">Save Selected (Draft)</button>
        ${can('products:publish') ? `<button class="btn btn-primary btn-sm" onclick="bulkSaveSelected(true)">Publish Selected</button>` : ''}
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Sel</th><th>Barcode</th><th>Product Name</th><th>Brand</th><th>Image</th>
              <th>Weight</th><th>Purchase (₹)</th><th>Selling (₹)</th><th>Stock</th><th>Category</th><th>Status</th><th>Action</th>
            </tr>
          </thead>
          <tbody id="bulk-table-body">
            <tr><td colspan="12" style="text-align:center; color:var(--slate-500);">No items scanned in this batch yet.</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById('bulk-barcode-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      triggerBulkManual();
    }
  });

  if (adminState.bulkBatchId) {
    const data = await api(`/api/admin/scanner/imported?batch_id=${adminState.bulkBatchId}`);
    adminState.bulkItems = data.items || [];
    renderBulkTable();
  }
}

window.triggerBulkManual = () => {
  const inp = document.getElementById('bulk-barcode-input');
  const val = inp.value.trim();
  if (!val) return;
  inp.value = '';
  handleBulkScan(val, 'bulk');
};

window.handleBulkScan = async (barcode, mode = 'bulk') => {
  try {
    const res = await api('/api/admin/scanner/bulk/scan', {
      method: 'POST',
      body: JSON.stringify({ batch_id: adminState.bulkBatchId, barcode, scan_mode: mode }),
    });
    adminState.bulkBatchId = res.batch_id;
    if (res.already_in_batch) {
      showToast(res.message, 'warning');
      return;
    }
    adminState.bulkItems.unshift(res.item);
    adminState.selectedBulkIds.add(res.item.id);
    renderBulkTable();
    showToast(`Added ${barcode} to bulk list.`);
  } catch (err) {
    showToast(err.message, 'error');
  }
};

function renderBulkTable() {
  const tbody = document.getElementById('bulk-table-body');
  if (!tbody) return;
  if (!adminState.bulkItems.length) {
    tbody.innerHTML = '<tr><td colspan="12" style="text-align:center; color:var(--slate-500);">No items in batch.</td></tr>';
    return;
  }

  tbody.innerHTML = adminState.bulkItems.map((it) => {
    const d = JSON.parse(it.raw_data || '{}');
    const checked = adminState.selectedBulkIds.has(it.id) ? 'checked' : '';
    const badgeColor = it.item_status === 'duplicate' ? 'amber' : it.item_status === 'unrecognised' ? 'red' : it.item_status === 'published' ? 'green' : 'blue';
    return `
      <tr>
        <td><input type="checkbox" ${checked} onchange="toggleBulkSelect(${it.id}, this.checked)" /></td>
        <td><code>${it.barcode}</code></td>
        <td><input type="text" value="${d.name || ''}" style="width:140px; padding:4px;" onchange="updateBulkField(${it.id}, 'name', this.value)" /></td>
        <td><input type="text" value="${d.brand || ''}" style="width:90px; padding:4px;" onchange="updateBulkField(${it.id}, 'brand', this.value)" /></td>
        <td><img src="${d.image_url || '/images/cat-minimart.png'}" style="width:32px; height:32px; object-fit:contain;" /></td>
        <td><input type="text" value="${d.weight || ''}" style="width:55px; padding:4px;" onchange="updateBulkField(${it.id}, 'weight', this.value)" /></td>
        <td><input type="number" value="${d.purchase_price ?? ''}" style="width:70px; padding:4px;" onchange="updateBulkField(${it.id}, 'purchase_price', this.value)" /></td>
        <td><input type="number" value="${d.selling_price ?? ''}" style="width:70px; padding:4px;" onchange="updateBulkField(${it.id}, 'selling_price', this.value)" /></td>
        <td><input type="number" value="${d.stock ?? 10}" style="width:60px; padding:4px;" onchange="updateBulkField(${it.id}, 'stock', this.value)" /></td>
        <td>
          <select style="padding:4px;" onchange="updateBulkField(${it.id}, 'category_name', this.value)">
            ${adminState.categories.map((c) => `<option value="${c.name}" ${d.category_name === c.name ? 'selected' : ''}>${c.name}</option>`).join('')}
          </select>
        </td>
        <td><span class="badge badge-${badgeColor}">${it.item_status}</span></td>
        <td><button class="btn btn-danger btn-sm" onclick="removeBulkItem(${it.id})">✕</button></td>
      </tr>
    `;
  }).join('');
}

window.toggleBulkSelect = (id, checked) => {
  if (checked) adminState.selectedBulkIds.add(id);
  else adminState.selectedBulkIds.delete(id);
};

window.bulkSelectAll = (flag) => {
  adminState.selectedBulkIds.clear();
  if (flag) adminState.bulkItems.forEach((i) => adminState.selectedBulkIds.add(i.id));
  renderBulkTable();
};

window.updateBulkField = async (id, field, value) => {
  await api(`/api/admin/scanner/bulk/items/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ raw_data: { [field]: value } }),
  });
  const item = adminState.bulkItems.find((i) => i.id === id);
  if (item) {
    const d = JSON.parse(item.raw_data || '{}');
    d[field] = value;
    item.raw_data = JSON.stringify(d);
  }
};

window.removeBulkItem = async (id) => {
  await api(`/api/admin/scanner/bulk/items/${id}`, { method: 'PATCH', body: JSON.stringify({ remove: true }) });
  adminState.bulkItems = adminState.bulkItems.filter((i) => i.id !== id);
  adminState.selectedBulkIds.delete(id);
  renderBulkTable();
};

window.bulkRemoveSelected = async () => {
  for (const id of [...adminState.selectedBulkIds]) {
    await removeBulkItem(id);
  }
};

window.bulkSaveSelected = async (publish) => {
  const ids = [...adminState.selectedBulkIds];
  if (!ids.length) return showToast('Select at least one row.', 'warning');
  try {
    const res = await api('/api/admin/scanner/bulk/save', {
      method: 'POST',
      body: JSON.stringify({ item_ids: ids, publish }),
    });
    showToast(`Saved ${res.saved.length} product(s). ${res.errors.length ? res.errors.length + ' skipped.' : ''}`, res.errors.length ? 'warning' : 'success');
    const data = await api(`/api/admin/scanner/imported?batch_id=${adminState.bulkBatchId}`);
    adminState.bulkItems = data.items || [];
    renderBulkTable();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.exportBulkCsv = () => {
  if (!adminState.bulkItems.length) return showToast('Nothing to export.', 'warning');
  const header = 'barcode,name,brand,weight,purchase_price,selling_price,stock,category_name,status\n';
  const rows = adminState.bulkItems.map((it) => {
    const d = JSON.parse(it.raw_data || '{}');
    return [it.barcode, d.name || '', d.brand || '', d.weight || '', d.purchase_price || '', d.selling_price || '', d.stock || 0, d.category_name || '', it.item_status]
      .map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',');
  }).join('\n');
  const blob = new Blob([header + rows], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `aks-bulk-scan-${Date.now()}.csv`;
  a.click();
};

window.importBulkCsv = async (input) => {
  const file = input.files?.[0];
  if (!file) return;
  const text = await file.text();
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const headers = lines[0].split(',').map((h) => h.replace(/"/g, '').trim());
  const rows = lines.slice(1).map((line) => {
    const vals = line.split(',').map((v) => v.replace(/^"|"$/g, '').trim());
    const obj = {};
    headers.forEach((h, idx) => (obj[h] = vals[idx] || ''));
    return obj;
  });
  const res = await api('/api/admin/scanner/bulk/import-csv', { method: 'POST', body: JSON.stringify({ rows }) });
  adminState.bulkBatchId = res.batch_id;
  adminState.bulkItems = res.items || [];
  adminState.selectedBulkIds = new Set(adminState.bulkItems.map((i) => i.id));
  renderBulkTable();
  showToast(`Imported ${adminState.bulkItems.length} CSV rows.`);
};

// ---------------- HISTORY / PENDING / IMPORTED TABS ----------------
async function renderScanHistoryTab() {
  const data = await api('/api/admin/scanner/history');
  document.getElementById('scanner-tab-body').innerHTML = `
    <div class="panel">
      <h3 class="panel-title" style="margin-bottom:12px;">Recent Barcode Scans</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Time</th><th>Barcode</th><th>Format</th><th>Mode</th><th>Result</th><th>Product</th><th>User</th></tr></thead>
          <tbody>
            ${data.history.map((h) => `
              <tr>
                <td>${h.created_at}</td>
                <td><code>${h.barcode}</code></td>
                <td>${h.barcode_format || '-'}</td>
                <td>${h.scan_mode}</td>
                <td><span class="badge badge-${h.scan_result === 'found_internal' ? 'green' : h.scan_result === 'found_external' ? 'blue' : 'amber'}">${h.scan_result}</span></td>
                <td>${h.product_name || '-'}</td>
                <td>${h.scanned_by_username || '-'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

async function renderPendingProductsTab() {
  const data = await api('/api/admin/scanner/pending');
  document.getElementById('scanner-tab-body').innerHTML = `
    <div class="panel">
      <h3 class="panel-title" style="margin-bottom:12px;">Pending Draft Products</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Name</th><th>Barcode</th><th>Category</th><th>Selling Price</th><th>Stock</th><th>Actions</th></tr></thead>
          <tbody>
            ${data.pending_products.length === 0 ? '<tr><td colspan="6">No pending draft products.</td></tr>' : data.pending_products.map((p) => `
              <tr>
                <td><strong>${p.name}</strong></td>
                <td><code>${p.primary_barcode || '-'}</code></td>
                <td>${p.category_name || '-'}</td>
                <td>${fmtINR(p.selling_price)}</td>
                <td>${p.available_stock} ${p.stock_unit}</td>
                <td>
                  <button class="btn btn-secondary btn-sm" onclick="switchScannerTab('single'); setTimeout(() => editProductInScanner(${p.id}), 50)">Edit</button>
                  ${can('products:publish') ? `<button class="btn btn-primary btn-sm" onclick="changeProductStatus(${p.id}, 'active').then(() => renderPendingProductsTab())">Publish</button>` : ''}
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

async function renderImportedProductsTab() {
  const data = await api('/api/admin/scanner/imported');
  document.getElementById('scanner-tab-body').innerHTML = `
    <div class="panel">
      <h3 class="panel-title" style="margin-bottom:12px;">Import Batches</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Batch</th><th>Type</th><th>Total Items</th><th>Created By</th><th>Date</th></tr></thead>
          <tbody>
            ${data.batches.map((b) => `
              <tr>
                <td><strong>${b.batch_name}</strong></td>
                <td>${b.import_type}</td>
                <td>${b.total_items}</td>
                <td>${b.created_by_username || '-'}</td>
                <td>${b.created_at}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// ---------------- 3. PRODUCTS CATALOG ----------------
async function renderProductsSection() {
  const el = document.getElementById('admin-content');
  const [data, catData] = await Promise.all([
    api('/api/admin/products'),
    api('/api/admin/categories'),
  ]);
  adminState.categories = catData.categories || [];
  adminState.subcategories = catData.subcategories || [];

  el.innerHTML = `
    <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(320px,1fr)); gap:18px; margin-bottom:20px;">
      <!-- Add Category Card -->
      <div class="panel">
        <h3 class="panel-title" style="margin-bottom:8px;">➕ Add New Category (e.g. Chicken Rice, Fast Food)</h3>
        <form id="add-category-form" style="display:flex; flex-direction:column; gap:10px;">
          <div class="form-grid">
            <div class="form-field"><label>Category Name *</label><input type="text" id="nc-name" required placeholder="e.g. Chicken Rice" /></div>
            <div class="form-field"><label>Description</label><input type="text" id="nc-desc" placeholder="Hot chicken rice, biryani & sides" /></div>
          </div>
          <div class="form-field">
            <label>Category Image (Optional upload or URL)</label>
            <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
              <input type="text" id="nc-img" value="/images/cat-chicken.png" placeholder="/images/cat-minimart.png" style="flex:1;" />
              <input type="file" id="nc-img-file" accept="image/*" style="font-size:0.78rem;" />
              <button type="button" class="btn btn-secondary btn-sm" onclick="uploadQuickImage('nc-img-file','nc-img')">Upload</button>
            </div>
          </div>
          <button type="submit" class="btn btn-primary btn-sm" ${can('products:create') ? '' : 'disabled'}>+ Add Category</button>
        </form>
        <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:12px;">
          ${adminState.categories.map((c) => `
            <span class="badge badge-green" style="padding:5px 10px;">
              ${c.name}
              ${can('products:publish') ? `<button type="button" onclick="deleteCategory(${c.id}, '${String(c.name).replace(/'/g, '')}')" style="margin-left:6px; color:#991b1b; font-weight:800;">✕</button>` : ''}
            </span>
          `).join('')}
        </div>
      </div>

      <!-- Quick Add Product Card (No Barcode Required) -->
      <div class="panel">
        <h3 class="panel-title" style="margin-bottom:8px;">➕ Quick Add Product (No Barcode Needed)</h3>
        <form id="quick-add-product-form" style="display:flex; flex-direction:column; gap:10px;">
          <div class="form-grid">
            <div class="form-field"><label>Product Name *</label><input type="text" id="qp-name" required placeholder="e.g. Chicken Fried Rice" /></div>
            <div class="form-field"><label>Category *</label>
              <select id="qp-cat" required>
                ${adminState.categories.map((c) => `<option value="${c.id}">${c.name}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="form-grid">
            <div class="form-field"><label>Purchase / Cost Price (₹)</label><input type="number" id="qp-cost" min="0" step="0.01" value="0" /></div>
            <div class="form-field"><label>Selling Price (₹) *</label><input type="number" id="qp-price" min="1" step="0.01" required placeholder="120" /></div>
            <div class="form-field"><label>MRP (₹)</label><input type="number" id="qp-mrp" min="0" step="0.01" placeholder="150" /></div>
            <div class="form-field"><label>Initial Stock *</label><input type="number" id="qp-stock" min="0" value="50" required /></div>
          </div>
          <div class="form-grid">
            <div class="form-field"><label>Weight / Qty</label><input type="number" id="qp-weight" step="0.01" value="1" /></div>
            <div class="form-field"><label>Unit</label>
              <select id="qp-unit">
                <option value="Piece">Piece / Plate</option>
                <option value="Packet">Packet</option>
                <option value="Box">Box</option>
                <option value="g">g</option>
                <option value="kg">kg</option>
                <option value="ml">ml</option>
                <option value="L">L</option>
              </select>
            </div>
          </div>
          <div class="form-field">
            <label>Product Image (Upload or URL)</label>
            <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
              <input type="text" id="qp-img" placeholder="Upload image or leave blank" style="flex:1;" />
              <input type="file" id="qp-img-file" accept="image/*" style="font-size:0.78rem;" />
              <button type="button" class="btn btn-secondary btn-sm" onclick="uploadQuickImage('qp-img-file','qp-img')">Upload</button>
            </div>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="submit" class="btn btn-primary btn-sm" ${can('products:publish') ? '' : 'disabled'}>Save &amp; Publish to Website</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="saveQuickProductDraft()">Save as Draft</button>
          </div>
        </form>
      </div>
    </div>

    <div class="panel">
      <div class="panel-header">
        <h3 class="panel-title">All Products (${data.products.length})</h3>
        <button class="btn btn-primary btn-sm" onclick="navigateTo('scanner')">📷 Scan &amp; Add Product</button>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Product</th><th>Barcode</th><th>Category</th><th>Selling</th><th>Stock</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>
            ${data.products.map((p) => `
              <tr>
                <td style="display:flex; align-items:center; gap:8px;">
                  <img src="${p.primary_image || '/images/cat-minimart.png'}" style="width:36px; height:36px; object-fit:contain; border-radius:6px;" />
                  <div><strong>${p.name}</strong><div style="font-size:0.75rem; color:var(--slate-500);">${p.brand || ''}</div></div>
                </td>
                <td><code>${p.primary_barcode || '-'}</code></td>
                <td>${p.category_name || '-'}</td>
                <td><strong>${fmtINR(p.selling_price)}</strong></td>
                <td>${p.available_stock} ${p.stock_unit}</td>
                <td><span class="badge badge-${p.status === 'active' ? 'green' : p.status === 'draft' ? 'amber' : 'red'}">${p.status}</span></td>
                <td>
                  <button class="btn btn-secondary btn-sm" onclick="navigateTo('scanner'); setTimeout(() => editProductInScanner(${p.id}), 60)">Edit</button>
                  ${can('products:publish') && p.status !== 'active' ? `<button class="btn btn-primary btn-sm" onclick="changeProductStatus(${p.id}, 'active')">Publish</button>` : ''}
                  ${can('products:publish') && p.status === 'active' ? `<button class="btn btn-danger btn-sm" onclick="changeProductStatus(${p.id}, 'disabled')">Disable</button>` : ''}
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById('add-category-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/categories', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('nc-name').value.trim(),
          description: document.getElementById('nc-desc').value.trim(),
          image_url: document.getElementById('nc-img').value.trim() || '/images/cat-minimart.png',
        }),
      });
      showToast('Category added & synced to website!');
      renderProductsSection();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('quick-add-product-form').addEventListener('submit', (e) => {
    e.preventDefault();
    submitQuickProduct('active');
  });
}

window.uploadQuickImage = async (fileInputId, targetInputId) => {
  const fileEl = document.getElementById(fileInputId);
  if (!fileEl || !fileEl.files?.[0]) return showToast('Select an image file first.', 'warning');
  const fd = new FormData();
  fd.append('image', fileEl.files[0]);
  try {
    const res = await api('/api/admin/products/upload-image', { method: 'POST', body: fd });
    document.getElementById(targetInputId).value = res.image_url;
    showToast('Image uploaded!');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.saveQuickProductDraft = () => submitQuickProduct('draft');

async function submitQuickProduct(status) {
  const imgUrl = document.getElementById('qp-img').value.trim();
  const unit = document.getElementById('qp-unit').value;
  try {
    await api('/api/admin/products', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('qp-name').value.trim(),
        category_id: Number(document.getElementById('qp-cat').value),
        purchase_price: Number(document.getElementById('qp-cost').value || 0),
        selling_price: Number(document.getElementById('qp-price').value),
        mrp: document.getElementById('qp-mrp').value ? Number(document.getElementById('qp-mrp').value) : null,
        initial_stock: Number(document.getElementById('qp-stock').value || 0),
        weight: Number(document.getElementById('qp-weight').value || 1),
        weight_unit: unit,
        stock_unit: unit === 'g' || unit === 'kg' ? 'Kilogram' : unit === 'ml' || unit === 'L' ? 'Litre' : 'Piece',
        images: imgUrl ? [{ image_url: imgUrl, source: 'upload', is_primary: true }] : [],
        status,
      }),
    });
    showToast(status === 'active' ? 'Product published to customer website!' : 'Product saved as Draft!');
    renderProductsSection();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

window.deleteCategory = async (id, name) => {
  if (!confirm(`Delete category "${name}"?`)) return;
  try {
    await api(`/api/admin/categories/${id}`, { method: 'DELETE' });
    showToast(`Category "${name}" deleted.`);
    renderProductsSection();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ---------------- 4. INVENTORY ----------------
async function renderInventorySection() {
  const el = document.getElementById('admin-content');
  const [invData, movData] = await Promise.all([
    api('/api/admin/inventory'),
    api('/api/admin/inventory/movements'),
  ]);

  el.innerHTML = `
    <div class="panel">
      <div class="panel-header"><h3 class="panel-title">Inventory &amp; Stock Levels</h3></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Product</th><th>Total</th><th>Available</th><th>Reserved</th><th>Sold</th><th>Min Level</th><th>Status</th><th>Adjust</th></tr></thead>
          <tbody>
            ${invData.inventory.map((i) => `
              <tr>
                <td><strong>${i.product_name}</strong></td>
                <td>${i.total_stock}</td>
                <td><strong>${i.available_stock}</strong> ${i.stock_unit}</td>
                <td>${i.reserved_stock}</td>
                <td>${i.sold_quantity}</td>
                <td>${i.min_stock_level}</td>
                <td><span class="badge badge-${i.stock_status === 'in_stock' ? 'green' : i.stock_status === 'low_stock' ? 'amber' : 'red'}">${i.stock_status.replace(/_/g, ' ')}</span></td>
                <td>
                  ${can('products:edit_stock') ? `<button class="btn btn-secondary btn-sm" onclick="quickStockUpdate(${i.product_id}, ${i.available_stock}).then(() => renderInventorySection())">Adjust</button>` : '-'}
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <h3 class="panel-title" style="margin-bottom:12px;">Recent Stock Movements</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Date</th><th>Product</th><th>Type</th><th>Change</th><th>Prev → New</th><th>Notes</th></tr></thead>
          <tbody>
            ${movData.movements.slice(0, 20).map((m) => `
              <tr>
                <td>${m.created_at}</td>
                <td>${m.product_name}</td>
                <td><span class="badge badge-slate">${m.movement_type}</span></td>
                <td style="font-weight:700; color:${m.quantity >= 0 ? 'var(--green-700)' : 'var(--red-600)'};">${m.quantity >= 0 ? '+' + m.quantity : m.quantity}</td>
                <td>${m.previous_stock} → ${m.new_stock}</td>
                <td>${m.notes || '-'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// ---------------- 5. SUPPLIERS & PURCHASES ----------------
async function renderSuppliersSection() {
  const el = document.getElementById('admin-content');
  const [supData, prodData, purData] = await Promise.all([
    api('/api/admin/suppliers'),
    api('/api/admin/products'),
    can('products:view_cost') ? api('/api/admin/purchases') : Promise.resolve({ purchases: [] }),
  ]);

  el.innerHTML = `
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(320px, 1fr)); gap:20px;">
      <div class="panel">
        <h3 class="panel-title" style="margin-bottom:12px;">Record Stock Purchase (Invoice)</h3>
        <p style="font-size:0.8rem; color:var(--slate-600); margin-bottom:12px;">
          Note: Recording a purchase updates stock and latest purchase cost, but <strong>never auto-changes selling prices</strong> without authorised admin approval.
        </p>
        <form id="purchase-form" style="display:flex; flex-direction:column; gap:10px;">
          <div class="form-field"><label>Supplier</label>
            <select id="pur-sup">${supData.suppliers.map((s) => `<option value="${s.id}">${s.name}</option>`).join('')}</select>
          </div>
          <div class="form-field"><label>Product</label>
            <select id="pur-prod">${prodData.products.map((p) => `<option value="${p.id}">${p.name} (${p.primary_barcode || 'No barcode'})</option>`).join('')}</select>
          </div>
          <div class="form-field"><label>Invoice Number *</label><input type="text" id="pur-inv" required placeholder="INV-2027-001" /></div>
          <div class="form-grid">
            <div class="form-field"><label>Quantity *</label><input type="number" min="1" id="pur-qty" required value="20" /></div>
            <div class="form-field"><label>Purchase Price (₹) *</label><input type="number" step="0.01" min="0" id="pur-cost" required /></div>
          </div>
          <button type="submit" class="btn btn-primary" ${can('suppliers:manage') ? '' : 'disabled'}>Record Goods Received</button>
        </form>
      </div>

      <div class="panel">
        <h3 class="panel-title" style="margin-bottom:12px;">Suppliers (${supData.suppliers.length})</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Name</th><th>Contact</th><th>Phone</th><th>GST</th></tr></thead>
            <tbody>
              ${supData.suppliers.map((s) => `<tr><td><strong>${s.name}</strong></td><td>${s.contact_person || '-'}</td><td>${s.phone || '-'}</td><td>${s.gst_number || '-'}</td></tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="panel">
      <h3 class="panel-title" style="margin-bottom:12px;">Purchase History</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Date</th><th>Invoice</th><th>Supplier</th><th>Product</th><th>Qty</th><th>Purchase Cost</th><th>Total</th></tr></thead>
          <tbody>
            ${purData.purchases.map((pr) => `
              <tr>
                <td>${pr.purchase_date}</td>
                <td><strong>${pr.invoice_number}</strong></td>
                <td>${pr.supplier_name}</td>
                <td>${pr.product_name}</td>
                <td>${pr.quantity}</td>
                <td>${fmtINR(pr.purchase_price)}</td>
                <td><strong>${fmtINR(pr.total_cost)}</strong></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById('purchase-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/admin/purchases', {
        method: 'POST',
        body: JSON.stringify({
          supplier_id: document.getElementById('pur-sup').value,
          product_id: document.getElementById('pur-prod').value,
          invoice_number: document.getElementById('pur-inv').value,
          quantity: document.getElementById('pur-qty').value,
          purchase_price: document.getElementById('pur-cost').value,
        }),
      });
      showToast(res.note || 'Purchase recorded!');
      renderSuppliersSection();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// ---------------- 6. ORDERS ----------------
let adminMapEngine = null;
let adminGoogleMapsPromise = null;
async function ensureAdminMapEngine() {
  if (adminMapEngine) return adminMapEngine;
  try {
    const cfg = await fetch('/api/public/maps-config').then((r) => r.json());
    if (cfg && cfg.google_maps_api_key) {
      if (!window.google || !window.google.maps) {
        if (!adminGoogleMapsPromise) {
          adminGoogleMapsPromise = new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(cfg.google_maps_api_key)}&libraries=drawing,places`;
            s.async = true;
            s.onload = () => resolve();
            s.onerror = () => reject(new Error('Google Maps failed to load'));
            document.head.appendChild(s);
          });
        }
        await adminGoogleMapsPromise;
      }
      if (window.google && window.google.maps) {
        adminMapEngine = 'google';
        return adminMapEngine;
      }
    }
  } catch (_) {}
  adminMapEngine = 'leaflet';
  return adminMapEngine;
}

async function renderOrdersSection() {
  const el = document.getElementById('admin-content');
  const data = await api('/api/admin/orders');
  el.innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <h3 class="panel-title">Orders Management (${data.orders.length})</h3>
        <button class="btn btn-outline-green btn-sm" onclick="navigateTo('zones')">🗺️ Manage Delivery Zones &amp; Order Pins</button>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Order #</th><th>Customer</th><th>Location &amp; Pin</th><th>Items</th><th>Total</th><th>Payment &amp; Bank Status</th><th>Order Status</th><th>Update</th></tr></thead>
          <tbody>
            ${data.orders.map((o) => {
              const safeAddr = String(o.delivery_address || '').replace(/'/g, '');
              const hasPin = o.delivery_lat && o.delivery_lng;
              return `
              <tr>
                <td>
                  ${hasPin
                    ? `<button type="button" style="font-weight:800; color:var(--green-800); text-decoration:underline;" onclick="viewOrderMap('${o.order_number}', ${o.delivery_lat}, ${o.delivery_lng}, '${safeAddr}')">${o.order_number} 📍</button>`
                    : `<strong>${o.order_number}</strong>`}
                  ${o.delivery_zone_name ? `<div style="font-size:0.72rem; color:var(--green-700); font-weight:600;">Zone: ${o.delivery_zone_name}</div>` : ''}
                </td>
                <td>${o.customer_name}<div style="font-size:0.75rem; color:var(--slate-500);">${o.customer_phone}</div></td>
                <td>
                  <div>${o.delivery_location}</div>
                  <div style="font-size:0.74rem; color:var(--slate-500);">${o.delivery_address}</div>
                  ${o.delivery_landmark ? `<div style="font-size:0.72rem; color:var(--slate-600);">Landmark: ${o.delivery_landmark}</div>` : ''}
                  ${o.delivery_instructions ? `<div style="font-size:0.72rem; color:var(--slate-600);">Note: ${o.delivery_instructions}</div>` : ''}
                  ${hasPin ? `
                    <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:4px;">
                      <button type="button" class="btn btn-outline-green btn-sm" onclick="viewOrderMap('${o.order_number}', ${o.delivery_lat}, ${o.delivery_lng}, '${safeAddr}')">📍 View Pin</button>
                      <a href="https://www.google.com/maps?q=${o.delivery_lat},${o.delivery_lng}" target="_blank" class="btn btn-secondary btn-sm">🗺️ Google Maps ↗</a>
                    </div>
                  ` : ''}
                </td>
                <td>${o.items.map((it) => `${it.product_name} × ${it.quantity}`).join(', ')}</td>
                <td><strong>${fmtINR(o.total_amount)}</strong></td>
                <td>
                  <div style="font-size:0.8rem; font-weight:600;">${o.payment_method || 'COD'}</div>
                  ${o.payment_ref ? `<div style="font-size:0.74rem; color:var(--slate-500);">Ref: ${o.payment_ref}</div>` : ''}
                  <span class="badge badge-${o.payment_status === 'bank_verified' ? 'green' : 'amber'}" style="margin-top:4px;">${(o.payment_status || 'pending').replace(/_/g, ' ')}</span>
                  ${can('orders:manage') && o.payment_status !== 'bank_verified' ? `
                    <div style="margin-top:4px;"><button class="btn btn-outline-green btn-sm" onclick="verifyBankPayment(${o.id})">✅ Confirm Bank Payment</button></div>
                  ` : ''}
                </td>
                <td><span class="badge badge-${o.status === 'cancelled' ? 'red' : 'green'}">${o.status.replace(/_/g, ' ')}</span></td>
                <td>
                  ${can('orders:manage') ? `
                    <select onchange="updateOrderStatus(${o.id}, this.value, ${Boolean(o.delivery_otp)})" style="padding:4px 8px; border-radius:6px;">
                      ${['placed', 'preparing', 'out_for_delivery', 'delivered', 'cancelled'].map((s) => `<option value="${s}" ${o.status === s ? 'selected' : ''}>${s}</option>`).join('')}
                    </select>
                  ` : '-'}
                </td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

let adminOrderMap = null;
window.viewOrderMap = async (orderNum, lat, lng, address) => {
  document.getElementById('order-map-title').textContent = `Delivery Map – ${orderNum}`;
  document.getElementById('order-map-info').textContent = `${address} (${lat}, ${lng})`;
  document.getElementById('order-map-ext').innerHTML = `
    <a href="https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}" target="_blank" class="btn btn-primary btn-sm">🚗 Navigate in Google Maps ↗</a>
    <a href="https://www.google.com/maps?q=${lat},${lng}" target="_blank" class="btn btn-outline-green btn-sm">Open Pin ↗</a>
  `;
  document.getElementById('order-map-overlay').classList.add('open');

  const eng = await ensureAdminMapEngine();
  const mapEl = document.getElementById('admin-order-map');
  if (!mapEl) return;

  if (eng === 'google') {
    setTimeout(() => {
      const gMap = new google.maps.Map(mapEl, {
        center: { lat, lng },
        zoom: 17,
        mapTypeControl: true,
        gestureHandling: 'greedy',
      });
      new google.maps.Marker({ position: { lat, lng }, map: gMap, title: orderNum });
    }, 100);
  } else if (window.L) {
    setTimeout(() => {
      if (adminOrderMap) {
        adminOrderMap.remove();
      }
      adminOrderMap = L.map('admin-order-map').setView([lat, lng], 16);
      const streetLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; OpenStreetMap', maxZoom: 19 });
      const satelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { attribution: '&copy; Esri Satellite', maxZoom: 19 });
      streetLayer.addTo(adminOrderMap);
      L.control.layers({ 'Street Map': streetLayer, 'Satellite': satelliteLayer }, null, { position: 'topright' }).addTo(adminOrderMap);
      L.marker([lat, lng]).addTo(adminOrderMap).bindPopup(`<strong>${orderNum}</strong><br/>${address}`).openPopup();
      adminOrderMap.invalidateSize();
    }, 150);
  }
};

// ---------------- 6A-2. DELIVERY ZONES & ORDER PINS MAP ----------------
let adminZonesMap = null;
let drawnPolygonPoints = [];
let drawnPolygonLayer = null;
let drawnVertexMarkers = [];

function redrawAdminPolygon() {
  const info = document.getElementById('drawn-points-info');
  if (info) {
    info.textContent = `${drawnPolygonPoints.length} polygon point${drawnPolygonPoints.length === 1 ? '' : 's'} selected${drawnPolygonPoints.length >= 3 ? ' (ready to save — drag points to adjust)' : ' (click at least 3 points on map)'}`;
  }

  if (adminMapEngine === 'google' && adminZonesMap && window.google && window.google.maps) {
    if (drawnPolygonLayer) drawnPolygonLayer.setMap(null);
    drawnVertexMarkers.forEach((m) => m.setMap(null));
    drawnVertexMarkers = [];
    if (drawnPolygonPoints.length >= 2) {
      drawnPolygonLayer = new google.maps.Polygon({
        paths: drawnPolygonPoints,
        strokeColor: '#16a34a',
        fillColor: '#16a34a',
        fillOpacity: 0.2,
        map: adminZonesMap,
      });
    } else {
      drawnPolygonLayer = null;
    }
    drawnPolygonPoints.forEach((pt, idx) => {
      const m = new google.maps.Marker({
        position: pt,
        map: adminZonesMap,
        draggable: true,
        title: `Point ${idx + 1} (drag to move)`,
      });
      m.addListener('dragend', (ev) => {
        drawnPolygonPoints[idx] = { lat: ev.latLng.lat(), lng: ev.latLng.lng() };
        redrawAdminPolygon();
      });
      drawnVertexMarkers.push(m);
    });
    return;
  }

  if (adminZonesMap && window.L) {
    if (drawnPolygonLayer) {
      adminZonesMap.removeLayer(drawnPolygonLayer);
      drawnPolygonLayer = null;
    }
    drawnVertexMarkers.forEach((m) => adminZonesMap.removeLayer(m));
    drawnVertexMarkers = [];

    if (drawnPolygonPoints.length >= 3) {
      drawnPolygonLayer = L.polygon(
        drawnPolygonPoints.map((p) => [p.lat, p.lng]),
        { color: '#16a34a', fillOpacity: 0.22 }
      ).addTo(adminZonesMap);
    } else if (drawnPolygonPoints.length === 2) {
      drawnPolygonLayer = L.polyline(
        drawnPolygonPoints.map((p) => [p.lat, p.lng]),
        { color: '#16a34a', dashArray: '5,5' }
      ).addTo(adminZonesMap);
    }

    drawnPolygonPoints.forEach((pt, idx) => {
      const icon = L.divIcon({
        className: 'zone-vertex-pin',
        html: `<div style="width:14px;height:14px;border-radius:50%;background:#16a34a;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.45);cursor:grab;"></div>`,
        iconSize: [14, 14],
        iconAnchor: [7, 7],
      });
      const marker = L.marker([pt.lat, pt.lng], { draggable: true, icon }).addTo(adminZonesMap);
      marker.on('drag', (ev) => {
        const ll = ev.target.getLatLng();
        drawnPolygonPoints[idx] = { lat: ll.lat, lng: ll.lng };
        if (drawnPolygonLayer) {
          drawnPolygonLayer.setLatLngs(drawnPolygonPoints.map((p) => [p.lat, p.lng]));
        }
      });
      marker.on('dragend', () => redrawAdminPolygon());
      drawnVertexMarkers.push(marker);
    });
  }
}

window.undoDrawnPoint = () => {
  if (drawnPolygonPoints.length === 0) return;
  drawnPolygonPoints.pop();
  redrawAdminPolygon();
};

let adminZonesStreetLayer = null;
let adminZonesSatelliteLayer = null;
let adminZonesSatelliteActive = false;
let adminGpsMarker = null;
let adminGpsCircle = null;
let editingZoneId = null;
let adminZonesCache = [];

function formatAdminAccuracyLabel(accuracyM) {
  if (accuracyM === null || accuracyM === undefined || !Number.isFinite(Number(accuracyM))) return '';
  const m = Math.round(Number(accuracyM));
  if (m >= 1000) return `±${(m / 1000).toFixed(1)} km (${m} m)`;
  return `±${m} m`;
}

function getAdminPreciseLocationHelpHtml() {
  return `
    <strong>How to enable Precise Location:</strong><br/>
    • <strong>Android (Chrome):</strong> Settings → Location → App permissions → Chrome → Allow &amp; turn ON <em>Use precise location</em>.<br/>
    • <strong>iPhone (Safari/Chrome):</strong> Settings → Privacy &amp; Security → Location Services → Browser → <em>While Using</em> &amp; turn ON <em>Precise Location</em>.
  `;
}

window.toggleAdminZonesSatellite = () => {
  const btn = document.getElementById('admin-sat-btn');
  if (adminMapEngine === 'google' && adminZonesMap && window.google && window.google.maps) {
    adminZonesSatelliteActive = !adminZonesSatelliteActive;
    adminZonesMap.setMapTypeId(adminZonesSatelliteActive ? 'hybrid' : 'roadmap');
    if (btn) btn.textContent = adminZonesSatelliteActive ? '🗺️ Street Map' : '🛰️ Satellite';
    return;
  }
  if (adminZonesMap && adminZonesStreetLayer && adminZonesSatelliteLayer) {
    adminZonesSatelliteActive = !adminZonesSatelliteActive;
    if (adminZonesSatelliteActive) {
      if (adminZonesMap.hasLayer(adminZonesStreetLayer)) adminZonesMap.removeLayer(adminZonesStreetLayer);
      adminZonesSatelliteLayer.addTo(adminZonesMap);
    } else {
      if (adminZonesMap.hasLayer(adminZonesSatelliteLayer)) adminZonesMap.removeLayer(adminZonesSatelliteLayer);
      adminZonesStreetLayer.addTo(adminZonesMap);
    }
    if (btn) btn.textContent = adminZonesSatelliteActive ? '🗺️ Street Map' : '🛰️ Satellite';
  }
};

window.useAdminGpsLocation = () => {
  const gpsInfo = document.getElementById('admin-gps-info');
  const retryBtn = document.getElementById('admin-retry-gps-btn');
  const helpEl = document.getElementById('admin-gps-help');

  if (!navigator.geolocation) {
    if (gpsInfo) gpsInfo.textContent = 'GPS not supported on this device.';
    if (helpEl) {
      helpEl.style.display = 'block';
      helpEl.innerHTML = 'Your browser does not support GPS. Please search an address or pan the map manually.';
    }
    return showToast('GPS is not supported on this device.', 'warning');
  }

  if (gpsInfo) gpsInfo.textContent = 'Requesting device GPS location...';
  if (helpEl) helpEl.style.display = 'none';

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const lat = pos.coords.latitude;
      const lng = pos.coords.longitude;
      const acc = Math.round(pos.coords.accuracy || 0);
      const isPoor = acc > 500;
      if (retryBtn) retryBtn.style.display = 'inline-flex';
      if (gpsInfo) {
        gpsInfo.style.color = isPoor ? '#b45309' : 'var(--green-800)';
        gpsInfo.textContent = `Location: ${lat.toFixed(6)}, ${lng.toFixed(6)} (${formatAdminAccuracyLabel(acc)}${isPoor ? ' • Low accuracy' : ''})`;
      }

      if (adminMapEngine === 'google' && adminZonesMap && window.google && window.google.maps) {
        adminZonesMap.setCenter({ lat, lng });
        adminZonesMap.setZoom(isPoor ? 13 : 16);
        if (adminGpsMarker) adminGpsMarker.setMap(null);
        if (adminGpsCircle) adminGpsCircle.setMap(null);
        adminGpsMarker = new google.maps.Marker({
          position: { lat, lng },
          map: adminZonesMap,
          title: `Reported Location (${formatAdminAccuracyLabel(acc)})`,
        });
        if (acc > 0 && acc <= 5000) {
          adminGpsCircle = new google.maps.Circle({
            map: adminZonesMap,
            center: { lat, lng },
            radius: acc,
            strokeColor: '#2563eb',
            strokeOpacity: 0.5,
            fillColor: '#3b82f6',
            fillOpacity: 0.12,
          });
        }
      } else if (adminZonesMap && window.L) {
        adminZonesMap.setView([lat, lng], isPoor ? 13 : 16);
        if (adminGpsMarker) adminZonesMap.removeLayer(adminGpsMarker);
        if (adminGpsCircle) adminZonesMap.removeLayer(adminGpsCircle);
        if (acc > 0 && acc <= 5000) {
          adminGpsCircle = L.circle([lat, lng], {
            radius: acc,
            color: '#2563eb',
            fillColor: '#3b82f6',
            fillOpacity: 0.12,
            weight: 1,
          }).addTo(adminZonesMap);
        }
        adminGpsMarker = L.circleMarker([lat, lng], {
          radius: 8,
          color: '#ffffff',
          weight: 2.5,
          fillColor: '#2563eb',
          fillOpacity: 1,
        }).bindPopup(`<strong>Reported Location</strong><br/>Accuracy: ${formatAdminAccuracyLabel(acc)}`).addTo(adminZonesMap).openPopup();
      }

      if (isPoor) {
        if (helpEl) {
          helpEl.style.display = 'block';
          helpEl.innerHTML = `
            <strong>Low GPS Accuracy (${formatAdminAccuracyLabel(acc)}):</strong> Your device returned an approximate network/IP location, not precise GPS. Click <strong>Retry Location</strong> outdoors/near a window, or search an address above.<br/>
            ${getAdminPreciseLocationHelpHtml()}
          `;
        }
        showToast(`Approximate location only (${formatAdminAccuracyLabel(acc)}). Retry Location or search address.`, 'warning');
      } else {
        if (helpEl) helpEl.style.display = 'none';
        showToast(`Location detected (${formatAdminAccuracyLabel(acc)})! Click points on the map to draw zone.`);
      }
    },
    (err) => {
      if (retryBtn) retryBtn.style.display = 'inline-flex';
      let msg = 'Unable to detect GPS location.';
      if (err && err.code === 1) {
        msg = 'Location permission denied. Allow Location in browser settings, then click Retry Location.';
      } else if (err && err.code === 2) {
        msg = 'GPS position unavailable. Turn on device Location/GPS, then click Retry Location.';
      } else if (err && err.code === 3) {
        msg = 'GPS request timed out. Move near a window or outdoors and click Retry Location.';
      }
      if (gpsInfo) {
        gpsInfo.style.color = '#991b1b';
        gpsInfo.textContent = msg;
      }
      if (helpEl) {
        helpEl.style.display = 'block';
        helpEl.innerHTML = `<strong>${msg}</strong><br/>${getAdminPreciseLocationHelpHtml()}`;
      }
      showToast(msg, 'warning');
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
  );
};

window.searchAdminMapAddress = async () => {
  const input = document.getElementById('admin-map-search');
  const raw = (input ? input.value : '').trim();
  if (!raw || raw.length < 2) return showToast('Enter an address, town, or PIN code to search.', 'warning');

  if (adminMapEngine === 'google' && adminZonesMap && window.google && window.google.maps && window.google.maps.Geocoder) {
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
      adminZonesMap.setCenter(loc);
      adminZonesMap.setZoom(15);
      showToast(`Centered map on "${raw}"`);
      return;
    } catch (_) {}
  }

  try {
    const isPin = /^\d{6}$/.test(raw);
    const searchUrl = isPin
      ? `https://nominatim.openstreetmap.org/search?postalcode=${encodeURIComponent(raw)}&country=India&format=jsonv2&limit=1`
      : `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(raw)}&countrycodes=in&format=jsonv2&limit=1`;
    const res = await fetch(searchUrl);
    if (res.ok) {
      const places = await res.json();
      if (Array.isArray(places) && places.length > 0) {
        const lat = parseFloat(places[0].lat);
        const lng = parseFloat(places[0].lon);
        if (adminMapEngine === 'google' && adminZonesMap) {
          adminZonesMap.setCenter({ lat, lng });
          adminZonesMap.setZoom(15);
        } else if (adminZonesMap && window.L) {
          adminZonesMap.setView([lat, lng], 15);
        }
        showToast(`Centered map on "${places[0].display_name || raw}"`);
        return;
      }
    }
  } catch (_) {}
  showToast(`Could not find "${raw}" on map.`, 'warning');
};

window.editDeliveryZone = (id) => {
  const z = adminZonesCache.find((item) => item.id === id);
  if (!z) return;
  editingZoneId = z.id;
  document.getElementById('dz-form-title').textContent = `Edit Delivery Zone: ${z.name}`;
  document.getElementById('dz-submit-btn').textContent = 'Update Delivery Zone';
  document.getElementById('dz-cancel-edit-btn').style.display = 'inline-flex';
  document.getElementById('dz-name').value = z.name || '';
  document.getElementById('dz-status').value = z.status || 'active';
  document.getElementById('dz-color').value = z.color || '#16a34a';
  document.getElementById('dz-fee').value = z.delivery_fee ?? 30;
  document.getElementById('dz-min-free').value = z.min_free_delivery ?? 499;

  drawnPolygonPoints = Array.isArray(z.polygon) ? z.polygon.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) })) : [];
  redrawAdminPolygon();

  if (drawnPolygonPoints.length > 0 && adminZonesMap) {
    const first = drawnPolygonPoints[0];
    if (adminMapEngine === 'google') {
      adminZonesMap.setCenter(first);
      adminZonesMap.setZoom(14);
    } else if (window.L) {
      adminZonesMap.setView([first.lat, first.lng], 14);
    }
  }
  showToast(`Editing "${z.name}". Drag green dots or click map to modify boundary.`);
};

window.cancelEditDeliveryZone = () => {
  editingZoneId = null;
  document.getElementById('dz-form-title').textContent = 'Create Delivery Zone';
  document.getElementById('dz-submit-btn').textContent = 'Save Delivery Zone';
  document.getElementById('dz-cancel-edit-btn').style.display = 'none';
  document.getElementById('create-zone-form').reset();
  document.getElementById('dz-color').value = '#16a34a';
  document.getElementById('dz-fee').value = '30';
  document.getElementById('dz-min-free').value = '499';
  clearDrawnZone();
};

async function renderDeliveryZonesSection() {
  const el = document.getElementById('admin-content');
  const [zoneData, orderData] = await Promise.all([
    api('/api/admin/delivery-zones'),
    api('/api/admin/orders'),
  ]);
  const zones = zoneData.zones || [];
  adminZonesCache = zones;
  const ordersWithPins = (orderData.orders || []).filter((o) => o.delivery_lat && o.delivery_lng);
  drawnPolygonPoints = [];
  drawnPolygonLayer = null;
  drawnVertexMarkers = [];
  adminZonesSatelliteActive = false;
  adminGpsMarker = null;
  adminGpsCircle = null;
  editingZoneId = null;

  el.innerHTML = `
    <div style="display:grid; grid-template-columns:1.25fr 1fr; gap:18px; align-items:start;">
      <div class="panel">
        <div class="panel-header" style="flex-wrap:wrap; gap:8px;">
          <h3 class="panel-title">Draw Delivery Zones &amp; View Order Pins</h3>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button type="button" class="btn btn-primary btn-sm" onclick="useAdminGpsLocation()">📍 Use My Current Location</button>
            <button type="button" class="btn btn-secondary btn-sm" id="admin-retry-gps-btn" onclick="useAdminGpsLocation()" style="display:none;">🔄 Retry Location</button>
            <button type="button" class="btn btn-secondary btn-sm" id="admin-sat-btn" onclick="toggleAdminZonesSatellite()">🛰️ Satellite</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="undoDrawnPoint()">Undo Point</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="clearDrawnZone()">Clear Drawing</button>
          </div>
        </div>
        <div style="display:flex; gap:8px; margin-bottom:8px;">
          <input type="text" id="admin-map-search" placeholder="Search any address, street, town, or PIN code..." style="flex:1; padding:8px 10px; border:1px solid var(--slate-300); border-radius:8px; font-size:0.84rem;" />
          <button type="button" class="btn btn-secondary btn-sm" onclick="searchAdminMapAddress()">Search 📍</button>
        </div>
        <p style="font-size:0.8rem; color:var(--slate-600); margin-bottom:10px;">
          Drag the map to pan, switch between <strong>Roadmap / Satellite</strong>, or click <strong>Use My Current Location</strong>. Click points on the map to outline a delivery zone (drag green dots to adjust), then click <strong>Save Delivery Zone</strong>.
        </p>
        <div id="admin-zones-map" style="height:400px; width:100%; border-radius:10px; border:1px solid var(--slate-300); position:relative; z-index:1;"></div>
        <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:6px; margin-top:6px;">
          <div id="drawn-points-info" style="font-size:0.78rem; color:var(--green-800); font-weight:600;">0 polygon points selected</div>
          <div id="admin-gps-info" style="font-size:0.76rem; color:var(--slate-600); font-weight:600;"></div>
        </div>
        <div id="admin-gps-help" style="display:none; margin-top:6px; padding:8px 10px; background:#fffbeb; border:1px solid #f59e0b; border-radius:8px; font-size:0.75rem; color:#92400e;"></div>
      </div>

      <div class="panel">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:12px;">
          <h3 class="panel-title" id="dz-form-title" style="margin:0;">Create Delivery Zone</h3>
          <button type="button" class="btn btn-secondary btn-sm" id="dz-cancel-edit-btn" onclick="cancelEditDeliveryZone()" style="display:none;">Cancel Edit</button>
        </div>
        <form id="create-zone-form" style="display:flex; flex-direction:column; gap:10px;">
          <div class="form-field"><label>Zone / Area Name *</label><input type="text" id="dz-name" required placeholder="e.g. Gobichettipalayam Town" /></div>
          <div class="form-grid">
            <div class="form-field"><label>Status</label>
              <select id="dz-status">
                <option value="active">Active (Delivery Available)</option>
                <option value="coming_soon">Coming Soon (Show Unavailable)</option>
                <option value="disabled">Disabled</option>
              </select>
            </div>
            <div class="form-field"><label>Zone Color</label><input type="color" id="dz-color" value="#16a34a" style="height:38px;" /></div>
          </div>
          <div class="form-grid">
            <div class="form-field"><label>Delivery Charge (₹)</label><input type="number" id="dz-fee" value="30" min="0" step="1" /></div>
            <div class="form-field"><label>Free Delivery Above (₹)</label><input type="number" id="dz-min-free" value="499" min="0" step="1" /></div>
          </div>
          <button type="submit" class="btn btn-primary" id="dz-submit-btn" ${can('orders:manage') ? '' : 'disabled'}>Save Delivery Zone</button>
        </form>

        <h4 style="font-size:0.95rem; font-weight:700; margin:18px 0 8px;">Configured Zones (${zones.length})</h4>
        <div style="display:flex; flex-direction:column; gap:8px; max-height:240px; overflow-y:auto;">
          ${zones.length === 0 ? '<p style="font-size:0.84rem; color:var(--slate-500);">No custom polygon zones drawn yet. Currently all areas are open.</p>' : zones.map((z) => `
            <div style="border:1px solid var(--slate-200); border-radius:8px; padding:10px; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
              <div>
                <strong>${z.name}</strong>
                <span class="badge badge-${z.status === 'active' ? 'green' : z.status === 'coming_soon' ? 'amber' : 'slate'}">${z.status.replace('_', ' ')}</span>
                <div style="font-size:0.76rem; color:var(--slate-500);">Fee: ₹${z.delivery_fee} • Free ≥ ₹${z.min_free_delivery} • ${z.polygon.length} pts</div>
              </div>
              <div style="display:flex; gap:6px; align-items:center;">
                <button type="button" class="btn btn-secondary btn-sm" onclick="editDeliveryZone(${z.id})" ${can('orders:manage') ? '' : 'disabled'}>Edit</button>
                <select onchange="updateDeliveryZoneStatus(${z.id}, this.value)" style="padding:4px 6px; border-radius:6px; font-size:0.78rem;">
                  <option value="active" ${z.status === 'active' ? 'selected' : ''}>Active</option>
                  <option value="coming_soon" ${z.status === 'coming_soon' ? 'selected' : ''}>Coming Soon</option>
                  <option value="disabled" ${z.status === 'disabled' ? 'selected' : ''}>Disabled</option>
                </select>
                <button type="button" class="btn btn-danger btn-sm" onclick="deleteDeliveryZone(${z.id})">✕</button>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>
  `;

  document.getElementById('create-zone-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (drawnPolygonPoints.length < 3) {
      return showToast('Please draw a polygon with at least 3 points on the map first.', 'warning');
    }
    const payload = {
      name: document.getElementById('dz-name').value.trim(),
      status: document.getElementById('dz-status').value,
      color: document.getElementById('dz-color').value,
      delivery_fee: Number(document.getElementById('dz-fee').value || 0),
      min_free_delivery: Number(document.getElementById('dz-min-free').value || 0),
      polygon: drawnPolygonPoints,
    };
    try {
      if (editingZoneId) {
        await api(`/api/admin/delivery-zones/${editingZoneId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        showToast('Delivery zone updated!');
      } else {
        await api('/api/admin/delivery-zones', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        showToast('Delivery zone saved!');
      }
      renderDeliveryZonesSection();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const eng = await ensureAdminMapEngine();
  const mapEl = document.getElementById('admin-zones-map');
  if (!mapEl) return;

  if (eng === 'google') {
    const gMap = new google.maps.Map(mapEl, {
      center: { lat: 11.4547, lng: 77.4422 },
      zoom: 13,
      mapTypeControl: true,
      gestureHandling: 'greedy',
    });
    const searchInput = document.getElementById('admin-map-search');
    if (searchInput && google.maps.places) {
      const ac = new google.maps.places.Autocomplete(searchInput, { componentRestrictions: { country: 'in' } });
      ac.addListener('place_changed', () => {
        const place = ac.getPlace();
        if (place && place.geometry && place.geometry.location) {
          gMap.setCenter(place.geometry.location);
          gMap.setZoom(15);
        }
      });
    }
    zones.forEach((z) => {
      if (z.polygon.length < 3) return;
      const col = z.status === 'coming_soon' ? '#f59e0b' : z.status === 'disabled' ? '#64748b' : (z.color || '#16a34a');
      new google.maps.Polygon({ paths: z.polygon, strokeColor: col, fillColor: col, fillOpacity: 0.18, clickable: false, map: gMap });
    });
    ordersWithPins.forEach((o) => {
      const m = new google.maps.Marker({ position: { lat: Number(o.delivery_lat), lng: Number(o.delivery_lng) }, map: gMap, title: `${o.order_number} - ${o.customer_name}` });
      m.addListener('click', () => viewOrderMap(o.order_number, o.delivery_lat, o.delivery_lng, o.delivery_address));
    });
    if (google.maps.drawing) {
      const dm = new google.maps.drawing.DrawingManager({
        drawingMode: null,
        drawingControl: true,
        drawingControlOptions: { position: google.maps.ControlPosition.TOP_CENTER, drawingModes: [google.maps.drawing.OverlayType.POLYGON] },
      });
      dm.setMap(gMap);
      google.maps.event.addListener(dm, 'polygoncomplete', (poly) => {
        dm.setDrawingMode(null);
        drawnPolygonPoints = poly.getPath().getArray().map((ll) => ({ lat: ll.lat(), lng: ll.lng() }));
        poly.setMap(null);
        redrawAdminPolygon();
      });
    }
    adminZonesMap = gMap;
    gMap.addListener('click', (e) => {
      drawnPolygonPoints.push({ lat: e.latLng.lat(), lng: e.latLng.lng() });
      redrawAdminPolygon();
    });
  } else if (window.L) {
    if (adminZonesMap && adminZonesMap.remove) adminZonesMap.remove();
    const lMap = L.map('admin-zones-map', { dragging: true, tap: true }).setView([11.4547, 77.4422], 13);
    adminZonesStreetLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; OpenStreetMap', maxZoom: 19 });
    adminZonesSatelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { attribution: '&copy; Esri Satellite', maxZoom: 19 });
    adminZonesStreetLayer.addTo(lMap);
    L.control.layers({ 'Street Map': adminZonesStreetLayer, 'Satellite': adminZonesSatelliteLayer }, null, { position: 'topright' }).addTo(lMap);
    zones.forEach((z) => {
      if (z.polygon.length < 3) return;
      const col = z.status === 'coming_soon' ? '#f59e0b' : z.status === 'disabled' ? '#64748b' : (z.color || '#16a34a');
      L.polygon(z.polygon.map((p) => [p.lat, p.lng]), { color: col, fillOpacity: 0.18 }).bindPopup(`<strong>${z.name}</strong> (${z.status})`).addTo(lMap);
    });
    ordersWithPins.forEach((o) => {
      L.marker([o.delivery_lat, o.delivery_lng]).bindPopup(`<strong>${o.order_number}</strong><br/>${o.customer_name}<br/>${o.delivery_address}`).addTo(lMap);
    });
    adminZonesMap = lMap;
    lMap.on('click', (e) => {
      drawnPolygonPoints.push({ lat: e.latlng.lat, lng: e.latlng.lng });
      redrawAdminPolygon();
    });
    setTimeout(() => lMap.invalidateSize(), 200);
    setTimeout(() => lMap.invalidateSize(), 600);
  } else {
    mapEl.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;height:100%;color:#991b1b;font-size:0.9rem;padding:16px;text-align:center;">Map library failed to load. Please refresh the page.</div>';
  }
}

window.clearDrawnZone = () => {
  drawnPolygonPoints = [];
  if (drawnPolygonLayer) {
    if (drawnPolygonLayer.setMap) drawnPolygonLayer.setMap(null);
    else if (adminZonesMap && adminZonesMap.removeLayer) adminZonesMap.removeLayer(drawnPolygonLayer);
    drawnPolygonLayer = null;
  }
  drawnVertexMarkers.forEach((m) => {
    if (m.setMap) m.setMap(null);
    else if (adminZonesMap && adminZonesMap.removeLayer) adminZonesMap.removeLayer(m);
  });
  drawnVertexMarkers = [];
  const info = document.getElementById('drawn-points-info');
  if (info) info.textContent = '0 polygon points selected';
};

window.updateDeliveryZoneStatus = async (id, status) => {
  await api(`/api/admin/delivery-zones/${id}`, { method: 'PUT', body: JSON.stringify({ status }) });
  showToast('Zone status updated.');
  renderDeliveryZonesSection();
};

window.deleteDeliveryZone = async (id) => {
  if (!confirm('Delete this delivery zone?')) return;
  await api(`/api/admin/delivery-zones/${id}`, { method: 'DELETE' });
  showToast('Delivery zone deleted.');
  renderDeliveryZonesSection();
};

window.verifyBankPayment = async (orderId) => {
  try {
    const res = await api(`/api/admin/orders/${orderId}/verify-payment`, { method: 'PATCH' });
    showToast(`Bank payment verified (${res.bank_name})! Customer notified.`);
    renderOrdersSection();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.updateOrderStatus = async (orderId, status, hasOtp = false) => {
  let delivery_otp = undefined;
  if (status === 'delivered' && hasOtp) {
    const entered = prompt('Enter the customer\'s 4-digit Delivery OTP to confirm delivery:');
    if (entered === null) {
      renderOrdersSection();
      return;
    }
    delivery_otp = entered.trim();
  }
  try {
    await api(`/api/admin/orders/${orderId}/status`, { method: 'PATCH', body: JSON.stringify({ status, delivery_otp }) });
    showToast(`Order status updated to ${status}.`);
    renderOrdersSection();
  } catch (err) {
    showToast(err.message, 'error');
    renderOrdersSection();
  }
};

window.toggleAdminTheme = () => {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const next = isDark ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('aks_theme', next);
  const btn = document.getElementById('admin-theme-btn');
  if (btn) btn.textContent = next === 'dark' ? '☀️ Light' : '🌙 Dark';
};

(function applyAdminTheme() {
  const saved = localStorage.getItem('aks_theme') || 'light';
  document.documentElement.setAttribute('data-theme', saved);
  const btn = document.getElementById('admin-theme-btn');
  if (btn) btn.textContent = saved === 'dark' ? '☀️ Light' : '🌙 Dark';
})();

// ---------------- 6B. PAYMENT & QR SETTINGS ----------------
async function renderPaymentsSection() {
  const el = document.getElementById('admin-content');
  const [data, txData] = await Promise.all([
    api('/api/admin/payment-settings'),
    api('/api/admin/payment-transactions').catch(() => ({ transactions: [], pending_or_failed_intents: [] })),
  ]);
  const s = data.settings || {};
  const txs = txData.transactions || [];
  const pendingIntents = txData.pending_or_failed_intents || [];

  el.innerHTML = `
    <div style="display:flex; flex-direction:column; gap:20px;">
      <div class="panel" style="max-width:740px;">
        <h3 class="panel-title" style="margin-bottom:8px;">Payment Gateway &amp; UPI QR Settings</h3>
        <p style="font-size:0.84rem; color:var(--slate-600); margin-bottom:16px;">
          Configure your store's UPI payment settings and business QR code. UPI payments are verified automatically via server-side gateway APIs and signed webhooks.
        </p>
        <form id="payment-settings-form" style="display:flex; flex-direction:column; gap:12px;">
          <div class="form-grid">
            <div class="form-field"><label>Merchant / Store Name *</label><input type="text" id="ps-merchant" value="${s.merchant_name || 'AKS MiniMart'}" required /></div>
            <div class="form-field"><label>Receiving Bank Name</label><input type="text" id="ps-bank" value="${s.bank_name || ''}" placeholder="e.g. State Bank of India / HDFC Bank" /></div>
          </div>
          <div class="form-field">
            <label>Business UPI ID</label>
            <input type="text" id="ps-upi" value="${s.upi_id || ''}" placeholder="e.g. aksminimart@okaxis" />
          </div>
          <div class="form-field">
            <label>Business UPI QR Code (Upload, Replace, or Disable)</label>
            <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
              <input type="text" id="ps-qr-url" value="${s.qr_image_url || ''}" placeholder="QR image URL (leave blank to disable custom QR)" style="flex:1;" />
              <input type="file" id="ps-qr-file" accept="image/*" style="font-size:0.8rem;" />
              <button type="button" class="btn btn-secondary btn-sm" onclick="uploadAdminQr()">Upload / Replace QR</button>
              <button type="button" class="btn btn-danger btn-sm" onclick="disableAdminQr()">Disable QR</button>
            </div>
            ${s.qr_image_url ? `<img src="${s.qr_image_url}" style="width:120px; height:120px; object-fit:contain; margin-top:8px; border:1px solid var(--slate-200); border-radius:8px;" />` : '<div style="font-size:0.78rem; color:var(--slate-500); margin-top:4px;">No custom QR image active.</div>'}
          </div>

          <div style="background:var(--green-50); padding:12px; border-radius:8px; display:grid; grid-template-columns:1fr 1fr; gap:8px; font-size:0.86rem;">
            <label style="display:flex; align-items:center; gap:8px; font-weight:700; color:var(--green-900); grid-column:1/-1;">
              <input type="checkbox" id="ps-accepting" ${s.accepting_orders !== 0 ? 'checked' : ''} /> 🟢 Store Accepting Orders (Turn OFF to pause all customer orders)
            </label>
            <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="ps-gpay" ${s.enable_gpay_qr ? 'checked' : ''} /> Enable Google Pay (UPI Gateway)</label>
            <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="ps-phonepe" ${s.enable_phonepe_qr ? 'checked' : ''} /> Enable PhonePe (UPI Gateway)</label>
            <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="ps-other" ${s.enable_other_upi ? 'checked' : ''} /> Enable Paytm / Other UPI</label>
            <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="ps-cod" ${s.enable_cod ? 'checked' : ''} /> Enable Cash on Delivery</label>
          </div>

          <div style="border:1px solid var(--slate-200); padding:12px; border-radius:8px; display:flex; flex-direction:column; gap:10px;">
            <strong style="font-size:0.88rem; color:var(--slate-800);">Order Charges (Turn ON/OFF &amp; Set Amounts in ₹)</strong>
            <div class="form-grid">
              <div class="form-field">
                <label style="display:flex; align-items:center; gap:6px;"><input type="checkbox" id="ps-cod-fee-on" ${s.enable_cod_fee !== 0 ? 'checked' : ''} /> COD Extra Fee (₹)</label>
                <input type="number" id="ps-cod-fee" min="0" step="1" value="${s.cod_fee ?? 20}" />
              </div>
              <div class="form-field">
                <label style="display:flex; align-items:center; gap:6px;"><input type="checkbox" id="ps-pack-fee-on" ${s.enable_packing_fee !== 0 ? 'checked' : ''} /> Packing Charge (₹)</label>
                <input type="number" id="ps-pack-fee" min="0" step="1" value="${s.packing_fee ?? 10}" />
              </div>
              <div class="form-field">
                <label style="display:flex; align-items:center; gap:6px;"><input type="checkbox" id="ps-deliv-fee-on" ${s.enable_delivery_fee !== 0 ? 'checked' : ''} /> Delivery Charge (₹)</label>
                <input type="number" id="ps-deliv-fee" min="0" step="1" value="${s.delivery_fee ?? 30}" />
              </div>
              <div class="form-field">
                <label>Free Delivery Above (₹)</label>
                <input type="number" id="ps-free-above" min="0" step="1" value="${s.free_delivery_above ?? 499}" />
              </div>
            </div>
          </div>

          <button type="submit" class="btn btn-primary" ${can('orders:manage') ? '' : 'disabled'}>Save Payment &amp; Charge Settings</button>
        </form>
      </div>

      <div class="panel">
        <div class="panel-header">
          <h3 class="panel-title">Payment History &amp; Verified UPI Transactions (${txs.length})</h3>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Payment Ref</th><th>Order ID</th><th>Gateway Payment ID</th><th>Customer</th><th>Amount</th><th>Method / UPI</th><th>Status</th><th>Verified Via</th><th>Date</th></tr></thead>
            <tbody>
              ${txs.length === 0 ? '<tr><td colspan="9" style="text-align:center; color:var(--slate-500);">No verified gateway transactions yet.</td></tr>' : txs.map((t) => `
                <tr>
                  <td><code>${t.payment_ref}</code></td>
                  <td><strong>${t.order_number || '—'}</strong></td>
                  <td><code style="font-size:0.78rem;">${t.gateway_payment_id}</code></td>
                  <td>${t.customer_name || 'Customer'}<div style="font-size:0.74rem; color:var(--slate-500);">${t.customer_email || ''}</div></td>
                  <td><strong>${fmtINR(t.amount)}</strong></td>
                  <td>${String(t.method || 'upi').toUpperCase()}${t.upi_vpa ? `<div style="font-size:0.74rem; color:var(--slate-500);">${t.upi_vpa}</div>` : ''}</td>
                  <td><span class="badge badge-${t.status === 'PAID' ? 'green' : 'red'}">${t.status}</span></td>
                  <td><span class="badge badge-blue">${t.verified_via}</span></td>
                  <td style="font-size:0.78rem;">${t.created_at}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
        ${pendingIntents.length > 0 ? `
          <h4 style="font-size:0.9rem; font-weight:700; margin:16px 0 8px; color:var(--slate-700);">Pending / Failed Payment Attempts (${pendingIntents.length})</h4>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Payment Ref</th><th>Gateway Order ID</th><th>Customer</th><th>Amount</th><th>Status</th><th>Reason</th><th>Date</th></tr></thead>
              <tbody>
                ${pendingIntents.map((pi) => `
                  <tr>
                    <td><code>${pi.payment_ref}</code></td>
                    <td><code style="font-size:0.76rem;">${pi.gateway_order_id}</code></td>
                    <td>${pi.customer_name || 'Customer'}</td>
                    <td>${fmtINR(pi.amount)}</td>
                    <td><span class="badge badge-${pi.status === 'failed' ? 'red' : 'amber'}">${pi.status.toUpperCase()}</span></td>
                    <td style="font-size:0.78rem; color:var(--slate-600);">${pi.failure_reason || 'Awaiting completion'}</td>
                    <td style="font-size:0.78rem;">${pi.created_at}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : ''}
      </div>
    </div>
  `;

  document.getElementById('payment-settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/payment-settings', {
        method: 'PUT',
        body: JSON.stringify({
          merchant_name: document.getElementById('ps-merchant').value,
          bank_name: document.getElementById('ps-bank').value,
          upi_id: document.getElementById('ps-upi').value,
          qr_image_url: document.getElementById('ps-qr-url').value,
          accepting_orders: document.getElementById('ps-accepting').checked,
          enable_gpay_qr: document.getElementById('ps-gpay').checked,
          enable_phonepe_qr: document.getElementById('ps-phonepe').checked,
          enable_cod: document.getElementById('ps-cod').checked,
          enable_other_upi: document.getElementById('ps-other').checked,
          enable_cod_fee: document.getElementById('ps-cod-fee-on').checked,
          cod_fee: Number(document.getElementById('ps-cod-fee').value || 0),
          enable_packing_fee: document.getElementById('ps-pack-fee-on').checked,
          packing_fee: Number(document.getElementById('ps-pack-fee').value || 0),
          enable_delivery_fee: document.getElementById('ps-deliv-fee-on').checked,
          delivery_fee: Number(document.getElementById('ps-deliv-fee').value || 0),
          free_delivery_above: Number(document.getElementById('ps-free-above').value || 0),
        }),
      });
      showToast('Payment & charge settings saved & synced!');
      renderPaymentsSection();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

window.disableAdminQr = () => {
  const qrInput = document.getElementById('ps-qr-url');
  if (qrInput) qrInput.value = '';
  showToast('Custom QR cleared. Click Save Payment Settings to apply.');
};

window.uploadAdminQr = async () => {
  const fileInput = document.getElementById('ps-qr-file');
  if (!fileInput.files?.[0]) return showToast('Select a QR image first.', 'warning');
  const fd = new FormData();
  fd.append('image', fileInput.files[0]);
  try {
    const data = await api('/api/admin/products/upload-image', { method: 'POST', body: fd });
    document.getElementById('ps-qr-url').value = data.image_url;
    showToast('QR image uploaded! Click Save Payment QR Settings.');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ---------------- 6C. CUSTOMERS CRM ----------------
async function renderCustomersSection() {
  const el = document.getElementById('admin-content');
  const data = await api('/api/admin/customers');
  el.innerHTML = `
    <div class="panel">
      <h3 class="panel-title" style="margin-bottom:12px;">Registered Customers (${data.customers.length})</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Customer</th><th>Gmail</th><th>Mobile</th><th>Sign-In Methods</th><th>Orders</th><th>Total Spend</th><th>Status</th></tr></thead>
          <tbody>
            ${data.customers.length === 0 ? '<tr><td colspan="7">No registered customers yet.</td></tr>' : data.customers.map((c) => `
              <tr>
                <td><strong>${c.full_name}</strong></td>
                <td>${c.email}</td>
                <td>${c.mobile || '-'}</td>
                <td>${JSON.parse(c.auth_providers || '[]').map((p) => `<span class="badge badge-blue">${p}</span>`).join(' ')}</td>
                <td><strong>${c.order_count}</strong></td>
                <td><strong>${fmtINR(c.total_spent)}</strong></td>
                <td><span class="badge badge-${c.is_active ? 'green' : 'red'}">${c.is_active ? 'Active' : 'Disabled'}</span></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// ---------------- 6D. CUSTOMER CARE & SUPPORT DESK ----------------
async function renderSupportSection() {
  const el = document.getElementById('admin-content');
  const [data, brandData] = await Promise.all([
    api('/api/admin/support-tickets'),
    api('/api/admin/brand-settings').catch(() => ({ brand: {} })),
  ]);
  const b = brandData.brand || {};
  el.innerHTML = `
    <div class="panel" style="margin-bottom:18px;">
      <h3 class="panel-title" style="margin-bottom:6px;">Customer Care Contact Details (Shown on Customer Website &amp; Account)</h3>
      <p style="font-size:0.82rem; color:var(--slate-600); margin-bottom:12px;">Enter your real Customer Care phone number, Gmail address, and support hours. Changes appear immediately for customers.</p>
      <form id="support-contact-form" style="display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:10px; align-items:end;">
        <div class="form-field"><label>Customer Care Phone</label><input type="text" id="sc-phone" value="${b.support_phone || ''}" placeholder="+91 98765 43210" /></div>
        <div class="form-field"><label>Customer Care Gmail</label><input type="email" id="sc-email" value="${b.support_email || ''}" placeholder="yourstore@gmail.com" /></div>
        <div class="form-field"><label>Support Hours</label><input type="text" id="sc-hours" value="${b.support_hours || 'Daily 7:00 AM – 10:00 PM'}" /></div>
        <button type="submit" class="btn btn-primary" style="height:40px;">Save Support Contact</button>
      </form>
    </div>

    <div class="panel">
      <h3 class="panel-title" style="margin-bottom:12px;">Customer Care Tickets (${data.tickets.length})</h3>
      ${data.tickets.length === 0 ? '<p style="color:var(--slate-500);">No customer support tickets yet.</p>' : data.tickets.map((t) => `
        <div style="border:1px solid var(--slate-200); border-radius:10px; padding:14px; margin-bottom:12px; background:var(--white);">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:6px;">
            <div><strong>#${t.id} • ${t.subject}</strong> <span style="font-size:0.8rem; color:var(--slate-500);">by ${t.customer_name} (${t.customer_email}${t.customer_phone ? ', ' + t.customer_phone : ''})</span></div>
            <span class="badge badge-${t.status === 'resolved' ? 'green' : t.status === 'in_progress' ? 'blue' : 'amber'}">${t.status.replace('_', ' ')}</span>
          </div>
          <p style="font-size:0.88rem; color:var(--slate-700); margin-bottom:10px;">${t.message}</p>
          ${t.admin_reply ? `<div style="background:var(--green-50); padding:8px 12px; border-radius:6px; font-size:0.82rem; margin-bottom:10px;"><strong>Previous Reply:</strong> ${t.admin_reply}</div>` : ''}
          ${can('orders:manage') ? `
            <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
              <input type="text" id="reply-${t.id}" placeholder="Write reply to customer..." style="flex:1; min-width:200px; padding:7px 10px; border:1px solid var(--slate-300); border-radius:6px;" />
              <select id="tstatus-${t.id}" style="padding:7px 10px; border:1px solid var(--slate-300); border-radius:6px;">
                <option value="open" ${t.status === 'open' ? 'selected' : ''}>Open</option>
                <option value="in_progress" ${t.status === 'in_progress' ? 'selected' : ''}>In Progress</option>
                <option value="resolved" ${t.status === 'resolved' ? 'selected' : ''}>Resolved</option>
              </select>
              <button class="btn btn-primary btn-sm" onclick="replySupportTicket(${t.id})">Send Reply</button>
            </div>
          ` : ''}
        </div>
      `).join('')}
    </div>
  `;

  document.getElementById('support-contact-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/admin/brand-settings', {
        method: 'PUT',
        body: JSON.stringify({
          store_name: b.store_name || 'AKS MiniMart',
          tagline: b.tagline || '10–20 Min Fresh Delivery',
          logo_url: b.logo_url || '',
          delivery_eta_text: b.delivery_eta_text || 'Delivered in 15–20 mins',
          support_phone: document.getElementById('sc-phone').value.trim(),
          support_email: document.getElementById('sc-email').value.trim(),
          support_hours: document.getElementById('sc-hours').value.trim(),
        }),
      });
      applyAdminBrand(res.brand);
      showToast('Customer Care contact saved and synced!');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

window.replySupportTicket = async (id) => {
  const reply = document.getElementById(`reply-${id}`).value.trim();
  const status = document.getElementById(`tstatus-${id}`).value;
  try {
    await api(`/api/admin/support-tickets/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status, admin_reply: reply || undefined }),
    });
    showToast('Customer Care reply sent & customer notified!');
    renderSupportSection();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ---------------- 6E. COUPONS & OFFERS ----------------
async function renderCouponsSection() {
  const el = document.getElementById('admin-content');
  const data = await api('/api/admin/coupons');
  el.innerHTML = `
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(300px, 1fr)); gap:20px;">
      <div class="panel">
        <h3 class="panel-title" style="margin-bottom:12px;">Create Promo Coupon</h3>
        <form id="coupon-create-form" style="display:flex; flex-direction:column; gap:10px;">
          <div class="form-field"><label>Coupon Code *</label><input type="text" id="cp-code" required placeholder="e.g. SAVE100" /></div>
          <div class="form-field"><label>Title *</label><input type="text" id="cp-title" required placeholder="e.g. ₹100 Off Weekend Deal" /></div>
          <div class="form-field"><label>Description</label><input type="text" id="cp-desc" placeholder="Valid on orders above ₹799" /></div>
          <div class="form-grid">
            <div class="form-field"><label>Type</label>
              <select id="cp-type"><option value="amount">Flat ₹ Off</option><option value="percentage">% Off</option></select>
            </div>
            <div class="form-field"><label>Value *</label><input type="number" id="cp-val" required min="1" value="50" /></div>
            <div class="form-field"><label>Min Order (₹)</label><input type="number" id="cp-min" min="0" value="499" /></div>
          </div>
          <button type="submit" class="btn btn-primary" ${can('orders:manage') ? '' : 'disabled'}>Create Coupon</button>
        </form>
      </div>

      <div class="panel">
        <h3 class="panel-title" style="margin-bottom:12px;">Active &amp; Past Coupons (${data.coupons.length})</h3>
        <table>
          <thead><tr><th>Code</th><th>Offer</th><th>Min Order</th><th>Status</th><th>Action</th></tr></thead>
          <tbody>
            ${data.coupons.map((c) => `
              <tr>
                <td><strong>${c.code}</strong></td>
                <td>${c.title} (${c.discount_type === 'percentage' ? c.discount_value + '%' : fmtINR(c.discount_value)})</td>
                <td>${fmtINR(c.min_order)}</td>
                <td><span class="badge badge-${c.is_active ? 'green' : 'slate'}">${c.is_active ? 'Active' : 'Paused'}</span></td>
                <td><button class="btn btn-secondary btn-sm" onclick="toggleCoupon(${c.id})">${c.is_active ? 'Pause' : 'Enable'}</button></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById('coupon-create-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/coupons', {
        method: 'POST',
        body: JSON.stringify({
          code: document.getElementById('cp-code').value,
          title: document.getElementById('cp-title').value,
          description: document.getElementById('cp-desc').value,
          discount_type: document.getElementById('cp-type').value,
          discount_value: document.getElementById('cp-val').value,
          min_order: document.getElementById('cp-min').value,
        }),
      });
      showToast('Coupon created!');
      renderCouponsSection();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

window.toggleCoupon = async (id) => {
  await api(`/api/admin/coupons/${id}/toggle`, { method: 'PATCH' });
  renderCouponsSection();
};

// ---------------- 6F. BRAND, LOGO & CUSTOMER CARE SETTINGS ----------------
async function renderBrandSection() {
  const el = document.getElementById('admin-content');
  const data = await api('/api/admin/brand-settings');
  const b = data.brand || {};

  el.innerHTML = `
    <div class="panel" style="max-width:720px;">
      <h3 class="panel-title" style="margin-bottom:8px;">Brand, Logo &amp; Customer Care Settings</h3>
      <p style="font-size:0.84rem; color:var(--slate-600); margin-bottom:16px;">
        Upload your store logo and configure store branding &amp; Customer Care contact details. Changes appear live across the Customer Website and Admin Dashboard.
      </p>
      <form id="brand-settings-form" style="display:flex; flex-direction:column; gap:12px;">
        <div class="form-grid">
          <div class="form-field"><label>Store Name *</label><input type="text" id="bs-name" value="${b.store_name || 'AKS MiniMart'}" required /></div>
          <div class="form-field"><label>Tagline / Banner</label><input type="text" id="bs-tagline" value="${b.tagline || ''}" placeholder="10–20 Min Fresh Delivery" /></div>
        </div>
        <div class="form-field">
          <label>Store Logo Image</label>
          <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
            <input type="text" id="bs-logo-url" value="${b.logo_url || ''}" placeholder="Upload logo or paste image URL" style="flex:1;" />
            <input type="file" id="bs-logo-file" accept="image/*" style="font-size:0.8rem;" />
            <button type="button" class="btn btn-secondary btn-sm" onclick="uploadBrandLogo()">Upload Logo</button>
          </div>
          ${b.logo_url ? `<img src="${b.logo_url}" style="width:64px; height:64px; object-fit:contain; margin-top:8px; border:1px solid var(--slate-200); border-radius:8px; padding:4px;" />` : ''}
        </div>

        <h4 style="font-size:0.92rem; font-weight:700; color:var(--green-800); margin-top:6px;">Customer Care Details (Shown on Website)</h4>
        <div class="form-grid">
          <div class="form-field"><label>Customer Care Phone</label><input type="text" id="bs-phone" value="${b.support_phone || ''}" /></div>
          <div class="form-field"><label>Customer Care Email</label><input type="email" id="bs-email" value="${b.support_email || ''}" /></div>
          <div class="form-field"><label>Support Hours</label><input type="text" id="bs-hours" value="${b.support_hours || ''}" /></div>
          <div class="form-field"><label>Delivery ETA Text</label><input type="text" id="bs-eta" value="${b.delivery_eta_text || ''}" /></div>
        </div>

        <button type="submit" class="btn btn-primary">Save Brand &amp; Customer Care Settings</button>
      </form>
    </div>
  `;

  document.getElementById('brand-settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/admin/brand-settings', {
        method: 'PUT',
        body: JSON.stringify({
          store_name: document.getElementById('bs-name').value,
          tagline: document.getElementById('bs-tagline').value,
          logo_url: document.getElementById('bs-logo-url').value,
          support_phone: document.getElementById('bs-phone').value,
          support_email: document.getElementById('bs-email').value,
          support_hours: document.getElementById('bs-hours').value,
          delivery_eta_text: document.getElementById('bs-eta').value,
        }),
      });
      applyAdminBrand(res.brand);
      showToast('Brand Logo & Customer Care settings saved and synced!');
      renderBrandSection();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

window.uploadBrandLogo = async () => {
  const fileInput = document.getElementById('bs-logo-file');
  if (!fileInput.files?.[0]) return showToast('Select a logo image first.', 'warning');
  const fd = new FormData();
  fd.append('image', fileInput.files[0]);
  try {
    const data = await api('/api/admin/products/upload-image', { method: 'POST', body: fd });
    document.getElementById('bs-logo-url').value = data.image_url;
    showToast('Logo uploaded! Click Save Brand & Customer Care Settings.');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ---------------- 7. STAFF & ROLES (SUPER ADMIN) ----------------
async function renderStaffSection() {
  const el = document.getElementById('admin-content');
  if (adminState.user.role !== 'super_admin') {
    el.innerHTML = `<div class="panel"><p style="color:var(--red-600);">Only Super Admin can manage staff accounts.</p></div>`;
    return;
  }
  const data = await api('/api/auth/admin/users');
  el.innerHTML = `
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(320px, 1fr)); gap:20px;">
      <div class="panel">
        <h3 class="panel-title" style="margin-bottom:12px;">Create Staff Account</h3>
        <form id="create-staff-form" style="display:flex; flex-direction:column; gap:10px;">
          <div class="form-field"><label>Full Name *</label><input type="text" id="st-name" required placeholder="e.g. Priya Sharma" /></div>
          <div class="form-field"><label>Username *</label><input type="text" id="st-user" required placeholder="e.g. priya_inv" /></div>
          <div class="form-field"><label>Work Email (for 2FA/Recovery)</label><input type="email" id="st-email" placeholder="priya@gmail.com" /></div>
          <div class="form-field"><label>Strong Password *</label><input type="password" id="st-pw" required placeholder="Min 8 chars, upper, lower, number, symbol" /></div>
          <div class="form-field"><label>Role *</label>
            <select id="st-role">
              <option value="inventory_manager">Inventory Manager (Scan, Add Products, Stock, Suppliers)</option>
              <option value="store_manager">Store Manager (Approve & Publish, Prices, Orders)</option>
              <option value="staff">Staff (View Products & Orders)</option>
            </select>
          </div>
          <label style="display:flex; align-items:center; gap:8px; font-size:0.84rem;">
            <input type="checkbox" id="st-2fa" /> Enable Email OTP 2FA for this staff account
          </label>
          <button type="submit" class="btn btn-primary">Create Staff Account</button>
        </form>
      </div>

      <div class="panel">
        <h3 class="panel-title" style="margin-bottom:12px;">Admin &amp; Staff Users (${data.users.length})</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Username</th><th>Role</th><th>2FA</th><th>Status</th><th>Action</th></tr></thead>
            <tbody>
              ${data.users.map((u) => `
                <tr>
                  <td><strong>${u.username}</strong><div style="font-size:0.75rem; color:var(--slate-500);">${u.full_name}</div></td>
                  <td><span class="badge badge-blue">${u.role}</span></td>
                  <td>${u.two_factor_enabled ? '<span class="badge badge-green">Enabled</span>' : '<span class="badge badge-slate">Off</span>'}</td>
                  <td><span class="badge badge-${u.is_active ? 'green' : 'red'}">${u.is_active ? 'Active' : 'Disabled'}</span></td>
                  <td>
                    ${u.id !== adminState.user.id ? `
                      <div style="display:flex; gap:6px; flex-wrap:wrap;">
                        <button class="btn btn-secondary btn-sm" onclick="toggleStaffActive(${u.id}, ${!u.is_active})">${u.is_active ? 'Disable' : 'Enable'}</button>
                        <button class="btn btn-danger btn-sm" onclick="deleteAdminUser(${u.id}, '${String(u.username).replace(/'/g, '')}')">🗑️ Remove</button>
                      </div>
                    ` : '<small>Current</small>'}
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  document.getElementById('create-staff-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          full_name: document.getElementById('st-name').value.trim(),
          username: document.getElementById('st-user').value.trim(),
          email: document.getElementById('st-email').value.trim() || null,
          password: document.getElementById('st-pw').value,
          role: document.getElementById('st-role').value,
          enable_2fa: document.getElementById('st-2fa').checked,
        }),
      });
      showToast('Staff account created!');
      renderStaffSection();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

window.toggleStaffActive = async (id, nextActive) => {
  await api(`/api/auth/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify({ is_active: nextActive }) });
  showToast('Staff account updated.');
  renderStaffSection();
};

window.deleteAdminUser = async (id, username) => {
  if (!confirm(`Permanently remove admin/staff user "${username}"?`)) return;
  try {
    await api(`/api/auth/admin/users/${id}`, { method: 'DELETE' });
    showToast(`Removed user "${username}".`);
    renderStaffSection();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// ---------------- 8. AUDIT LOGS ----------------
async function renderAuditSection() {
  const el = document.getElementById('admin-content');
  const data = await api('/api/admin/audit-logs');
  el.innerHTML = `
    <div class="panel">
      <h3 class="panel-title" style="margin-bottom:12px;">Admin Audit Logs</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Timestamp</th><th>User</th><th>Role</th><th>Action</th><th>Entity</th><th>Details</th></tr></thead>
          <tbody>
            ${data.logs.map((l) => `
              <tr>
                <td>${l.created_at}</td>
                <td><strong>${l.admin_username || 'system'}</strong></td>
                <td><span class="badge badge-slate">${l.admin_role || '-'}</span></td>
                <td>${l.action}</td>
                <td>${l.entity_type} #${l.entity_id || '-'}</td>
                <td style="max-width:300px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;"><code>${l.new_values || '-'}</code></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// Auto-restore session or show Initial Super Admin Setup wizard
(async function initAdmin() {
  if (adminState.token) {
    try {
      const data = await api('/api/auth/me');
      adminState.user = data.user;
      enterAdminShell();
      return;
    } catch (_) {
      localStorage.removeItem('aks_admin_token');
      adminState.token = null;
    }
  }
  try {
    const status = await fetch('/api/auth/setup-status').then((r) => r.json());
    if (status.needs_setup) {
      document.getElementById('setup-view').style.display = 'flex';
      document.getElementById('login-view').style.display = 'none';
    } else {
      document.getElementById('setup-view').style.display = 'none';
      document.getElementById('login-view').style.display = 'flex';
    }
  } catch (_) {
    document.getElementById('login-view').style.display = 'flex';
  }
})();

