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
let autoGpsTried = false;

async function setMapPin(lat, lng, extraPostInfo = null) {
  state.pinnedLat = Number(lat.toFixed(6));
  state.pinnedLng = Number(lng.toFixed(6));
  const coordsEl = document.getElementById('map-pin-coords');
  if (coordsEl) {
    coordsEl.textContent = `Pinned 📍 ${state.pinnedLat}, ${state.pinnedLng} (Fetching Village, Post & Pin Code...)`;
  }
  if (deliveryMap) {
    if (deliveryMarker) {
      deliveryMarker.setLatLng([lat, lng]);
    } else {
      deliveryMarker = L.marker([lat, lng], { draggable: true }).addTo(deliveryMap);
      deliveryMarker.on('dragend', () => {
        const pos = deliveryMarker.getLatLng();
        setMapPin(pos.lat, pos.lng);
      });
    }
    deliveryMap.setView([lat, lng], 15);
  }

  // Automatically fill Village, Post, Pin Code & Full Delivery Address
  try {
    const resp = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=${lat}&lon=${lng}`);
    if (resp.ok) {
      const geo = await resp.json();
      const addr = geo.address || {};
      const village = addr.village || addr.hamlet || addr.suburb || addr.neighbourhood || addr.locality || '';
      const postTown = addr.town || addr.city || addr.municipality || addr.county || '';
      const district = addr.state_district || '';
      const stateName = addr.state || '';
      const pinCode = (extraPostInfo && extraPostInfo.pincode) || addr.postcode || '';

      const areaParts = [
        (extraPostInfo && extraPostInfo.name) || village,
        postTown && postTown !== village ? postTown : '',
        pinCode ? `PIN ${pinCode}` : '',
      ].filter(Boolean);
      const areaLabel = areaParts.join(', ') || district || 'Pinned Location';

      const roadPart = [addr.house_number, addr.road].filter(Boolean).join(' ');
      const fullParts = [
        roadPart,
        (extraPostInfo && extraPostInfo.name) || village,
        postTown,
        district,
        stateName,
        pinCode,
      ].filter(Boolean);
      const uniqueFull = [...new Set(fullParts)].join(', ');

      const pinInput = document.getElementById('cust-pincode');
      const locInput = document.getElementById('cust-location');
      const addrInput = document.getElementById('cust-address');
      if (pinInput && pinCode) pinInput.value = pinCode;
      if (locInput) locInput.value = areaLabel;
      if (addrInput) addrInput.value = uniqueFull || geo.display_name || areaLabel;
      if (coordsEl) coordsEl.textContent = `Pinned 📍 ${areaLabel} (${state.pinnedLat}, ${state.pinnedLng})`;
    }
  } catch (_) {
    if (coordsEl) coordsEl.textContent = `Pinned 📍 ${state.pinnedLat}, ${state.pinnedLng}`;
  }
}

window.lookupPincodeAndPinMap = async () => {
  const pinInput = document.getElementById('cust-pincode');
  const raw = (pinInput ? pinInput.value : '').trim();
  if (!raw || raw.length < 3) {
    return showToast('Enter a 6-digit Pin Code or Village / Town name.', 'warning');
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
          const locInput = document.getElementById('cust-location');
          const addrInput = document.getElementById('cust-address');
          if (locInput) locInput.value = `${po.Name}, ${po.Block || po.District}, PIN ${raw}`;
          if (addrInput && !addrInput.value) {
            addrInput.value = `${po.Name} Post, ${po.Block || ''}, ${po.District}, ${po.State} - ${raw}`.replace(/,\s*,/g, ',');
          }
        }
      }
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
        const lat = parseFloat(place.lat);
        const lon = parseFloat(place.lon);
        if (!isPin && !postInfo.name) {
          postInfo.name = raw;
        }
        await setMapPin(lat, lon, postInfo);
        showToast(`Pinned ${place.name || raw} on map!`);
        return;
      }
    }
  } catch (_) {}

  if (postInfo.name && isPin) {
    if (coordsEl) coordsEl.textContent = `Found ${postInfo.name} (${raw}) — Tap map to refine 📍`;
    showToast(`Auto-filled ${postInfo.name} (${raw})!`);
  } else {
    showToast(`Could not find "${raw}" on map. Try another spelling or 6-digit Pin Code.`, 'warning');
  }
};

function initDeliveryMap() {
  if (!window.L) return;
  const mapEl = document.getElementById('delivery-map');
  if (!mapEl) return;

  if (!deliveryMap) {
    const startLat = state.pinnedLat || 11.4547;
    const startLng = state.pinnedLng || 77.4422;
    deliveryMap = L.map('delivery-map').setView([startLat, startLng], 13);
    const streetLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap',
      maxZoom: 19,
    });
    const satelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      attribution: '&copy; Esri Satellite',
      maxZoom: 19,
    });
    streetLayer.addTo(deliveryMap);
    L.control.layers({ 'Street Map': streetLayer, 'Satellite': satelliteLayer }, null, { position: 'topright' }).addTo(deliveryMap);

    deliveryMap.on('click', (e) => {
      setMapPin(e.latlng.lat, e.latlng.lng);
    });
  }
  setTimeout(() => {
    if (deliveryMap) deliveryMap.invalidateSize();
  }, 150);
  setTimeout(() => {
    if (deliveryMap) deliveryMap.invalidateSize();
  }, 450);

  // Auto-detect exact GPS once when checkout opens if Location is enabled
  if (!autoGpsTried && !state.pinnedLat && navigator.geolocation) {
    autoGpsTried = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => setMapPin(pos.coords.latitude, pos.coords.longitude),
      () => {},
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  }
}

window.useCurrentGpsLocation = () => {
  const coordsEl = document.getElementById('map-pin-coords');
  if (!navigator.geolocation) {
    if (coordsEl) coordsEl.textContent = 'GPS not supported. Enter 6-digit Pin Code or tap the map 📍';
    return showToast('GPS is not supported on this device. Enter Pin Code or tap the map.', 'warning');
  }
  if (coordsEl) coordsEl.textContent = 'Getting your exact GPS location... (please Allow Location if asked)';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      setMapPin(pos.coords.latitude, pos.coords.longitude);
      showToast('Exact GPS location pinned & address auto-filled!');
    },
    (err) => {
      const msg = err && err.code === 1
        ? 'Location permission is blocked. Tap the 🔒 icon in address bar → Allow Location, or enter Pin Code.'
        : 'Could not lock GPS signal. Try again outdoors, enter Pin Code, or tap your area on the map.';
      if (coordsEl) coordsEl.textContent = msg;
      showToast(msg, 'warning');
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
  );
};

window.handlePaymentMethodChange = async () => {
  const sel = document.getElementById('payment-method');
  const method = sel ? sel.value : '';
  const qrBox = document.getElementById('upi-qr-box');
  if (method === 'Google Pay QR' || method === 'PhonePe QR') {
    const subtotal = state.cart.reduce((s, c) => s + c.selling_price * c.quantity, 0);
    const delivery = subtotal < 499 ? 30 : 0;
    const total = subtotal + delivery;
    qrBox.style.display = 'block';
    document.getElementById('upi-qr-title').textContent = `Scan with ${method === 'Google Pay QR' ? 'Google Pay' : 'PhonePe'} to Pay ${fmtINR(total)}`;
    try {
      const res = await fetch(`/api/public/upi-qr?amount=${total}&app=${encodeURIComponent(method)}`);
      const data = await res.json();
      if (!res.ok) {
        document.getElementById('upi-id-text').textContent = data.error || 'QR not configured by Admin.';
        return;
      }
      document.getElementById('upi-qr-img').src = data.qr_data_url;
      document.getElementById('upi-id-text').textContent = `UPI ID: ${data.upi_id || 'Custom QR'}${data.bank_name ? ' • Bank: ' + data.bank_name : ''} • Amount: ${fmtINR(total)}`;
    } catch (_) {}
  } else {
    qrBox.style.display = 'none';
  }
};

async function loadCheckoutPaymentOptions() {
  const sel = document.getElementById('payment-method');
  if (!sel) return;
  try {
    const res = await fetch('/api/public/payment-settings');
    const data = await res.json();
    const ps = data.payment_settings || {};
    const opts = [];
    if (ps.enable_gpay_qr) opts.push('<option value="Google Pay QR">Google Pay (Scan QR Code)</option>');
    if (ps.enable_phonepe_qr) opts.push('<option value="PhonePe QR">PhonePe (Scan QR Code)</option>');
    if (ps.enable_cod) opts.push('<option value="Cash on Delivery">Cash on Delivery (COD)</option>');
    if (ps.enable_other_upi) opts.push('<option value="Other UPI">Other (UPI ID / Card on Delivery)</option>');
    sel.innerHTML = opts.length ? opts.join('') : '<option value="">No payment method enabled by Admin</option>';
    document.getElementById('place-order-btn').disabled = opts.length === 0;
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

  const subtotal = state.cart.reduce((s, c) => s + c.selling_price * c.quantity, 0);
  const delivery = subtotal < 499 ? 30 : 0;
  document.getElementById('checkout-summary').innerHTML = `
    <div style="display:flex; justify-content:space-between;"><span>Items (${state.cart.reduce((s, c) => s + c.quantity, 0)})</span><strong>${fmtINR(subtotal)}</strong></div>
    <div style="display:flex; justify-content:space-between; margin-top:4px;"><span>Delivery Charge</span><strong>${delivery === 0 ? 'FREE (Orders ₹499+)' : fmtINR(delivery)}</strong></div>
    <div style="display:flex; justify-content:space-between; margin-top:6px; padding-top:6px; border-top:1px solid var(--green-200); font-size:0.98rem;"><span><strong>Total Payable</strong></span><strong>${fmtINR(subtotal + delivery)}</strong></div>
  `;

  await loadCheckoutPaymentOptions();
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

  const btn = document.getElementById('place-order-btn');
  btn.disabled = true;
  btn.textContent = 'Verifying stock & prices...';

  try {
    const paymentMethod = document.getElementById('payment-method').value;
    const paymentRef = document.getElementById('payment-ref')?.value.trim() || null;
    const res = await fetch('/api/public/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        customer_name: document.getElementById('cust-name').value,
        customer_phone: document.getElementById('cust-phone').value,
        delivery_location: document.getElementById('cust-location').value.trim() || 'Map Pin',
        delivery_address: document.getElementById('cust-address').value,
        delivery_lat: state.pinnedLat,
        delivery_lng: state.pinnedLng,
        payment_method: paymentMethod,
        payment_ref: paymentRef,
        items: state.cart,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || 'Checkout failed.', 'error');
      if (res.status === 401) openCheckoutModal();
      loadCatalog();
      return;
    }

    state.cart = [];
    saveCart();
    loadCatalog();

    document.getElementById('checkout-form').style.display = 'none';
    const conf = document.getElementById('order-confirmation');
    conf.style.display = 'block';
    conf.innerHTML = `
      <div style="font-size:2.4rem; margin-bottom:8px;">✅</div>
      <h4 style="font-size:1.2rem; font-weight:800; color:var(--green-800);">Order Placed Successfully!</h4>
      <p style="margin:6px 0; font-size:0.95rem;">Order ID: <strong>${data.order.order_number}</strong></p>
      <div style="background:var(--green-50); border:1px dashed var(--green-600); padding:10px; border-radius:8px; margin:10px auto; max-width:260px;">
        <div style="font-size:0.78rem; color:var(--slate-600);">Share with Delivery Rider</div>
        <div style="font-size:1.25rem; font-weight:800; color:var(--green-800); letter-spacing:3px;">Delivery OTP: ${data.order.delivery_otp || '----'}</div>
      </div>
      <p style="color:var(--slate-600); font-size:0.86rem;">Payment: <strong>${paymentMethod}</strong> • Total: <strong>${fmtINR(data.order.total_amount)}</strong></p>
      <div style="display:flex; gap:8px; justify-content:center; margin-top:14px; flex-wrap:wrap;">
        <a href="/account?view=dashboard" class="btn btn-outline-green">View in My Orders →</a>
        <button class="btn btn-primary" onclick="document.getElementById('checkout-modal-overlay').classList.remove('open')">Continue Shopping</button>
      </div>
    `;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Place Order (Backend Verified)';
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
