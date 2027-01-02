const express = require('express');
const QRCode = require('qrcode');
const { db } = require('../db/schema');
const { authenticateCustomer } = require('../middleware/auth');
const { broadcastEvent } = require('../services/events');
const { isValidCoordinate, getAllDeliveryZones, evaluateDeliveryLocation } = require('../services/deliveryZones');
const { getMapplsPublicConfig, reverseGeocodeMappls, searchAddressMappls } = require('../services/mappls');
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

// Public Mappls SDK configuration (never exposes secret REST/OAuth credentials)
router.get('/maps-config', (req, res) => {
  res.json(getMapplsPublicConfig());
});

// Mappls Address Search (proxied securely on backend)
router.get('/geocode/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2 || q.length > 120) {
    return res.status(400).json({ error: 'Search query must be between 2 and 120 characters.' });
  }
  try {
    const data = await searchAddressMappls(q);
    res.json(data);
  } catch (err) {
    if (err.code === 'MAPPLS_NOT_CONFIGURED') {
      return res.status(503).json({ error: err.message, code: 'MAPPLS_NOT_CONFIGURED' });
    }
    res.status(502).json({ error: 'Unable to search addresses via Mappls right now.' });
  }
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
      supported_pincodes: z.supported_pincodes || '',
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

// Reverse geocode coordinates via Mappls REST API (proxied securely on backend)
router.get('/geocode/reverse', async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!isValidCoordinate(lat, lng)) {
    return res.status(400).json({ error: 'Valid lat and lng query parameters are required.' });
  }
  try {
    const geo = await reverseGeocodeMappls(lat, lng);
    if (!geo) {
      return res.status(404).json({ error: 'No Indian address found for these coordinates.' });
    }
    res.json(geo);
  } catch (err) {
    if (err.code === 'MAPPLS_NOT_CONFIGURED') {
      return res.status(503).json({ error: err.message, code: 'MAPPLS_NOT_CONFIGURED' });
    }
    res.status(502).json({ error: 'Unable to reverse geocode coordinates via Mappls right now.' });
  }
});

// Authenticated customer live delivery tracking (strictly order-level authorized)
router.get('/orders/:orderNumber/tracking', authenticateCustomer, (req, res) => {
  const order = db.prepare(`
    SELECT id, order_number, customer_id, status, delivery_address, delivery_location,
           delivery_landmark, delivery_lat, delivery_lng
    FROM orders
    WHERE order_number = ?
  `).get(req.params.orderNumber);

  if (!order) {
    return res.status(404).json({ error: 'Order not found.' });
  }
  if (order.customer_id !== req.customer.id) {
    return res.status(403).json({ error: 'Access denied. You can only track your own orders.' });
  }

  const isTerminal = order.status === 'delivered' || order.status === 'cancelled';
  const track = isTerminal
    ? null
    : db.prepare(`
        SELECT driver_name, driver_phone, lat, lng, accuracy_m, is_active, updated_at
        FROM delivery_tracking
        WHERE order_id = ? AND is_active = 1
      `).get(order.id);

  res.json({
    order_number: order.order_number,
    status: order.status,
    destination: {
      address: order.delivery_address,
      location: order.delivery_location,
      landmark: order.delivery_landmark,
      lat: order.delivery_lat,
      lng: order.delivery_lng,
    },
    tracking: track || null,
  });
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
  const zoneEval = (parsedLat !== null && parsedLng !== null && isValidCoordinate(parsedLat, parsedLng))
    ? evaluateDeliveryLocation(parsedLat, parsedLng)
    : { serviceable: true, zone: null, delivery_fee: paySettings ? Number(paySettings.delivery_fee || 30) : 30, min_free_delivery: paySettings ? Number(paySettings.free_delivery_above || 499) : 499 };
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
        SELECT p.id, p.name, p.selling_price, p.mrp, p.status, p.allow_kg_selection, i.available_stock
        FROM products p
        JOIN inventory i ON i.product_id = p.id
        WHERE p.id = ?
      `).get(item.product_id);
      if (!prod || prod.status !== 'active') throw new Error(`Product "${item.name || item.product_id}" is unavailable.`);
      if (prod.available_stock < qty) throw new Error(`Insufficient stock for "${prod.name}". Only ${prod.available_stock} left.`);
      let unitPrice = prod.selling_price;
      let mrp = prod.mrp;
      let variantId = null;
      let itemName = prod.name;
      if (item.variant_id) {
        const variant = db.prepare('SELECT * FROM product_variants WHERE id = ? AND product_id = ? AND is_active = 1').get(item.variant_id, prod.id);
        if (variant) {
          unitPrice = variant.selling_price;
          mrp = variant.mrp;
          variantId = variant.id;
        }
      } else if (prod.allow_kg_selection && item.kg_multiplier) {
        const mult = Number(item.kg_multiplier);
        if ([0.25, 0.5, 1, 2, 5].includes(mult)) {
          unitPrice = Math.round(prod.selling_price * mult * 100) / 100;
          mrp = prod.mrp ? Math.round(prod.mrp * mult * 100) / 100 : null;
          itemName = `${prod.name} (${mult < 1 ? (mult * 1000) + 'g' : mult + ' kg'})`;
        }
      }
      const lineTotal = Math.round(unitPrice * qty * 100) / 100;
      subtotal += lineTotal;
      verifiedItems.push({ product_id: prod.id, variant_id: variantId, product_name: itemName, unit_price: unitPrice, mrp, quantity: qty, line_total: lineTotal });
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
      customer_email: req.customer.normalized_email || req.customer.email || null,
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

// Public active offers & coupons for the front page
router.get('/offers', (req, res) => {
  const offers = db.prepare('SELECT id, code, title, description, discount_type, discount_value, min_order FROM coupons WHERE is_active = 1 ORDER BY id DESC').all();
  res.json({ offers });
});

// Public active product catalog (NEVER exposes purchase_price or supplier info)
router.get('/catalog', (req, res) => {
  const { category, search, sort = 'popular', location = 'Chennai Central' } = req.query;

  let where = [`p.status = 'active'`, `(c.id IS NULL OR c.is_active = 1)`];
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
           p.weight, p.weight_unit, p.packaging_type, p.allow_kg_selection,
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

  const paySettings = db.prepare('SELECT * FROM payment_settings WHERE id = 1').get();
  if (paySettings && paySettings.accepting_orders === 0) {
    return res.status(403).json({ error: 'Ordering is currently paused by the store admin. Please try again later.' });
  }

  let finalPaymentMethod = 'Cash on Delivery';
  let initialPaymentStatus = 'cod_pending';

  if (payment_method === 'Direct UPI QR') {
    const upiEnabled = paySettings && (paySettings.enable_gpay_qr || paySettings.enable_phonepe_qr || paySettings.enable_other_upi);
    if (!upiEnabled) {
      return res.status(400).json({ error: 'Direct UPI QR payment is currently disabled by Admin.' });
    }
    finalPaymentMethod = 'Direct UPI QR';
    initialPaymentStatus = 'pending_verification';
  } else if (payment_method === 'Cash on Delivery') {
    if (paySettings && !paySettings.enable_cod) {
      return res.status(400).json({ error: 'Cash on Delivery is currently disabled by Admin.' });
    }
  } else {
    return res.status(400).json({
      error: 'UPI Gateway payments must be verified automatically through the UPI Payment Gateway before order confirmation.',
    });
  }

  const parsedLat = delivery_lat !== null && delivery_lat !== '' ? Number(delivery_lat) : null;
  const parsedLng = delivery_lng !== null && delivery_lng !== '' ? Number(delivery_lng) : null;
  const zoneEval = {
    serviceable: true,
    zone: null,
    delivery_fee: paySettings ? Number(paySettings.delivery_fee || 30) : 30,
    min_free_delivery: paySettings ? Number(paySettings.free_delivery_above || 499) : 499,
  };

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
        SELECT p.id, p.name, p.selling_price, p.mrp, p.status, p.allow_kg_selection,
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
      let itemName = prod.name;

      if (item.variant_id) {
        const variant = db.prepare('SELECT * FROM product_variants WHERE id = ? AND product_id = ? AND is_active = 1').get(item.variant_id, prod.id);
        if (variant) {
          unitPrice = variant.selling_price;
          mrp = variant.mrp;
          variantId = variant.id;
        }
      } else if (prod.allow_kg_selection && item.kg_multiplier) {
        const mult = Number(item.kg_multiplier);
        if ([0.25, 0.5, 1, 2, 5].includes(mult)) {
          unitPrice = Math.round(prod.selling_price * mult * 100) / 100;
          mrp = prod.mrp ? Math.round(prod.mrp * mult * 100) / 100 : null;
          itemName = `${prod.name} (${mult < 1 ? (mult * 1000) + 'g' : mult + ' kg'})`;
        }
      }

      const lineTotal = Math.round(unitPrice * qty * 100) / 100;
      subtotal += lineTotal;

      verifiedItems.push({
        product_id: prod.id,
        variant_id: variantId,
        product_name: itemName,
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
        order_number, customer_id, customer_email, customer_name, customer_phone,
        delivery_location, delivery_address, delivery_lat, delivery_lng,
        delivery_accuracy_m, delivery_landmark, delivery_instructions,
        delivery_zone_id, delivery_zone_name,
        subtotal, packing_fee, cod_fee, delivery_fee, total_amount, payment_method, payment_status, payment_ref, delivery_otp, status
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'placed')
    `).run(
      orderNumber,
      req.customer.id,
      req.customer.normalized_email || req.customer.email || null,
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
    broadcastEvent('order_updated', { order_number: order.order_number });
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
