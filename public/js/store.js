const state = {
  categories: [],
  products: [],
  serviceAreas: [],
  activeCategory: 'all',
  search: '',
  sort: 'popular',
  location: localStorage.getItem('aks_location') || 'Map Pin',
  cart: JSON.parse(localStorage.getItem('aks_cart') || '[]'),
  pinnedLat: null,
  pinnedLng: null,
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
  setTimeout(() => el.remove(), 3500);
}

function saveCart() {
  localStorage.setItem('aks_cart', JSON.stringify(state.cart));
  renderCart();
}

function getCartQty(productId, variantId = null) {
  const item = state.cart.find((c) => c.product_id === productId && (c.variant_id || null) === variantId);
  return item ? item.quantity : 0;
}

function addToCart(product, variant = null) {
  if (!product.available_for_location) {
    showToast(`Not deliverable to ${state.location}.`, 'warning');
    return;
  }
  if (product.available_stock <= 0) {
    showToast(`${product.name} is currently out of stock.`, 'error');
    return;
  }

  const variantId = variant ? variant.id : null;
  const existing = state.cart.find((c) => c.product_id === product.id && (c.variant_id || null) === variantId);

  if (existing) {
    if (existing.quantity + 1 > product.available_stock) {
      showToast(`Only ${product.available_stock} available in stock.`, 'warning');
      return;
    }
    existing.quantity += 1;
    existing.selling_price = variant ? variant.selling_price : product.selling_price;
  } else {
    state.cart.push({
      product_id: product.id,
      variant_id: variantId,
      name: variant ? `${product.name} (${variant.variant_name})` : product.name,
      selling_price: variant ? variant.selling_price : product.selling_price,
      image_url: product.image_url || '/images/cat-minimart.png',
      weight_label: product.weight ? `${product.weight} ${product.weight_unit || ''}` : '',
      quantity: 1,
    });
  }
  saveCart();
  renderProducts();
  showToast(`Added ${product.name} to cart.`);
}

function updateCartQty(productId, variantId, delta) {
  const idx = state.cart.findIndex((c) => c.product_id === productId && (c.variant_id || null) === variantId);
  if (idx === -1) return;
  const prod = state.products.find((p) => p.id === productId);
  const nextQty = state.cart[idx].quantity + delta;

  if (nextQty <= 0) {
    state.cart.splice(idx, 1);
  } else if (prod && nextQty > prod.available_stock) {
    showToast(`Only ${prod.available_stock} left in stock.`, 'warning');
    return;
  } else {
    state.cart[idx].quantity = nextQty;
  }
  saveCart();
  renderProducts();
}

async function loadServiceAreas() {
  try {
    const res = await fetch('/api/public/service-areas');
    const data = await res.json();
    state.serviceAreas = data.service_areas || [];
    const sel = document.getElementById('location-select');
    if (sel) {
      sel.innerHTML = state.serviceAreas
        .map((a) => `<option value="${a.name}" ${a.name === state.location ? 'selected' : ''}>${a.name}${a.status !== 'active' ? ' (Coming Soon)' : ''}</option>`)
        .join('');
    }
  } catch (_) {}
}

async function loadCategories() {
  const res = await fetch('/api/public/categories');
  const data = await res.json();
  state.categories = data.categories || [];

  const nav = document.getElementById('category-nav');
  nav.innerHTML = `<button class="nav-pill ${state.activeCategory === 'all' ? 'active' : ''}" data-category="all">All Categories</button>` +
    state.categories.map((c) => `<button class="nav-pill ${state.activeCategory === c.slug ? 'active' : ''}" data-category="${c.slug}">${c.name}</button>`).join('');

  nav.querySelectorAll('.nav-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeCategory = btn.dataset.category;
      loadCategories();
      loadCatalog();
    });
  });

  const grid = document.getElementById('category-cards');
  grid.innerHTML = state.categories.map((c) => `
    <div class="category-card ${state.activeCategory === c.slug ? 'active' : ''}" data-slug="${c.slug}">
      <img src="${c.image_url || '/images/cat-minimart.png'}" alt="${c.name}" loading="lazy" />
      <span>${c.name}</span>
      <small style="color:var(--slate-500); font-size:0.76rem;">${c.active_product_count || 0} ${c.active_product_count === 1 ? 'item' : 'items'}</small>
    </div>
  `).join('');

  grid.querySelectorAll('.category-card').forEach((card) => {
    card.addEventListener('click', () => {
      state.activeCategory = state.activeCategory === card.dataset.slug ? 'all' : card.dataset.slug;
      loadCategories();
      loadCatalog();
      document.getElementById('catalog-section').scrollIntoView({ behavior: 'smooth' });
    });
  });
}

async function loadCatalog() {
  const params = new URLSearchParams({
    category: state.activeCategory,
    search: state.search,
    sort: state.sort,
    location: state.location,
  });
  const res = await fetch(`/api/public/catalog?${params.toString()}`);
  const data = await res.json();
  state.products = data.products || [];

  const banner = document.getElementById('location-banner');
  if (banner) {
    if (!data.location_serviceable) {
      banner.style.display = 'block';
      banner.textContent = `Delivery to ${state.location} is coming soon.`;
    } else {
      banner.style.display = 'none';
    }
  }

  // Sync cart prices with latest backend prices
  let changed = false;
  state.cart.forEach((c) => {
    const fresh = state.products.find((p) => p.id === c.product_id);
    if (fresh && !c.variant_id && fresh.selling_price !== c.selling_price) {
      c.selling_price = fresh.selling_price;
      changed = true;
    }
  });
  if (changed) saveCart();

  const heading = document.getElementById('catalog-heading');
  if (state.activeCategory === 'all') {
    heading.textContent = state.search ? `Search Results for "${state.search}"` : 'Popular Products';
  } else {
    const cat = state.categories.find((c) => c.slug === state.activeCategory);
    heading.textContent = cat ? cat.name : 'Products';
  }

  renderProducts();
}

function renderProducts() {
  const grid = document.getElementById('product-grid');
  if (state.products.length === 0) {
    grid.innerHTML = `<div style="grid-column:1/-1; text-align:center; padding:48px 20px; background:var(--white); border-radius:12px; border:1px solid var(--slate-200);">
      <p style="font-size:1.05rem; font-weight:600; color:var(--slate-700);">No active products found.</p>
      <p style="font-size:0.88rem; color:var(--slate-500); margin-top:4px;">Try clearing your search or selecting another category.</p>
    </div>`;
    return;
  }

  grid.innerHTML = state.products.map((p) => {
    const qty = getCartQty(p.id, null);
    const hasMrpDiscount = p.mrp && p.mrp > p.selling_price;
    const discPct = hasMrpDiscount ? Math.round(((p.mrp - p.selling_price) / p.mrp) * 100) : 0;
    const stockBadge = !p.available_for_location
      ? `<span class="badge badge-amber">Unavailable in ${state.location}</span>`
      : p.available_stock <= 0
      ? `<span class="badge badge-red">Out of Stock</span>`
      : p.low_stock
      ? `<span class="badge badge-amber">Only ${p.available_stock} left</span>`
      : `<span class="badge badge-green">In Stock (${p.available_stock})</span>`;

    return `
      <article class="product-card" data-product-id="${p.id}">
        ${discPct > 0 ? `<span class="deal-pill">${discPct}% OFF</span>` : `<span class="deal-pill" style="background:var(--green-800);">Fresh Pick</span>`}
        <button type="button" class="wishlist-btn" title="Save Product" onclick="toggleWishlist(${p.id}, this)">🤍</button>
        <div>
          <div class="product-img-wrap" onclick="openProductModal(${p.id})">
            <img src="${p.image_url || '/images/cat-minimart.png'}" alt="${p.name}" loading="lazy" onerror="this.src='/images/cat-minimart.png'" />
          </div>
          <div class="product-brand">${p.brand || p.category_name || 'AKS MiniMart'}</div>
          <h3 class="product-name" onclick="openProductModal(${p.id})">${p.name}</h3>
          <div class="product-weight">${p.weight ? `${p.weight} ${p.weight_unit || ''}` : (p.stock_unit || '')}</div>
        </div>
        <div>
          <div style="margin-bottom:6px;">${stockBadge}</div>
          <div class="price-row" style="align-items:center;">
            ${hasMrpDiscount ? `<span class="price-mrp">${fmtINR(p.mrp)}</span>` : ''}
            <span class="price-pill">${fmtINR(p.selling_price)}</span>
          </div>
          ${qty > 0 ? `
            <div class="qty-stepper">
              <button onclick="updateCartQty(${p.id}, null, -1)" aria-label="Decrease quantity">−</button>
              <span>${qty}</span>
              <button onclick="updateCartQty(${p.id}, null, 1)" aria-label="Increase quantity">+</button>
            </div>
          ` : `
            <button class="btn btn-primary btn-sm" style="width:100%;" ${(!p.available_for_location || p.available_stock <= 0) ? 'disabled' : ''} onclick="addToCartById(${p.id})">
              ${p.available_stock <= 0 ? 'Out of Stock' : 'Add to Cart'}
            </button>
          `}
        </div>
      </article>
    `;
  }).join('');
}

window.addToCartById = (id) => {
  const prod = state.products.find((p) => p.id === id);
  if (prod) addToCart(prod);
};

window.openProductModal = async (id) => {
  const res = await fetch(`/api/public/products/${id}`);
  if (!res.ok) return showToast('Product could not be loaded.', 'error');
  const { product, related } = await res.json();

  const img = product.images && product.images[0] ? product.images[0].image_url : '/images/cat-minimart.png';
  const hasMrp = product.mrp && product.mrp > product.selling_price;

  const modal = document.getElementById('product-modal-content');
  modal.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
      <span class="badge badge-green">${product.category_name || 'Mini Mart'}</span>
      <button onclick="closeProductModal()" style="font-size:1.3rem; color:var(--slate-500);">✕</button>
    </div>
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(240px, 1fr)); gap:22px;">
      <div style="background:var(--slate-100); border-radius:12px; padding:16px; display:flex; align-items:center; justify-content:center;">
        <img src="${img}" alt="${product.name}" style="max-height:260px; max-width:100%; object-fit:contain;" />
      </div>
      <div>
        <div style="font-size:0.8rem; font-weight:700; color:var(--slate-500); text-transform:uppercase;">${product.brand || 'AKS MiniMart'}</div>
        <h2 style="font-size:1.45rem; font-weight:800; margin:4px 0;">${product.name}</h2>
        <div style="color:var(--slate-600); font-size:0.9rem; margin-bottom:12px;">
          ${product.weight ? `${product.weight} ${product.weight_unit || ''}` : ''} ${product.packaging_type ? `• ${product.packaging_type}` : ''}
        </div>
        <div class="price-row">
          <span class="price-current" style="font-size:1.5rem;">${fmtINR(product.selling_price)}</span>
          ${hasMrp ? `<span class="price-mrp" style="font-size:1rem;">${fmtINR(product.mrp)}</span>` : ''}
        </div>
        <div style="margin-bottom:14px;">
          ${product.available_stock > 0
            ? `<span class="badge badge-green">In Stock (${product.available_stock} ${product.stock_unit})</span>`
            : `<span class="badge badge-red">Out of Stock</span>`}
        </div>
        <p style="font-size:0.9rem; color:var(--slate-700); margin-bottom:12px;">${product.description || 'Fresh quality product from AKS MiniMart.'}</p>
        ${product.ingredients ? `<p style="font-size:0.82rem; color:var(--slate-600); margin-bottom:8px;"><strong>Ingredients:</strong> ${product.ingredients}</p>` : ''}
        ${product.manufacturer ? `<p style="font-size:0.82rem; color:var(--slate-600); margin-bottom:14px;"><strong>Manufacturer:</strong> ${product.manufacturer}</p>` : ''}
        <button class="btn btn-primary" ${product.available_stock <= 0 ? 'disabled' : ''} onclick="addToCartById(${product.id}); closeProductModal();">
          Add to Cart
        </button>
      </div>
    </div>
    ${related && related.length ? `
      <div style="margin-top:22px; padding-top:16px; border-top:1px solid var(--slate-200);">
        <h4 style="font-size:0.95rem; font-weight:700; margin-bottom:10px;">Related Products</h4>
        <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(140px, 1fr)); gap:10px;">
          ${related.map((r) => `
            <div onclick="openProductModal(${r.id})" style="border:1px solid var(--slate-200); border-radius:8px; padding:8px; cursor:pointer;">
              <img src="${r.image_url || '/images/cat-minimart.png'}" alt="${r.name}" style="width:100%; height:70px; object-fit:contain;" />
              <div style="font-size:0.82rem; font-weight:600; margin-top:4px;">${r.name}</div>
              <div style="font-size:0.85rem; font-weight:700; color:var(--green-800);">${fmtINR(r.selling_price)}</div>
            </div>
          `).join('')}
        </div>
      </div>
    ` : ''}
  `;
  document.getElementById('product-modal-overlay').classList.add('open');
};

window.closeProductModal = () => {
  document.getElementById('product-modal-overlay').classList.remove('open');
};

window.toggleWishlist = async (productId, btn) => {
  const token = localStorage.getItem('aks_customer_token');
  if (!token) {
    showToast('Sign in to save products to your wishlist.', 'warning');
    return;
  }
  try {
    const res = await fetch(`/api/customer/account/saved-products/${productId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    if (res.ok && btn) {
      btn.textContent = data.saved ? '❤️' : '🤍';
      showToast(data.saved ? 'Saved to your wishlist!' : 'Removed from wishlist.');
    }
  } catch (_) {}
};

function renderCart() {
  const totalCount = state.cart.reduce((s, c) => s + c.quantity, 0);
  document.getElementById('cart-count').textContent = totalCount;
  const mobBadge = document.getElementById('mobile-cart-count');
  if (mobBadge) mobBadge.textContent = totalCount;

  const list = document.getElementById('cart-items-list');
  if (state.cart.length === 0) {
    list.innerHTML = `<div style="text-align:center; padding:40px 10px; color:var(--slate-500);">Your cart is empty. Add fresh essentials from the store!</div>`;
    document.getElementById('proceed-checkout-btn').disabled = true;
  } else {
    document.getElementById('proceed-checkout-btn').disabled = false;
    list.innerHTML = state.cart.map((c) => `
      <div style="display:flex; gap:12px; align-items:center; padding:10px 0; border-bottom:1px solid var(--slate-200);">
        <img src="${c.image_url}" alt="${c.name}" style="width:52px; height:52px; object-fit:contain; border-radius:8px; border:1px solid var(--slate-200);" />
        <div style="flex:1;">
          <div style="font-weight:600; font-size:0.9rem;">${c.name}</div>
          <div style="font-size:0.78rem; color:var(--slate-500);">${c.weight_label} • ${fmtINR(c.selling_price)}</div>
        </div>
        <div class="qty-stepper" style="min-width:90px;">
          <button onclick="updateCartQty(${c.product_id}, ${c.variant_id || 'null'}, -1)">−</button>
          <span>${c.quantity}</span>
          <button onclick="updateCartQty(${c.product_id}, ${c.variant_id || 'null'}, 1)">+</button>
        </div>
      </div>
    `).join('');
  }

  const subtotal = state.cart.reduce((s, c) => s + c.selling_price * c.quantity, 0);
  const delivery = subtotal > 0 && subtotal < 499 ? 30 : 0;
  document.getElementById('cart-subtotal').textContent = fmtINR(subtotal);
  document.getElementById('cart-delivery').textContent = delivery === 0 ? 'FREE' : fmtINR(delivery);
  document.getElementById('cart-total').textContent = fmtINR(subtotal + delivery);
}

// Event Listeners
document.getElementById('open-cart-btn').addEventListener('click', () => {
  document.getElementById('cart-drawer-overlay').classList.add('open');
});
document.getElementById('close-cart-btn').addEventListener('click', () => {
  document.getElementById('cart-drawer-overlay').classList.remove('open');
});
document.getElementById('hero-shop-btn').addEventListener('click', () => {
  document.getElementById('catalog-section').scrollIntoView({ behavior: 'smooth' });
});
const locSelect = document.getElementById('location-select');
if (locSelect) {
  locSelect.addEventListener('change', (e) => {
    state.location = e.target.value;
    localStorage.setItem('aks_location', state.location);
    loadCatalog();
  });
}
document.getElementById('sort-select').addEventListener('change', (e) => {
  state.sort = e.target.value;
  loadCatalog();
});

let searchTimer;
document.getElementById('search-input').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.search = e.target.value;
    loadCatalog();
  }, 250);
});

let deliveryMap = null;
let deliveryMarker = null;
let mapEngine = null; // 'google' | 'leaflet'
let googleMapsPromise = null;
let autoGpsTried = false;
let publicZonesCache = [];

async function ensureMapEngine() {
  if (mapEngine) return mapEngine;
  try {
    const cfg = await fetch('/api/public/maps-config').then((r) => r.json());
    if (cfg && cfg.google_maps_api_key) {
      if (!window.google || !window.google.maps) {
        if (!googleMapsPromise) {
          googleMapsPromise = new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(cfg.google_maps_api_key)}&libraries=places`;
            s.async = true;
            s.onload = () => resolve();
            s.onerror = () => reject(new Error('Google Maps failed to load'));
            document.head.appendChild(s);
          });
        }
        await googleMapsPromise;
      }
      if (window.google && window.google.maps) {
        mapEngine = 'google';
        return mapEngine;
      }
    }
  } catch (_) {}
  mapEngine = 'leaflet';
  return mapEngine;
}

let storePaymentSettings = {
  accepting_orders: 1,
  enable_cod_fee: 1,
  cod_fee: 20,
  enable_packing_fee: 1,
  packing_fee: 10,
  enable_delivery_fee: 1,
  delivery_fee: 30,
  free_delivery_above: 499,
};

function computeClientCharges(zoneEval) {
  const subtotal = state.cart.reduce((s, c) => s + c.selling_price * c.quantity, 0);
  const ps = storePaymentSettings || {};
  const method = document.getElementById('payment-method')?.value || '';
  const packingFee = ps.enable_packing_fee !== 0 ? Math.max(0, Number(ps.packing_fee ?? 10)) : 0;
  const codFee = method === 'Cash on Delivery' && ps.enable_cod_fee !== 0 ? Math.max(0, Number(ps.cod_fee ?? 20)) : 0;
  let delivery = 0;
  if (ps.enable_delivery_fee !== 0) {
    if (zoneEval && zoneEval.zone) {
      const minFree = Number(zoneEval.zone.min_free_delivery ?? 499);
      delivery = minFree > 0 && subtotal >= minFree ? 0 : Number(zoneEval.zone.delivery_fee ?? 30);
    } else {
      const minFree = Number(ps.free_delivery_above ?? 499);
      const baseFee = Number(ps.delivery_fee ?? 30);
      delivery = minFree > 0 && subtotal >= minFree ? 0 : baseFee;
    }
  }
  const total = Math.round((subtotal + packingFee + codFee + delivery) * 100) / 100;
  return { subtotal, packingFee, codFee, delivery, total };
}

function updateCheckoutSummaryWithZone(zoneEval) {
  const { subtotal, packingFee, codFee, delivery, total } = computeClientCharges(zoneEval);
  const sumEl = document.getElementById('checkout-summary');
  if (sumEl) {
    const pausedBanner = storePaymentSettings.accepting_orders === 0
      ? `<div style="background:#fef2f2; color:#991b1b; border:1px solid #ef4444; padding:8px; border-radius:6px; margin-bottom:8px; font-weight:700;">⏸️ Ordering is currently paused by the store admin.</div>`
      : '';
    sumEl.innerHTML = `
      ${pausedBanner}
      <div style="display:flex; justify-content:space-between;"><span>Items (${state.cart.reduce((s, c) => s + c.quantity, 0)})</span><strong>${fmtINR(subtotal)}</strong></div>
      ${packingFee > 0 ? `<div style="display:flex; justify-content:space-between; margin-top:4px;"><span>Packing Charge</span><strong>${fmtINR(packingFee)}</strong></div>` : ''}
      ${codFee > 0 ? `<div style="display:flex; justify-content:space-between; margin-top:4px; color:var(--amber-600);"><span>Cash on Delivery Fee</span><strong>${fmtINR(codFee)}</strong></div>` : ''}
      <div style="display:flex; justify-content:space-between; margin-top:4px;"><span>Delivery Charge ${zoneEval && zoneEval.zone ? '(' + zoneEval.zone.name + ')' : ''}</span><strong>${delivery === 0 ? 'FREE' : fmtINR(delivery)}</strong></div>
      <div style="display:flex; justify-content:space-between; margin-top:6px; padding-top:6px; border-top:1px solid var(--green-200); font-size:0.98rem;"><span><strong>Total Payable</strong></span><strong>${fmtINR(total)}</strong></div>
    `;
  }
}

async function checkDeliveryZoneForCoords(lat, lng) {
  const statusEl = document.getElementById('delivery-zone-status');
  const placeBtn = document.getElementById('place-order-btn');
  const confirmBtn = document.getElementById('confirm-location-btn');
  try {
    const res = await fetch('/api/public/delivery-zones/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat, lng }),
    });
    const data = await res.json();
    state.zoneServiceable = Boolean(data.serviceable);
    state.zoneInfo = data;
    if (statusEl) {
      statusEl.style.display = 'block';
      if (data.serviceable) {
        statusEl.style.background = 'var(--green-50)';
        statusEl.style.color = 'var(--green-800)';
        statusEl.style.border = '1px solid var(--green-500)';
        statusEl.textContent = data.zone
          ? `✅ ${data.message} (Delivery fee: ₹${data.delivery_fee}, free above ₹${data.min_free_delivery})`
          : `✅ ${data.message}`;
      } else {
        statusEl.style.background = '#fef2f2';
        statusEl.style.color = '#991b1b';
        statusEl.style.border = '1px solid #ef4444';
        statusEl.textContent = `❌ ${data.message}`;
      }
    }
    if (placeBtn) placeBtn.disabled = !data.serviceable;
    if (confirmBtn) confirmBtn.disabled = !data.serviceable;
    updateCheckoutSummaryWithZone(data);
  } catch (_) {}
}

const geocodeCache = new Map();
let pendingDetectedGeo = null;

function formatAccuracyLabel(accuracyM) {
  if (accuracyM === null || accuracyM === undefined || !Number.isFinite(Number(accuracyM))) return '';
  const m = Math.round(Number(accuracyM));
  if (m >= 1000) return `±${(m / 1000).toFixed(1)} km (${m} m)`;
  return `±${m} m`;
}

function getPreciseLocationInstructionsHtml() {
  return `
    <strong>How to enable Precise Location:</strong><br/>
    • <strong>Android (Chrome):</strong> Settings → Location → App permissions → Chrome → Allow &amp; turn ON <em>Use precise location</em>.<br/>
    • <strong>iPhone (Safari/Chrome):</strong> Settings → Privacy &amp; Security → Location Services → Browser → <em>While Using</em> &amp; turn ON <em>Precise Location</em>.
  `;
}

window.applyDetectedAddress = () => {
  if (!pendingDetectedGeo) return;
  const { areaLabel, formattedAddress } = pendingDetectedGeo;
  const locInput = document.getElementById('cust-location');
  const addrInput = document.getElementById('cust-address');
  if (locInput) locInput.value = areaLabel;
  if (addrInput) addrInput.value = formattedAddress;
  state.addressManuallyEdited = false;
  const promptEl = document.getElementById('address-overwrite-prompt');
  if (promptEl) promptEl.style.display = 'none';
  showToast('Address updated from map pin.');
};

window.dismissDetectedAddress = () => {
  const promptEl = document.getElementById('address-overwrite-prompt');
  if (promptEl) promptEl.style.display = 'none';
};

async function reverseGeocodeCoords(lat, lng) {
  const key = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  if (geocodeCache.has(key)) return geocodeCache.get(key);

  if (mapEngine === 'google' && window.google && window.google.maps && window.google.maps.Geocoder) {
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
        source: 'google',
        formatted_address: gResult.formatted_address || '',
        house_number: pick('street_number', 'premise'),
        street: pick('route', 'sublocality_level_2'),
        locality: pick('sublocality_level_1', 'sublocality', 'neighborhood'),
        city: pick('locality', 'administrative_area_level_3'),
        district: pick('administrative_area_level_2'),
        state: pick('administrative_area_level_1'),
        pincode: pick('postal_code'),
      };
      geocodeCache.set(key, parsed);
      return parsed;
    } catch (_) {}
  }

  const resp = await fetch(`/api/public/geocode/reverse?lat=${lat}&lng=${lng}`);
  if (resp.ok) {
    const geo = await resp.json();
    geocodeCache.set(key, geo);
    return geo;
  }
  return null;
}

async function setMapPin(lat, lng, extraPostInfo = null, accuracyM = null) {
  state.pinnedLat = Number(lat.toFixed(6));
  state.pinnedLng = Number(lng.toFixed(6));
  if (accuracyM !== null && Number.isFinite(Number(accuracyM))) {
    state.pinnedAccuracyM = Math.round(Number(accuracyM));
  } else if (accuracyM === null) {
    state.pinnedAccuracyM = null;
  }
  state.locationConfirmed = false;

  const coordsEl = document.getElementById('map-pin-coords');
  const accEl = document.getElementById('map-gps-accuracy');
  if (coordsEl) {
    coordsEl.textContent = `📍 ${state.pinnedLat}, ${state.pinnedLng} (Fetching address...)`;
  }
  if (accEl) {
    if (state.pinnedAccuracyM) {
      const isPoor = state.pinnedAccuracyM > 500;
      accEl.style.color = isPoor ? '#b45309' : 'var(--green-800)';
      accEl.textContent = `Reported Accuracy: ${formatAccuracyLabel(state.pinnedAccuracyM)}${isPoor ? ' • Low accuracy' : ''}`;
    } else {
      accEl.style.color = 'var(--slate-600)';
      accEl.textContent = 'Manual Pin';
    }
  }

  if (deliveryMap) {
    if (mapEngine === 'google') {
      const pos = { lat: state.pinnedLat, lng: state.pinnedLng };
      if (deliveryMarker) {
        deliveryMarker.setPosition(pos);
      } else {
        deliveryMarker = new google.maps.Marker({
          position: pos,
          map: deliveryMap,
          draggable: true,
          title: 'Drag to your exact house / building',
        });
        deliveryMarker.addListener('dragend', () => {
          const p = deliveryMarker.getPosition();
          setMapPin(p.lat(), p.lng(), null, null);
        });
      }
      deliveryMap.panTo(pos);
      if (deliveryMap.getZoom() < 15) deliveryMap.setZoom(16);
    } else {
      if (deliveryMarker) {
        deliveryMarker.setLatLng([state.pinnedLat, state.pinnedLng]);
      } else {
        deliveryMarker = L.marker([state.pinnedLat, state.pinnedLng], { draggable: true }).addTo(deliveryMap);
        deliveryMarker.on('dragend', () => {
          const p = deliveryMarker.getLatLng();
          setMapPin(p.lat, p.lng, null, null);
        });
      }
      deliveryMap.setView([state.pinnedLat, state.pinnedLng], Math.max(deliveryMap.getZoom(), 15));
    }
  }

  checkDeliveryZoneForCoords(state.pinnedLat, state.pinnedLng);

  try {
    const geo = await reverseGeocodeCoords(state.pinnedLat, state.pinnedLng);
    if (geo) {
      const pinCode = (extraPostInfo && extraPostInfo.pincode) || geo.pincode || '';
      const areaParts = [
        (extraPostInfo && extraPostInfo.name) || geo.locality,
        geo.city && geo.city !== geo.locality ? geo.city : '',
        pinCode ? `PIN ${pinCode}` : '',
      ].filter(Boolean);
      const areaLabel = areaParts.join(', ') || geo.district || 'Pinned Location';
      const formattedAddress = geo.formatted_address || areaLabel;

      const locInput = document.getElementById('cust-location');
      const addrInput = document.getElementById('cust-address');
      const previewEl = document.getElementById('structured-address-preview');
      const promptEl = document.getElementById('address-overwrite-prompt');

      const hasManualContent = Boolean(state.addressManuallyEdited && addrInput && addrInput.value.trim());
      if (hasManualContent) {
        pendingDetectedGeo = { areaLabel, formattedAddress };
        if (promptEl) {
          promptEl.style.display = 'flex';
          promptEl.innerHTML = `
            <span>New pin address detected: <strong>${areaLabel}</strong></span>
            <span style="display:flex; gap:6px;">
              <button type="button" class="btn btn-primary btn-sm" onclick="applyDetectedAddress()">Update Address</button>
              <button type="button" class="btn btn-secondary btn-sm" onclick="dismissDetectedAddress()">Keep Mine</button>
            </span>
          `;
        }
      } else {
        if (locInput) locInput.value = areaLabel;
        if (addrInput) addrInput.value = formattedAddress;
        if (promptEl) promptEl.style.display = 'none';
      }

      if (coordsEl) coordsEl.textContent = `📍 ${state.pinnedLat}, ${state.pinnedLng} • ${areaLabel}`;
      if (previewEl) {
        const parts = [
          geo.house_number && `<strong>House:</strong> ${geo.house_number}`,
          geo.street && `<strong>Street:</strong> ${geo.street}`,
          geo.locality && `<strong>Locality:</strong> ${geo.locality}`,
          geo.city && `<strong>City:</strong> ${geo.city}`,
          geo.district && `<strong>District:</strong> ${geo.district}`,
          geo.state && `<strong>State:</strong> ${geo.state}`,
          pinCode && `<strong>PIN:</strong> ${pinCode}`,
        ].filter(Boolean);
        if (parts.length) {
          previewEl.style.display = 'block';
          previewEl.innerHTML = parts.join(' • ');
        }
      }
    }
  } catch (_) {
    if (coordsEl) coordsEl.textContent = `📍 ${state.pinnedLat}, ${state.pinnedLng}`;
  }
}

window.lookupPincodeAndPinMap = async () => {
  const pinInput = document.getElementById('cust-pincode');
  const raw = (pinInput ? pinInput.value : '').trim();
  if (!raw || raw.length < 3) {
    return showToast('Enter a 6-digit Pin Code, street, or Village / Town name.', 'warning');
  }
  const coordsEl = document.getElementById('map-pin-coords');
  const isPin = /^\d{6}$/.test(raw);
  if (coordsEl) coordsEl.textContent = `Searching "${raw}" on map...`;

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

  if (mapEngine === 'google' && window.google && window.google.maps && window.google.maps.Geocoder) {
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
      await setMapPin(loc.lat(), loc.lng(), postInfo, null);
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
        const place = places[0];
        if (!isPin && !postInfo.name) postInfo.name = raw;
        await setMapPin(parseFloat(place.lat), parseFloat(place.lon), postInfo, null);
        showToast(`Pinned ${place.name || raw} on map!`);
        return;
      }
    }
  } catch (_) {}

  showToast(`Could not find "${raw}" on map. Try another spelling or 6-digit Pin Code.`, 'warning');
};

async function loadAndDrawPublicZones() {
  try {
    const res = await fetch('/api/public/delivery-zones');
    const data = await res.json();
    publicZonesCache = data.zones || [];
    if (!deliveryMap) return;
    for (const z of publicZonesCache) {
      if (!Array.isArray(z.polygon) || z.polygon.length < 3) continue;
      const strokeColor = z.status === 'coming_soon' ? '#f59e0b' : (z.color || '#16a34a');
      if (mapEngine === 'google') {
        new google.maps.Polygon({
          paths: z.polygon,
          strokeColor,
          strokeOpacity: 0.85,
          strokeWeight: 2,
          fillColor: strokeColor,
          fillOpacity: 0.14,
          clickable: false,
          map: deliveryMap,
        });
      } else {
        L.polygon(z.polygon.map((p) => [p.lat, p.lng]), {
          color: strokeColor,
          weight: 2,
          fillOpacity: 0.14,
          interactive: false,
        }).addTo(deliveryMap);
      }
    }
  } catch (_) {}
}

async function initDeliveryMap() {
  const mapEl = document.getElementById('delivery-map');
  if (!mapEl) return;

  await ensureMapEngine();
  const startLat = state.pinnedLat || 11.4547;
  const startLng = state.pinnedLng || 77.4422;

  const locInput = document.getElementById('cust-location');
  const addrInput = document.getElementById('cust-address');
  if (locInput && !locInput.dataset.manualBound) {
    locInput.dataset.manualBound = '1';
    locInput.addEventListener('input', () => { state.addressManuallyEdited = true; });
  }
  if (addrInput && !addrInput.dataset.manualBound) {
    addrInput.dataset.manualBound = '1';
    addrInput.addEventListener('input', () => { state.addressManuallyEdited = true; });
  }

  if (!deliveryMap) {
    if (mapEngine === 'google') {
      deliveryMap = new google.maps.Map(mapEl, {
        center: { lat: startLat, lng: startLng },
        zoom: 14,
        mapTypeControl: true,
        streetViewControl: false,
        fullscreenControl: false,
        gestureHandling: 'greedy',
      });
      deliveryMap.addListener('click', (e) => {
        setMapPin(e.latLng.lat(), e.latLng.lng(), null, null);
      });
      const searchInput = document.getElementById('cust-pincode');
      if (searchInput && google.maps.places) {
        const ac = new google.maps.places.Autocomplete(searchInput, { componentRestrictions: { country: 'in' } });
        ac.addListener('place_changed', () => {
          const place = ac.getPlace();
          if (place && place.geometry && place.geometry.location) {
            setMapPin(place.geometry.location.lat(), place.geometry.location.lng(), null, null);
          }
        });
      }
    } else if (window.L) {
      deliveryMap = L.map('delivery-map').setView([startLat, startLng], 13);
      custStreetLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap',
        maxZoom: 19,
      });
      custSatelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
        attribution: '&copy; Esri Satellite',
        maxZoom: 19,
      });
      custStreetLayer.addTo(deliveryMap);
      L.control.layers({ 'Street Map': custStreetLayer, 'Satellite': custSatelliteLayer }, null, { position: 'topright' }).addTo(deliveryMap);
      deliveryMap.on('click', (e) => {
        setMapPin(e.latlng.lat, e.latlng.lng, null, null);
      });
    }
    await loadAndDrawPublicZones();
  }

  if (mapEngine === 'leaflet' && deliveryMap) {
    setTimeout(() => deliveryMap.invalidateSize(), 150);
    setTimeout(() => deliveryMap.invalidateSize(), 450);
  }

  if (!autoGpsTried && !state.pinnedLat && navigator.geolocation) {
    autoGpsTried = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (pos.coords && pos.coords.accuracy <= 2000) {
          state.lastGpsLat = pos.coords.latitude;
          state.lastGpsLng = pos.coords.longitude;
          setMapPin(pos.coords.latitude, pos.coords.longitude, null, pos.coords.accuracy);
        }
      },
      () => {},
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
  }
}

let custStreetLayer = null;
let custSatelliteLayer = null;
let custSatelliteActive = false;

window.toggleCustomerSatellite = () => {
  const btn = document.getElementById('cust-sat-btn');
  if (mapEngine === 'google' && deliveryMap && window.google && window.google.maps) {
    custSatelliteActive = !custSatelliteActive;
    deliveryMap.setMapTypeId(custSatelliteActive ? 'hybrid' : 'roadmap');
    if (btn) btn.textContent = custSatelliteActive ? '🗺️ Street Map' : '🛰️ Satellite';
    return;
  }
  if (deliveryMap && custStreetLayer && custSatelliteLayer) {
    custSatelliteActive = !custSatelliteActive;
    if (custSatelliteActive) {
      if (deliveryMap.hasLayer(custStreetLayer)) deliveryMap.removeLayer(custStreetLayer);
      custSatelliteLayer.addTo(deliveryMap);
    } else {
      if (deliveryMap.hasLayer(custSatelliteLayer)) deliveryMap.removeLayer(custSatelliteLayer);
      custStreetLayer.addTo(deliveryMap);
    }
    if (btn) btn.textContent = custSatelliteActive ? '🗺️ Street Map' : '🛰️ Satellite';
  }
};

window.useCurrentGpsLocation = () => {
  const coordsEl = document.getElementById('map-pin-coords');
  const accEl = document.getElementById('map-gps-accuracy');
  const retryBtn = document.getElementById('cust-retry-gps-btn');
  const helpEl = document.getElementById('map-gps-help');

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
      const lat = pos.coords.latitude;
      const lng = pos.coords.longitude;
      const acc = Math.round(pos.coords.accuracy || 0);
      state.lastGpsLat = lat;
      state.lastGpsLng = lng;
      setMapPin(lat, lng, null, acc);

      if (acc > 500) {
        if (retryBtn) retryBtn.style.display = 'inline-flex';
        if (helpEl) {
          helpEl.style.display = 'block';
          helpEl.innerHTML = `
            <strong>Low GPS Accuracy (${formatAccuracyLabel(acc)}):</strong> Your device returned an approximate network/IP location, not precise GPS. Click <strong>Retry Location</strong> outdoors/near a window, or search &amp; drag the pin manually.<br/>
            ${getPreciseLocationInstructionsHtml()}
          `;
        }
        showToast(`Approximate location only (${formatAccuracyLabel(acc)}). Retry Location or drag pin manually.`, 'warning');
      } else {
        if (retryBtn) retryBtn.style.display = 'inline-flex';
        if (helpEl) helpEl.style.display = 'none';
        showToast(`Location detected (${formatAccuracyLabel(acc)})! Drag pin to fine-tune if needed.`);
      }
    },
    (err) => {
      if (retryBtn) retryBtn.style.display = 'inline-flex';
      let msg = 'Unable to detect GPS location.';
      if (err && err.code === 1) {
        msg = 'Location permission denied. Allow Location in browser settings, then click Retry Location.';
      } else if (err && err.code === 2) {
        msg = 'GPS position unavailable. Turn on device Location/GPS, then click Retry Location or drag the pin.';
      } else if (err && err.code === 3) {
        msg = 'GPS request timed out. Move near a window or outdoors and click Retry Location, or search/tap the map.';
      }
      if (coordsEl) coordsEl.textContent = msg;
      if (accEl) accEl.textContent = 'GPS Unavailable';
      if (helpEl) {
        helpEl.style.display = 'block';
        helpEl.innerHTML = `<strong>${msg}</strong><br/>${getPreciseLocationInstructionsHtml()}`;
      }
      showToast(msg, 'warning');
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
  );
};

window.recenterGpsPin = () => {
  if (state.lastGpsLat && state.lastGpsLng) {
    setMapPin(state.lastGpsLat, state.lastGpsLng, null, state.pinnedAccuracyM);
  } else {
    window.useCurrentGpsLocation();
  }
};

window.toggleFullscreenMap = () => {
  const wrap = document.getElementById('checkout-map-wrapper');
  const btn = document.getElementById('map-fullscreen-btn');
  if (!wrap) return;
  const active = wrap.classList.toggle('map-fullscreen-active');
  if (btn) btn.textContent = active ? '✕ Done Map' : '⛶ Full Map';
  if (mapEngine === 'leaflet' && deliveryMap) {
    setTimeout(() => deliveryMap.invalidateSize(), 150);
  }
};

window.confirmDeliveryLocation = async () => {
  const name = document.getElementById('cust-name').value.trim();
  const phone = document.getElementById('cust-phone').value.trim();
  const loc = document.getElementById('cust-location').value.trim();
  const addr = document.getElementById('cust-address').value.trim();
  const landmark = document.getElementById('cust-landmark').value.trim();
  const instructions = document.getElementById('cust-instructions').value.trim();

  if (!state.pinnedLat || !state.pinnedLng) {
    return showToast('Please pin your delivery location on the map first.', 'warning');
  }
  if (state.zoneServiceable === false) {
    return showToast('Sorry! Delivery is not currently available at your selected location. This area is coming soon.', 'error');
  }
  if (!name || !phone || !addr) {
    return showToast('Please enter your name, mobile number, and delivery address.', 'warning');
  }

  const token = localStorage.getItem('aks_customer_token');
  if (token) {
    try {
      await fetch('/api/customer/account/addresses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          label: 'Confirmed Map Pin',
          recipient_name: name,
          phone,
          delivery_location: loc || 'Map Pin',
          address_line: addr,
          lat: state.pinnedLat,
          lng: state.pinnedLng,
          accuracy_m: state.pinnedAccuracyM || null,
          landmark: landmark || null,
          delivery_instructions: instructions || null,
          is_default: true,
        }),
      });
    } catch (_) {}
  }
  state.locationConfirmed = true;
  const confirmBtn = document.getElementById('confirm-location-btn');
  if (confirmBtn) confirmBtn.textContent = '✅ Delivery Location Confirmed & Saved!';
  showToast('Delivery location confirmed and saved to your profile!');
};

let gatewayConfigured = false;
let razorpayScriptPromise = null;

function ensureRazorpayLoaded() {
  if (window.Razorpay) return Promise.resolve();
  if (!razorpayScriptPromise) {
    razorpayScriptPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://checkout.razorpay.com/v1/checkout.js';
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('Unable to load Razorpay UPI Checkout.'));
      document.head.appendChild(s);
    });
  }
  return razorpayScriptPromise;
}

window.continueWithGoogleFromCheckout = () => {
  localStorage.setItem('aks_redirect_checkout', '1');
  window.location.href = '/api/customer/auth/google/start';
};

window.handlePaymentMethodChange = async () => {
  const sel = document.getElementById('payment-method');
  const method = sel ? sel.value : '';
  const qrBox = document.getElementById('upi-qr-box');
  const placeBtn = document.getElementById('place-order-btn');
  const { total } = computeClientCharges(state.zoneInfo);
  updateCheckoutSummaryWithZone(state.zoneInfo);

  if (method === 'UPI Gateway') {
    if (qrBox) {
      qrBox.style.display = 'block';
      document.getElementById('upi-qr-title').textContent = `Pay Exact Amount ${fmtINR(total)} via UPI`;
      document.getElementById('upi-id-text').textContent = gatewayConfigured
        ? 'Supports Google Pay, PhonePe, Paytm & any UPI app. Order confirms automatically after server-side payment verification.'
        : 'UPI Gateway keys (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured on the server yet.';
    }
    if (placeBtn) placeBtn.textContent = `Pay ${fmtINR(total)} via UPI →`;
  } else {
    if (qrBox) qrBox.style.display = 'none';
    if (placeBtn) placeBtn.textContent = `Place Order (${fmtINR(total)} COD)`;
  }
  if (placeBtn && storePaymentSettings.accepting_orders === 0) {
    placeBtn.disabled = true;
    placeBtn.textContent = 'Ordering Paused by Admin';
  }
};

async function loadCheckoutPaymentOptions() {
  const sel = document.getElementById('payment-method');
  if (!sel) return;
  try {
    const res = await fetch('/api/public/payment-settings');
    const data = await res.json();
    const ps = data.payment_settings || {};
    storePaymentSettings = ps;
    gatewayConfigured = Boolean(data.gateway_configured);
    const opts = [];
    if (ps.enable_gpay_qr || ps.enable_phonepe_qr || ps.enable_other_upi) {
      opts.push('<option value="UPI Gateway">UPI (Google Pay / PhonePe / Paytm — Auto-Verified)</option>');
    }
    if (ps.enable_cod) opts.push('<option value="Cash on Delivery">Cash on Delivery (COD)</option>');
    sel.innerHTML = opts.length ? opts.join('') : '<option value="">No payment method enabled by Admin</option>';
    document.getElementById('place-order-btn').disabled = opts.length === 0 || ps.accepting_orders === 0;
  } catch (_) {}
}

async function openCheckoutModal() {
  document.getElementById('cart-drawer-overlay').classList.remove('open');
  document.getElementById('order-confirmation').style.display = 'none';
  document.getElementById('checkout-modal-overlay').classList.add('open');

  const token = localStorage.getItem('aks_customer_token');
  let loggedInCustomer = null;
  if (token) {
    try {
      const meRes = await fetch('/api/customer/auth/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (meRes.ok) {
        const meData = await meRes.json();
        loggedInCustomer = meData.customer;
      }
    } catch (_) {}
  }

  const loginGate = document.getElementById('checkout-login-required');
  const form = document.getElementById('checkout-form');

  if (!loggedInCustomer) {
    loginGate.style.display = 'block';
    form.style.display = 'none';
    return;
  }

  loginGate.style.display = 'none';
  form.style.display = 'flex';
  if (!document.getElementById('cust-name').value) {
    document.getElementById('cust-name').value = loggedInCustomer.full_name || '';
  }
  if (!document.getElementById('cust-phone').value && loggedInCustomer.mobile) {
    document.getElementById('cust-phone').value = loggedInCustomer.mobile;
  }

  await loadCheckoutPaymentOptions();
  updateCheckoutSummaryWithZone(state.zoneInfo);
  initDeliveryMap();
  handlePaymentMethodChange();
}

document.getElementById('proceed-checkout-btn').addEventListener('click', openCheckoutModal);

document.getElementById('close-checkout-btn').addEventListener('click', () => {
  document.getElementById('checkout-modal-overlay').classList.remove('open');
});

document.getElementById('checkout-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const token = localStorage.getItem('aks_customer_token');
  if (!token) {
    showToast('Please sign in to place an order.', 'warning');
    openCheckoutModal();
    return;
  }

  if (state.zoneServiceable === false) {
    showToast('Sorry! Delivery is not currently available at your selected location. This area is coming soon.', 'error');
    return;
  }

  const btn = document.getElementById('place-order-btn');
  btn.disabled = true;
  btn.textContent = 'Verifying stock & prices...';

  function showOrderConfirmation(order, methodLabel) {
    state.cart = [];
    saveCart();
    loadCatalog();

    document.getElementById('checkout-form').style.display = 'none';
    const conf = document.getElementById('order-confirmation');
    conf.style.display = 'block';
    conf.innerHTML = `
      <div style="font-size:2.4rem; margin-bottom:8px;">✅</div>
      <h4 style="font-size:1.2rem; font-weight:800; color:var(--green-800);">Order Placed Successfully!</h4>
      <p style="margin:6px 0; font-size:0.95rem;">Order ID: <strong>${order.order_number}</strong></p>
      <div style="background:var(--green-50); border:1px dashed var(--green-600); padding:10px; border-radius:8px; margin:10px auto; max-width:260px;">
        <div style="font-size:0.78rem; color:var(--slate-600);">Share with Delivery Rider</div>
        <div style="font-size:1.25rem; font-weight:800; color:var(--green-800); letter-spacing:3px;">Delivery OTP: ${order.delivery_otp || '----'}</div>
      </div>
      <p style="color:var(--slate-600); font-size:0.86rem;">Payment: <strong>${methodLabel} (${order.payment_status || 'PAID'})</strong> • Total: <strong>${fmtINR(order.total_amount)}</strong></p>
      <div style="display:flex; gap:8px; justify-content:center; margin-top:14px; flex-wrap:wrap;">
        <a href="/account?view=dashboard" class="btn btn-outline-green">View in My Orders →</a>
        <button class="btn btn-primary" onclick="document.getElementById('checkout-modal-overlay').classList.remove('open')">Continue Shopping</button>
      </div>
    `;
  }

  const orderPayload = {
    customer_name: document.getElementById('cust-name').value,
    customer_phone: document.getElementById('cust-phone').value,
    delivery_location: document.getElementById('cust-location').value.trim() || 'Map Pin',
    delivery_address: document.getElementById('cust-address').value,
    delivery_lat: state.pinnedLat,
    delivery_lng: state.pinnedLng,
    delivery_accuracy_m: state.pinnedAccuracyM || null,
    delivery_landmark: document.getElementById('cust-landmark')?.value.trim() || null,
    delivery_instructions: document.getElementById('cust-instructions')?.value.trim() || null,
    items: state.cart,
  };

  try {
    const paymentMethod = document.getElementById('payment-method').value;

    if (paymentMethod === 'UPI Gateway') {
      const createRes = await fetch('/api/public/payments/upi/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(orderPayload),
      });
      const gw = await createRes.json();
      if (!createRes.ok) {
        showToast(gw.error || 'Could not initiate UPI payment.', 'error');
        return;
      }

      await ensureRazorpayLoaded();
      const rzp = new window.Razorpay({
        key: gw.key_id,
        amount: gw.amount_paise,
        currency: gw.currency,
        name: gw.merchant_name || 'AKS MiniMart',
        description: `Order Ref: ${gw.payment_ref}`,
        order_id: gw.gateway_order_id,
        prefill: {
          name: orderPayload.customer_name,
          contact: orderPayload.customer_phone,
        },
        theme: { color: '#15803d' },
        handler: async (response) => {
          try {
            const vRes = await fetch('/api/public/payments/upi/verify', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
              body: JSON.stringify(response),
            });
            const vData = await vRes.json();
            if (!vRes.ok) {
              showToast(vData.error || 'Payment verification failed.', 'error');
              return;
            }
            showToast('UPI Payment Verified!');
            showOrderConfirmation(vData.order, vData.order.payment_method || 'UPI');
          } catch (err) {
            showToast(err.message || 'Verification error.', 'error');
          }
        },
        modal: {
          ondismiss: () => {
            showToast('Payment cancelled. Order was not placed.', 'warning');
          },
        },
      });
      rzp.on('payment.failed', (resp) => {
        const reason = (resp && resp.error && resp.error.description) || 'UPI payment failed.';
        showToast(reason, 'error');
      });
      rzp.open();
      return;
    }

    const res = await fetch('/api/public/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ...orderPayload,
        payment_method: paymentMethod,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || 'Checkout failed.', 'error');
      if (res.status === 401) openCheckoutModal();
      loadCatalog();
      return;
    }

    showOrderConfirmation(data.order, paymentMethod);
  } finally {
    btn.disabled = false;
    handlePaymentMethodChange();
  }
});

window.toggleTheme = () => {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const next = isDark ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('aks_theme', next);
  const btn = document.getElementById('theme-toggle-btn');
  if (btn) btn.textContent = next === 'dark' ? '☀️ Light' : '🌙 Dark';
};

(function applySavedTheme() {
  const saved = localStorage.getItem('aks_theme') || 'light';
  document.documentElement.setAttribute('data-theme', saved);
  const btn = document.getElementById('theme-toggle-btn');
  if (btn) btn.textContent = saved === 'dark' ? '☀️ Light' : '🌙 Dark';
})();

async function refreshCustomerHeader() {
  const token = localStorage.getItem('aks_customer_token');
  const loginLink = document.getElementById('customer-account-link');
  const welcomeWrap = document.getElementById('customer-welcome-wrap');
  const welcomeName = document.getElementById('customer-welcome-name');
  if (!loginLink || !welcomeWrap) return;

  if (token) {
    try {
      const res = await fetch('/api/customer/auth/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        loginLink.style.display = 'none';
        welcomeWrap.style.display = 'flex';
        welcomeName.textContent = `Welcome, ${data.customer.full_name}`;
        return;
      }
    } catch (_) {}
  }
  loginLink.style.display = 'inline-flex';
  welcomeWrap.style.display = 'none';
}

window.storeCustomerLogout = () => {
  fetch('/api/customer/auth/logout', { method: 'POST' });
  localStorage.removeItem('aks_customer_token');
  refreshCustomerHeader();
  showToast('Logged out.');
};

// Real-time SSE listener for instant Admin -> Customer price & stock sync
function connectSSE() {
  const evtSource = new EventSource('/api/events');
  evtSource.addEventListener('product_updated', () => {
    loadCategories();
    loadCatalog();
  });
  evtSource.addEventListener('stock_updated', () => {
    loadCatalog();
  });
  evtSource.addEventListener('catalog_refresh', () => {
    loadCategories();
    loadCatalog();
  });
}

let storeBrandSettings = {
  store_name: 'AKS MiniMart',
  tagline: '10–20 Min Fresh Delivery',
  logo_url: '',
  support_phone: '',
  support_email: '',
  support_hours: 'Daily 7:00 AM – 10:00 PM',
};

async function loadBrandSettings() {
  try {
    const res = await fetch('/api/public/brand-settings');
    const data = await res.json();
    if (data.brand_settings) {
      storeBrandSettings = data.brand_settings;
      const b = storeBrandSettings;
      const nameEl = document.getElementById('store-brand-name');
      const etaEl = document.getElementById('store-brand-eta');
      const markEl = document.getElementById('store-brand-mark');
      const imgEl = document.getElementById('store-brand-logo-img');
      if (nameEl && b.store_name) nameEl.textContent = b.store_name;
      if (etaEl && (b.delivery_eta_text || b.tagline)) etaEl.textContent = b.delivery_eta_text || b.tagline;
      if (b.logo_url && imgEl && markEl) {
        imgEl.src = b.logo_url;
        imgEl.style.display = 'block';
        markEl.style.display = 'none';
      }
    }
  } catch (_) {}
}

window.openCustomerCareModal = () => {
  const b = storeBrandSettings;
  document.getElementById('care-modal-body').innerHTML = `
    <div style="background:var(--green-50); padding:12px; border-radius:8px; border:1px solid var(--green-100);">
      <div><strong>📞 Phone:</strong> ${b.support_phone || '-'}</div>
      <div style="margin-top:6px;"><strong>✉️ Email:</strong> ${b.support_email || '-'}</div>
      <div style="margin-top:6px;"><strong>🕒 Hours:</strong> ${b.support_hours || '-'}</div>
    </div>
    <p style="font-size:0.84rem; color:var(--slate-600);">Need help with an order, refund, or delivery? Submit a support ticket in your Customer Account.</p>
    <a href="/account?view=dashboard" class="btn btn-primary" style="width:100%;">Open Support Ticket in My Account →</a>
  `;
  document.getElementById('care-modal-overlay').classList.add('open');
};

(async function init() {
  await loadBrandSettings();
  await refreshCustomerHeader();
  await loadServiceAreas();
  await loadCategories();
  await loadCatalog();
  renderCart();
  connectSSE();
  const pinEl = document.getElementById('cust-pincode');
  if (pinEl) {
    pinEl.addEventListener('input', (e) => {
      if (/^\d{6}$/.test(e.target.value.trim())) {
        lookupPincodeAndPinMap();
      }
    });
    pinEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        lookupPincodeAndPinMap();
      }
    });
  }
  const params = new URLSearchParams(window.location.search);
  if (params.get('checkout') === '1' && state.cart.length > 0) {
    window.history.replaceState({}, '', '/');
    openCheckoutModal();
  }
})();

// Register Service Worker & Automatic Mobile Home Screen Install Prompt
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

let deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  const banner = document.getElementById('pwa-install-banner');
  if (banner) banner.style.display = 'flex';
});

const pwaBtn = document.getElementById('pwa-install-btn');
if (pwaBtn) {
  pwaBtn.addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      document.getElementById('pwa-install-banner').style.display = 'none';
    } else {
      showToast('Tap your browser menu (⋮ or Share) → "Add to Home Screen".');
    }
  });
}

// Show iOS Safari Add-to-Home-Screen tip automatically when not already standalone
const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
if (isIos && !isStandalone) {
  const banner = document.getElementById('pwa-install-banner');
  const sub = document.getElementById('pwa-install-sub');
  if (banner && sub) {
    sub.textContent = 'On iPhone/iPad: tap Share (⎙) → "Add to Home Screen"';
    banner.style.display = 'flex';
  }
}
