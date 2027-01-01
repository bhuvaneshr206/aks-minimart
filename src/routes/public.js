const express = require('express');
const QRCode = require('qrcode');
const { db } = require('../db/schema');
const { authenticateCustomer } = require('../middleware/auth');
const { broadcastEvent } = require('../services/events');
const { isValidCoordinate, getAllDeliveryZones, evaluateDeliveryLocation } = require('../services/deliveryZones');
const {
  getGatewayCredentials,
  isGatewayConfigured,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  createGatewayOrder,
  fetchGatewayPayment,
  finalizeVerifiedUpiPayment,
  recordFailedUpiPayment,
} = require('../services/upiGateway');

const router = express.Router();

const OPENFREEMAP_STYLE_URL = process.env.OPENFREEMAP_STYLE_URL || 'https://tiles.openfreemap.org/styles/bright';
const OSM_TILE_URL = process.env.OSM_TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const PHOTON_API_URL = (process.env.PHOTON_API_URL || 'https://photon.komoot.io').replace(/\/+$/, '');
const NOMINATIM_API_URL = (process.env.NOMINATIM_API_URL || 'https://nominatim.openstreetmap.org').replace(/\/+$/, '');
const STORE_DEFAULT_LAT = Number(process.env.STORE_DEFAULT_LAT) || 11.4547;
const STORE_DEFAULT_LNG = Number(process.env.STORE_DEFAULT_LNG) || 77.4422;

const geocodeMemoryCache = new Map();
const GEOCODE_SEARCH_TTL_MS = 15 * 60 * 1000;
const GEOCODE_REVERSE_TTL_MS = 30 * 60 * 1000;

function getCachedGeocode(key) {
  const entry = geocodeMemoryCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    geocodeMemoryCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedGeocode(key, value, ttlMs) {
  if (geocodeMemoryCache.size >= 1000) {
    const oldestKey = geocodeMemoryCache.keys().next().value;
    if (oldestKey) geocodeMemoryCache.delete(oldestKey);
  }
  geocodeMemoryCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

// Public open-source map configuration (OpenFreeMap + OpenStreetMap, no paid keys)
router.get('/maps-config', (req, res) => {
  res.json({
    provider: 'openfreemap',
    openfreemap_style_url: OPENFREEMAP_STYLE_URL,
    osm_tile_url: OSM_TILE_URL,
    default_center: [STORE_DEFAULT_LAT, STORE_DEFAULT_LNG],
  });
});

// Address search (Photon OSM-based search-as-you-type + PIN enrichment, cached)
router.get('/geocode/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2 || q.length > 120) {
    return res.status(400).json({ error: 'Search query must be between 2 and 120 characters.' });
  }

  const isPin = /^\d{6}$/.test(q);
  const cacheKey = `search:${q.toLowerCase()}`;
  const cached = getCachedGeocode(cacheKey);
  if (cached) {
    return res.json({ results: cached, cached: true });
  }

  const results = [];
  let postInfo = null;

  if (isPin) {
    try {
      const poRes = await fetch(`https://api.postalpincode.in/pincode/${encodeURIComponent(q)}`, {
        signal: AbortSignal.timeout(4500),
      });
      if (poRes.ok) {
        const poData = await poRes.json();
        const offices = poData && poData[0] && poData[0].PostOffice;
        if (Array.isArray(offices) && offices.length > 0) {
          const po = offices[0];
          postInfo = {
            name: `${po.Name} Post`,
            district: po.District || '',
            state: po.State || '',
            pincode: q,
          };
        }
      }
    } catch (_) {}
  }

  try {
    const searchQuery = isPin && postInfo ? `${q} ${postInfo.district} ${postInfo.state} India` : q;
    const pUrl = `${PHOTON_API_URL}/api/?q=${encodeURIComponent(searchQuery)}&lat=${STORE_DEFAULT_LAT}&lon=${STORE_DEFAULT_LNG}&limit=6&lang=en`;
    const pRes = await fetch(pUrl, {
      headers: { 'User-Agent': 'AKSMiniMart/1.0 (delivery-location-search)' },
      signal: AbortSignal.timeout(5000),
    });
    if (pRes.ok) {
      const data = await pRes.json();
      const features = Array.isArray(data.features) ? data.features : [];
      for (const f of features) {
        const coords = f.geometry && Array.isArray(f.geometry.coordinates) ? f.geometry.coordinates : null;
        if (!coords || coords.length < 2) continue;
        const lng = Number(coords[0]);
        const lat = Number(coords[1]);
        if (!isValidCoordinate(lat, lng)) continue;
        const p = f.properties || {};
        const nameParts = [
          p.name,
          p.housenumber && p.street ? `${p.housenumber} ${p.street}` : p.street,
          p.district || p.suburb || p.locality,
          p.city || p.town || p.village || p.county,
          p.state,
          p.postcode || (isPin ? q : ''),
        ].filter(Boolean);
        const deduped = [...new Set(nameParts)];
        results.push({
          source: 'photon',
          display_name: deduped.join(', '),
          name: p.name || p.street || p.city || q,
          street: p.street || '',
          locality: p.district || p.suburb || p.locality || (postInfo ? postInfo.name : ''),
          city: p.city || p.town || p.village || '',
          state: p.state || (postInfo ? postInfo.state : ''),
          pincode: p.postcode || (isPin ? q : ''),
          lat,
          lng,
        });
      }
    }
  } catch (_) {}

  // Explicit 6-digit PIN fallback via Nominatim structured postalcode lookup (never used for autocomplete)
  if (results.length === 0 && isPin) {
    try {
      const nUrl = `${NOMINATIM_API_URL}/search?postalcode=${encodeURIComponent(q)}&country=India&format=jsonv2&addressdetails=1&limit=3`;
      const nRes = await fetch(nUrl, {
        headers: { 'User-Agent': 'AKSMiniMart/1.0', 'Accept-Language': 'en' },
        signal: AbortSignal.timeout(5000),
      });
      if (nRes.ok) {
        const places = await nRes.json();
        if (Array.isArray(places)) {
          for (const pl of places) {
            const lat = Number(pl.lat);
            const lng = Number(pl.lon);
            if (!isValidCoordinate(lat, lng)) continue;
            const addr = pl.address || {};
            results.push({
              source: 'nominatim',
              display_name: pl.display_name || (postInfo ? `${postInfo.name}, ${postInfo.district}, PIN ${q}` : `PIN ${q}`),
              name: (postInfo && postInfo.name) || addr.suburb || addr.town || addr.city || `PIN ${q}`,
              street: addr.road || '',
              locality: (postInfo && postInfo.name) || addr.suburb || addr.village || addr.neighbourhood || '',
              city: addr.town || addr.city || (postInfo && postInfo.district) || '',
              state: addr.state || (postInfo && postInfo.state) || '',
              pincode: addr.postcode || q,
              lat,
              lng,
            });
          }
        }
      }
    } catch (_) {}
  }

  setCachedGeocode(cacheKey, results, GEOCODE_SEARCH_TTL_MS);
  res.json({ results });
});

// Public active & coming-soon delivery zones
router.get('/delivery-zones', (req, res) => {
  const zones = getAllDeliveryZones()
    .filter((z) => z.status !== 'disabled')
    .map((z) => ({
      id: z.id,
      name: z.name,
      status: z.status,
      delivery_fee: z.delivery_fee,
      min_free_delivery: z.min_free_delivery,
      color: z.color,
      polygon: z.polygon,
    }));
  res.json({ zones });
});

// Check if coordinates fall inside an active delivery zone
router.post('/delivery-zones/check', (req, res) => {
  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);
  if (!isValidCoordinate(lat, lng)) {
    return res.status(400).json({ error: 'Valid latitude and longitude are required.' });
  }
  const result = evaluateDeliveryLocation(lat, lng);
  res.json(result);
});

// Reverse geocode coordinates (OpenStreetMap Nominatim + Photon fallback, cached)
router.get('/geocode/reverse', async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!isValidCoordinate(lat, lng)) {
    return res.status(400).json({ error: 'Valid lat and lng query parameters are required.' });
  }

  const cacheKey = `rev:${lat.toFixed(5)},${lng.toFixed(5)}`;
  const cached = getCachedGeocode(cacheKey);
  if (cached) {
    return res.json({ ...cached, cached: true });
  }

  try {
    const nUrl = `${NOMINATIM_API_URL}/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=${lat}&lon=${lng}`;
    const nRes = await fetch(nUrl, {
      headers: { 'User-Agent': 'AKSMiniMart/1.0', 'Accept-Language': 'en' },
      signal: AbortSignal.timeout(5000),
    });
    if (nRes.ok) {
      const geo = await nRes.json();
      const addr = geo.address || {};
      const parsed = {
        source: 'nominatim',
        formatted_address: geo.display_name || '',
        house_number: addr.house_number || '',
        street: addr.road || addr.pedestrian || '',
        locality: addr.village || addr.hamlet || addr.suburb || addr.neighbourhood || addr.locality || '',
        city: addr.town || addr.city || addr.municipality || '',
        district: addr.state_district || addr.county || '',
        state: addr.state || '',
        pincode: addr.postcode || '',
      };
      setCachedGeocode(cacheKey, parsed, GEOCODE_REVERSE_TTL_MS);
      return res.json(parsed);
    }
  } catch (_) {}

  try {
    const pUrl = `${PHOTON_API_URL}/reverse?lat=${lat}&lon=${lng}&lang=en`;
    const pRes = await fetch(pUrl, {
      headers: { 'User-Agent': 'AKSMiniMart/1.0' },
      signal: AbortSignal.timeout(5000),
    });
    if (pRes.ok) {
      const data = await pRes.json();
      const f = Array.isArray(data.features) ? data.features[0] : null;
      if (f && f.properties) {
        const p = f.properties;
        const parts = [p.name, p.housenumber, p.street, p.district || p.locality, p.city || p.town || p.village, p.state, p.postcode].filter(Boolean);
        const parsed = {
          source: 'photon',
          formatted_address: [...new Set(parts)].join(', '),
          house_number: p.housenumber || '',
          street: p.street || '',
          locality: p.district || p.suburb || p.locality || '',
          city: p.city || p.town || p.village || '',
          district: p.county || '',
          state: p.state || '',
          pincode: p.postcode || '',
        };
        setCachedGeocode(cacheKey, parsed, GEOCODE_REVERSE_TTL_MS);
        return res.json(parsed);
      }
    }
  } catch (_) {}

  res.status(502).json({ error: 'Unable to reverse geocode coordinates right now.' });
});

// Public brand & customer care settings configured by Admin
router.get('/brand-settings', (req, res) => {
  const b = db.prepare('SELECT store_name, tagline, logo_url, support_phone, support_email, support_hours, delivery_eta_text FROM brand_settings WHERE id = 1').get();
  res.json({
    brand_settings: b || {
      store_name: 'AKS MiniMart',
      tagline: '10–20 Min Fresh Delivery',
      logo_url: '',
      support_phone: '',
      support_email: '',
      support_hours: 'Daily 7:00 AM – 10:00 PM',
      delivery_eta_text: 'Delivered in 15–20 mins',
    },
  });
});

function computeOrderCharges({ subtotal, zoneEval, paymentMethod, paySettings }) {
  const ps = paySettings || {};
  const packingFee = ps.enable_packing_fee !== 0 ? Math.max(0, Number(ps.packing_fee ?? 10)) : 0;
  const codFee = paymentMethod === 'Cash on Delivery' && ps.enable_cod_fee !== 0 ? Math.max(0, Number(ps.cod_fee ?? 20)) : 0;
  let deliveryFee = 0;
  if (ps.enable_delivery_fee !== 0) {
    if (zoneEval && zoneEval.zone) {
      const minFree = Number(zoneEval.zone.min_free_delivery ?? 499);
      deliveryFee = minFree > 0 && subtotal >= minFree ? 0 : Number(zoneEval.zone.delivery_fee ?? 30);
    } else {
      const minFree = Number(ps.free_delivery_above ?? 499);
      const baseFee = Number(ps.delivery_fee ?? 30);
      deliveryFee = minFree > 0 && subtotal >= minFree ? 0 : baseFee;
    }
  }
  const totalAmount = Math.round((subtotal + packingFee + codFee + deliveryFee) * 100) / 100;
  return { packingFee, codFee, deliveryFee, totalAmount };
}

// Public payment settings configured by Admin
router.get('/payment-settings', (req, res) => {
  const s = db.prepare(`
    SELECT merchant_name, upi_id, bank_name, qr_image_url,
           enable_gpay_qr, enable_phonepe_qr, enable_cod, enable_other_upi,
           accepting_orders, enable_cod_fee, cod_fee,
           enable_packing_fee, packing_fee, enable_delivery_fee, delivery_fee, free_delivery_above
    FROM payment_settings WHERE id = 1
  `).get();
  res.json({
    payment_settings: s || {
      merchant_name: 'AKS MiniMart',
      upi_id: '',
      bank_name: '',
      qr_image_url: '',
      enable_gpay_qr: 0,
      enable_phonepe_qr: 0,
      enable_cod: 1,
      enable_other_upi: 0,
      accepting_orders: 1,
      enable_cod_fee: 1,
      cod_fee: 20,
      enable_packing_fee: 1,
      packing_fee: 10,
      enable_delivery_fee: 1,
      delivery_fee: 30,
      free_delivery_above: 499,
    },
    gateway_configured: isGatewayConfigured(),
  });
});

// 1. Create a server-verified UPI Gateway Order (computes exact total on backend, never trusts frontend amount)
router.post('/payments/upi/create-order', authenticateCustomer, async (req, res) => {
  const paySettings = db.prepare('SELECT * FROM payment_settings WHERE id = 1').get();
  if (paySettings && paySettings.accepting_orders === 0) {
    return res.status(403).json({ error: 'Ordering is currently paused by the store admin. Please try again later.' });
  }

  const {
    customer_name,
    customer_phone,
    delivery_location = 'Map Pin',
    delivery_address,
    delivery_lat = null,
    delivery_lng = null,
    delivery_accuracy_m = null,
    delivery_landmark = null,
    delivery_instructions = null,
    items,
  } = req.body || {};

  if (!customer_name || !customer_phone || !delivery_address) {
    return res.status(400).json({ error: 'Customer name, phone, and delivery address are required.' });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Cart is empty.' });
  }

  const parsedLat = delivery_lat !== null && delivery_lat !== '' ? Number(delivery_lat) : null;
  const parsedLng = delivery_lng !== null && delivery_lng !== '' ? Number(delivery_lng) : null;
  if (parsedLat !== null && !isValidCoordinate(parsedLat, parsedLng)) {
    return res.status(400).json({ error: 'Invalid delivery GPS coordinates.' });
  }
  const zoneEval = evaluateDeliveryLocation(parsedLat, parsedLng);
  if (!zoneEval.serviceable) {
    return res.status(400).json({ error: zoneEval.message });
  }

  let subtotal = 0;
  const verifiedItems = [];
  try {
    for (const item of items) {
      const qty = parseInt(item.quantity, 10);
      if (!Number.isInteger(qty) || qty <= 0) throw new Error('Invalid item quantity.');
      const prod = db.prepare(`
        SELECT p.id, p.name, p.selling_price, p.mrp, p.status, i.available_stock
        FROM products p
        JOIN inventory i ON i.product_id = p.id
        WHERE p.id = ?
      `).get(item.product_id);
      if (!prod || prod.status !== 'active') throw new Error(`Product "${item.name || item.product_id}" is unavailable.`);
      if (prod.available_stock < qty) throw new Error(`Insufficient stock for "${prod.name}". Only ${prod.available_stock} left.`);
      let unitPrice = prod.selling_price;
      let mrp = prod.mrp;
      let variantId = null;
      if (item.variant_id) {
        const variant = db.prepare('SELECT * FROM product_variants WHERE id = ? AND product_id = ? AND is_active = 1').get(item.variant_id, prod.id);
        if (variant) {
          unitPrice = variant.selling_price;
          mrp = variant.mrp;
          variantId = variant.id;
        }
      }
      const lineTotal = Math.round(unitPrice * qty * 100) / 100;
      subtotal += lineTotal;
      verifiedItems.push({ product_id: prod.id, variant_id: variantId, product_name: prod.name, unit_price: unitPrice, mrp, quantity: qty, line_total: lineTotal });
    }
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const { packingFee, deliveryFee, totalAmount } = computeOrderCharges({
    subtotal,
    zoneEval,
    paymentMethod: 'UPI Gateway',
    paySettings,
  });
  const amountPaise = Math.round(totalAmount * 100);
  const paymentRef = 'AKS-PAY-' + Date.now() + '-' + Math.floor(1000 + Math.random() * 9000);

  try {
    const gwOrder = await createGatewayOrder({
      amountPaise,
      receipt: paymentRef,
      notes: { customer_id: String(req.customer.id), payment_ref: paymentRef },
    });

    const deliveryMeta = {
      customer_name: customer_name.trim(),
      customer_phone: customer_phone.trim(),
      delivery_location: String(delivery_location || 'Map Pin').trim(),
      delivery_address: delivery_address.trim(),
      delivery_lat: parsedLat,
      delivery_lng: parsedLng,
      delivery_accuracy_m: delivery_accuracy_m !== null && Number.isFinite(Number(delivery_accuracy_m)) ? Number(delivery_accuracy_m) : null,
      delivery_landmark: delivery_landmark ? String(delivery_landmark).trim() : null,
      delivery_instructions: delivery_instructions ? String(delivery_instructions).trim() : null,
      delivery_zone_id: zoneEval.zone ? zoneEval.zone.id : null,
      delivery_zone_name: zoneEval.zone ? zoneEval.zone.name : null,
      subtotal,
      packing_fee: packingFee,
      delivery_fee: deliveryFee,
    };

    db.prepare(`
      INSERT INTO payment_intents (payment_ref, gateway, gateway_order_id, customer_id, amount, amount_paise, currency, cart_json, delivery_json, status)
      VALUES (?, 'razorpay', ?, ?, ?, ?, 'INR', ?, ?, 'created')
    `).run(paymentRef, gwOrder.id, req.customer.id, totalAmount, amountPaise, JSON.stringify(verifiedItems), JSON.stringify(deliveryMeta));

    const ps = db.prepare('SELECT merchant_name FROM payment_settings WHERE id = 1').get();
    res.status(201).json({
      key_id: getGatewayCredentials().keyId,
      gateway_order_id: gwOrder.id,
      payment_ref: paymentRef,
      amount: totalAmount,
      amount_paise: amountPaise,
      currency: 'INR',
      merchant_name: (ps && ps.merchant_name) || 'AKS MiniMart',
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// 2. Verify UPI Payment Server-Side (HMAC signature + direct Gateway Payments API fetch)
router.post('/payments/upi/verify', authenticateCustomer, async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: 'Missing gateway payment verification parameters.' });
  }

  const intent = db.prepare('SELECT * FROM payment_intents WHERE gateway_order_id = ? AND customer_id = ?')
    .get(String(razorpay_order_id), req.customer.id);
  if (!intent) {
    return res.status(404).json({ error: 'Payment reference not found for your account.' });
  }

  if (!verifyCheckoutSignature({
    gatewayOrderId: razorpay_order_id,
    gatewayPaymentId: razorpay_payment_id,
    signature: razorpay_signature,
  })) {
    return res.status(400).json({ error: 'Invalid payment signature. Payment not verified.' });
  }

  try {
    const gatewayPayment = await fetchGatewayPayment(razorpay_payment_id);
    const result = finalizeVerifiedUpiPayment({ intent, gatewayPayment, verifiedVia: 'gateway_api' });
    res.json({
      ok: true,
      duplicate: result.duplicate,
      order: result.order,
    });
  } catch (err) {
    recordFailedUpiPayment({ intent, gatewayPayment: { id: razorpay_payment_id }, reason: err.message, verifiedVia: 'gateway_api' });
    res.status(400).json({ error: err.message });
  }
});

// 3. Signed Razorpay Webhook (idempotent, verifies HMAC-SHA256 x-razorpay-signature)
router.post('/payments/webhook/razorpay', async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  if (!verifyWebhookSignature({ rawBody: req.rawBody, signature })) {
    return res.status(401).json({ error: 'Invalid webhook signature.' });
  }

  const event = req.body || {};
  const eventType = event.event;
  const paymentEntity = event.payload && event.payload.payment && event.payload.payment.entity;
  if (!paymentEntity || !paymentEntity.order_id) {
    return res.json({ ok: true, ignored: true });
  }

  const intent = db.prepare('SELECT * FROM payment_intents WHERE gateway_order_id = ?').get(paymentEntity.order_id);
  if (!intent) {
    return res.json({ ok: true, ignored: 'unknown_order' });
  }

  if (eventType === 'payment.captured' || eventType === 'order.paid') {
    try {
      const verifiedPayment = isGatewayConfigured()
        ? await fetchGatewayPayment(paymentEntity.id).catch(() => paymentEntity)
        : paymentEntity;
      const result = finalizeVerifiedUpiPayment({ intent, gatewayPayment: verifiedPayment, verifiedVia: 'webhook' });
      return res.json({ ok: true, duplicate: result.duplicate, order_number: result.order.order_number });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  if (eventType === 'payment.failed') {
    recordFailedUpiPayment({
      intent,
      gatewayPayment: paymentEntity,
      reason: paymentEntity.error_description || 'UPI payment failed',
      verifiedVia: 'webhook',
    });
    return res.json({ ok: true, status: 'failed_recorded' });
  }

  res.json({ ok: true, ignored: eventType });
});

// Generate scannable UPI QR Code SVG/DataURL for Google Pay / PhonePe using Admin Payment Settings
router.get('/upi-qr', async (req, res) => {
  const amount = Number(req.query.amount || 0).toFixed(2);
  const app = String(req.query.app || 'UPI');
  const s = db.prepare('SELECT merchant_name, upi_id, bank_name, qr_image_url FROM payment_settings WHERE id = 1').get();
  const upiId = (s && s.upi_id) || process.env.AKS_UPI_ID || '';
  const merchantName = (s && s.merchant_name) || 'AKS MiniMart';

  if (!upiId && !(s && s.qr_image_url)) {
    return res.status(400).json({ error: 'Payment QR is not configured by Admin yet.' });
  }

  const upiUri = upiId
    ? `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(merchantName)}&am=${amount}&cu=INR&tn=${encodeURIComponent(merchantName + ' ' + app + ' Order')}`
    : '';
  try {
    const qrDataUrl = (s && s.qr_image_url)
      ? s.qr_image_url
      : await QRCode.toDataURL(upiUri, { width: 220, margin: 1, color: { dark: '#14532d', light: '#ffffff' } });
    res.json({
      qr_data_url: qrDataUrl,
      upi_id: upiId,
      bank_name: (s && s.bank_name) || '',
      merchant_name: merchantName,
      upi_uri: upiUri,
      amount,
    });
  } catch (err) {
    res.status(500).json({ error: 'Could not generate UPI QR code.' });
  }
});

// Public categories
router.get('/categories', (req, res) => {
  const categories = db.prepare(`
    SELECT c.id, c.name, c.slug, c.description, c.image_url, c.sort_order,
           COUNT(CASE WHEN p.status = 'active' THEN 1 END) as active_product_count
    FROM categories c
    LEFT JOIN products p ON p.category_id = c.id
    WHERE c.is_active = 1
    GROUP BY c.id
    ORDER BY c.sort_order ASC, c.name ASC
  `).all();
  res.json({ categories });
});

// Public service areas
router.get('/service-areas', (req, res) => {
  const areas = db.prepare('SELECT id, name, pincode, status, delivery_radius_km FROM service_areas ORDER BY id ASC').all();
  res.json({ service_areas: areas });
});

// Public active product catalog (NEVER exposes purchase_price or supplier info)
router.get('/catalog', (req, res) => {
  const { category, search, sort = 'popular', location = 'Chennai Central' } = req.query;

  let where = [`p.status = 'active'`];
  const params = [];

  if (category && category !== 'all') {
    where.push(`(c.slug = ? OR c.id = ?)`);
    params.push(category, category);
  }

  if (search && String(search).trim()) {
    const q = `%${String(search).trim()}%`;
    where.push(`(p.name LIKE ? OR p.brand LIKE ? OR p.description LIKE ? OR p.primary_barcode LIKE ?)`);
    params.push(q, q, q, q);
  }

  let orderBy = 'i.sold_quantity DESC, p.created_at DESC';
  if (sort === 'price_asc') orderBy = 'p.selling_price ASC';
  else if (sort === 'price_desc') orderBy = 'p.selling_price DESC';
  else if (sort === 'newest') orderBy = 'p.created_at DESC';

  const rows = db.prepare(`
    SELECT p.id, p.name, p.slug, p.brand, p.primary_barcode, p.description,
           p.category_id, c.name as category_name, c.slug as category_slug,
           p.weight, p.weight_unit, p.packaging_type,
           p.selling_price, p.mrp, p.discount_type, p.discount_value, p.offer_price,
           p.available_locations, p.updated_at,
           COALESCE(i.available_stock, 0) as available_stock,
           COALESCE(i.min_stock_level, 10) as min_stock_level,
           COALESCE(i.stock_unit, 'Piece') as stock_unit,
           (SELECT image_url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC, sort_order ASC LIMIT 1) as image_url
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN inventory i ON i.product_id = p.id
    WHERE ${where.join(' AND ')}
    ORDER BY ${orderBy}
  `).all(...params);

  const area = db.prepare('SELECT status FROM service_areas WHERE name = ?').get(location);
  const locationServiceable = area ? area.status === 'active' : true;

  const products = rows.map((r) => {
    let locs = ['all'];
    try {
      locs = JSON.parse(r.available_locations || '["all"]');
    } catch (_) {
      locs = ['all'];
    }
    const availableForLocation = locationServiceable && (locs.includes('all') || locs.includes(location));
    return {
      ...r,
      available_for_location: availableForLocation,
      in_stock: r.available_stock > 0,
      low_stock: r.available_stock > 0 && r.available_stock <= r.min_stock_level,
    };
  });

  res.json({ products, location, location_serviceable: locationServiceable });
});

// Public product details + variants + related products
router.get('/products/:id', (req, res) => {
  const product = db.prepare(`
    SELECT p.id, p.name, p.slug, p.brand, p.primary_barcode, p.description,
           p.category_id, c.name as category_name, c.slug as category_slug,
           p.subcategory_id, sc.name as subcategory_name,
           p.weight, p.weight_unit, p.packaging_type, p.manufacturer, p.ingredients,
           p.selling_price, p.mrp, p.discount_type, p.discount_value, p.offer_price,
           p.available_locations, p.updated_at,
           COALESCE(i.available_stock, 0) as available_stock,
           COALESCE(i.min_stock_level, 10) as min_stock_level,
           COALESCE(i.stock_unit, 'Piece') as stock_unit
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN subcategories sc ON sc.id = p.subcategory_id
    LEFT JOIN inventory i ON i.product_id = p.id
    WHERE p.id = ? AND p.status = 'active'
  `).get(req.params.id);

  if (!product) {
    return res.status(404).json({ error: 'Product not found or currently unavailable.' });
  }

  const images = db.prepare('SELECT id, image_url, is_primary FROM product_images WHERE product_id = ? ORDER BY is_primary DESC, sort_order ASC').all(product.id);
  const variants = db.prepare('SELECT id, variant_name, weight, unit, selling_price, mrp, stock_quantity FROM product_variants WHERE product_id = ? AND is_active = 1').all(product.id);
  const related = db.prepare(`
    SELECT p.id, p.name, p.brand, p.weight, p.weight_unit, p.selling_price, p.mrp, p.discount_type, p.discount_value,
           COALESCE(i.available_stock, 0) as available_stock,
           (SELECT image_url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC, sort_order ASC LIMIT 1) as image_url
    FROM products p
    LEFT JOIN inventory i ON i.product_id = p.id
    WHERE p.category_id = ? AND p.id != ? AND p.status = 'active'
    LIMIT 4
  `).all(product.category_id, product.id);

  res.json({ product: { ...product, images, variants }, related });
});

// Place order (customer MUST be logged in; backend is the sole authority for price and stock!)
router.post('/orders', authenticateCustomer, (req, res) => {
  const {
    customer_name,
    customer_phone,
    delivery_location = 'Map Pin',
    delivery_address,
    delivery_lat = null,
    delivery_lng = null,
    delivery_accuracy_m = null,
    delivery_landmark = null,
    delivery_instructions = null,
    items,
    payment_method = 'Cash on Delivery',
    payment_ref = null,
  } = req.body || {};

  if (!customer_name || !customer_phone || !delivery_address) {
    return res.status(400).json({ error: 'Customer name, phone, and delivery address are required.' });
  }

  const parsedLat = delivery_lat !== null && delivery_lat !== '' ? Number(delivery_lat) : null;
  const parsedLng = delivery_lng !== null && delivery_lng !== '' ? Number(delivery_lng) : null;
  if (parsedLat !== null && !isValidCoordinate(parsedLat, parsedLng)) {
    return res.status(400).json({ error: 'Invalid delivery GPS coordinates.' });
  }
  const zoneEval = evaluateDeliveryLocation(parsedLat, parsedLng);
  if (!zoneEval.serviceable) {
    return res.status(400).json({ error: zoneEval.message });
  }
  if (payment_method !== 'Cash on Delivery') {
    return res.status(400).json({
      error: 'UPI payments must be verified automatically through the UPI Payment Gateway before order confirmation.',
    });
  }
  const finalPaymentMethod = 'Cash on Delivery';

  const paySettings = db.prepare('SELECT * FROM payment_settings WHERE id = 1').get();
  if (paySettings && paySettings.accepting_orders === 0) {
    return res.status(403).json({ error: 'Ordering is currently paused by the store admin. Please try again later.' });
  }
  if (paySettings && !paySettings.enable_cod) {
    return res.status(400).json({ error: 'Cash on Delivery is currently disabled by Admin.' });
  }

  const initialPaymentStatus = 'cod_pending';

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Cart is empty.' });
  }

  const placeOrderTx = db.transaction(() => {
    let subtotal = 0;
    const verifiedItems = [];

    for (const item of items) {
      const qty = parseInt(item.quantity, 10);
      if (!Number.isInteger(qty) || qty <= 0) {
        throw new Error('Invalid item quantity.');
      }

      const prod = db.prepare(`
        SELECT p.id, p.name, p.selling_price, p.mrp, p.status,
               i.available_stock, i.total_stock, i.sold_quantity
        FROM products p
        JOIN inventory i ON i.product_id = p.id
        WHERE p.id = ?
      `).get(item.product_id);

      if (!prod || prod.status !== 'active') {
        throw new Error(`Product "${item.name || item.product_id}" is no longer available for purchase.`);
      }

      if (prod.available_stock < qty) {
        throw new Error(`Insufficient stock for "${prod.name}". Only ${prod.available_stock} left.`);
      }

      let unitPrice = prod.selling_price;
      let mrp = prod.mrp;
      let variantId = null;

      if (item.variant_id) {
        const variant = db.prepare('SELECT * FROM product_variants WHERE id = ? AND product_id = ? AND is_active = 1').get(item.variant_id, prod.id);
        if (variant) {
          unitPrice = variant.selling_price;
          mrp = variant.mrp;
          variantId = variant.id;
        }
      }

      const lineTotal = Math.round(unitPrice * qty * 100) / 100;
      subtotal += lineTotal;

      verifiedItems.push({
        product_id: prod.id,
        variant_id: variantId,
        product_name: prod.name,
        unit_price: unitPrice,
        mrp,
        quantity: qty,
        line_total: lineTotal,
        prev_stock: prod.available_stock,
      });
    }

    const { packingFee, codFee, deliveryFee, totalAmount } = computeOrderCharges({
      subtotal,
      zoneEval,
      paymentMethod: finalPaymentMethod,
      paySettings,
    });
    const orderNumber = 'ORD-2027-' + String(Math.floor(100000 + Math.random() * 900000));
    const deliveryOtp = String(Math.floor(1000 + Math.random() * 9000));

    const orderRes = db.prepare(`
      INSERT INTO orders (
        order_number, customer_id, customer_name, customer_phone,
        delivery_location, delivery_address, delivery_lat, delivery_lng,
        delivery_accuracy_m, delivery_landmark, delivery_instructions,
        delivery_zone_id, delivery_zone_name,
        subtotal, packing_fee, cod_fee, delivery_fee, total_amount, payment_method, payment_status, payment_ref, delivery_otp, status
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'placed')
    `).run(
      orderNumber,
      req.customer.id,
      customer_name.trim(),
      customer_phone.trim(),
      String(delivery_location || 'Map Pin').trim(),
      delivery_address.trim(),
      parsedLat,
      parsedLng,
      delivery_accuracy_m !== null && Number.isFinite(Number(delivery_accuracy_m)) ? Number(delivery_accuracy_m) : null,
      delivery_landmark ? String(delivery_landmark).trim() : null,
      delivery_instructions ? String(delivery_instructions).trim() : null,
      zoneEval.zone ? zoneEval.zone.id : null,
      zoneEval.zone ? zoneEval.zone.name : null,
      subtotal,
      packingFee,
      codFee,
      deliveryFee,
      totalAmount,
      finalPaymentMethod,
      initialPaymentStatus,
      payment_ref ? String(payment_ref).trim() : null,
      deliveryOtp
    );

    const orderId = orderRes.lastInsertRowid;

    db.prepare(`
      INSERT INTO customer_notifications (customer_id, title, message, type)
      VALUES (?, ?, ?, 'info')
    `).run(
      req.customer.id,
      `Order Placed – ${orderNumber}`,
      `Your Delivery OTP is ${deliveryOtp}. Share this 4-digit OTP with the delivery rider to confirm delivery.`
    );

    const insertItem = db.prepare(`
      INSERT INTO order_items (order_id, product_id, variant_id, product_name, unit_price, mrp, quantity, line_total)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const updateInv = db.prepare(`
      UPDATE inventory
      SET available_stock = available_stock - ?,
          total_stock = total_stock - ?,
          sold_quantity = sold_quantity + ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE product_id = ? AND available_stock >= ?
    `);

    const insertMovement = db.prepare(`
      INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, reference_type, reference_id, notes)
      VALUES (?, 'sale', ?, ?, ?, 'order', ?, ?)
    `);

    for (const vi of verifiedItems) {
      insertItem.run(orderId, vi.product_id, vi.variant_id, vi.product_name, vi.unit_price, vi.mrp, vi.quantity, vi.line_total);
      const invRes = updateInv.run(vi.quantity, vi.quantity, vi.quantity, vi.product_id, vi.quantity);
      if (invRes.changes === 0) {
        throw new Error(`Stock changed for "${vi.product_name}" during checkout. Please try again.`);
      }
      insertMovement.run(vi.product_id, -vi.quantity, vi.prev_stock, vi.prev_stock - vi.quantity, orderNumber, `Customer order ${orderNumber}`);
    }

    return {
      id: orderId,
      order_number: orderNumber,
      delivery_otp: deliveryOtp,
      subtotal,
      packing_fee: packingFee,
      cod_fee: codFee,
      delivery_fee: deliveryFee,
      total_amount: totalAmount,
      status: 'placed',
      items: verifiedItems,
    };
  });

  try {
    const order = placeOrderTx();
    broadcastEvent('stock_updated', { order_number: order.order_number });
    res.status(201).json({ order });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Cancel order & restore stock
router.post('/orders/:orderNumber/cancel', (req, res) => {
  const cancelTx = db.transaction(() => {
    const order = db.prepare('SELECT * FROM orders WHERE order_number = ?').get(req.params.orderNumber);
    if (!order) throw new Error('Order not found.');
    if (!['placed', 'preparing'].includes(order.status)) {
      throw new Error(`Cannot cancel order in "${order.status}" status.`);
    }

    const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id);
    for (const item of items) {
      const inv = db.prepare('SELECT available_stock FROM inventory WHERE product_id = ?').get(item.product_id);
      const prev = inv ? inv.available_stock : 0;
      db.prepare(`
        UPDATE inventory
        SET available_stock = available_stock + ?,
            total_stock = total_stock + ?,
            sold_quantity = MAX(0, sold_quantity - ?),
            updated_at = CURRENT_TIMESTAMP
        WHERE product_id = ?
      `).run(item.quantity, item.quantity, item.quantity, item.product_id);

      db.prepare(`
        INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, reference_type, reference_id, notes)
        VALUES (?, 'return', ?, ?, ?, 'order_cancel', ?, ?)
      `).run(item.product_id, item.quantity, prev, prev + item.quantity, order.order_number, `Order ${order.order_number} cancelled`);
    }

    db.prepare(`UPDATE orders SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(order.id);
    return order.order_number;
  });

  try {
    const orderNumber = cancelTx();
    broadcastEvent('stock_updated', { order_number: orderNumber });
    res.json({ ok: true, order_number: orderNumber, status: 'cancelled' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
