const crypto = require('crypto');
const { db } = require('../db/schema');
const { broadcastEvent } = require('./events');

function getGatewayCredentials() {
  return {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
  };
}

function isGatewayConfigured() {
  const { keyId, keySecret } = getGatewayCredentials();
  return Boolean(keyId && keySecret);
}

function timingSafeEqualHex(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyCheckoutSignature({ gatewayOrderId, gatewayPaymentId, signature }) {
  const { keySecret } = getGatewayCredentials();
  if (!keySecret || !gatewayOrderId || !gatewayPaymentId || !signature) return false;
  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${gatewayOrderId}|${gatewayPaymentId}`)
    .digest('hex');
  return timingSafeEqualHex(expected, String(signature));
}

function verifyWebhookSignature({ rawBody, signature }) {
  const { webhookSecret } = getGatewayCredentials();
  if (!webhookSecret || !rawBody || !signature) return false;
  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody)
    .digest('hex');
  return timingSafeEqualHex(expected, String(signature));
}

async function createGatewayOrder({ amountPaise, receipt, notes = {} }) {
  const { keyId, keySecret } = getGatewayCredentials();
  if (!keyId || !keySecret) {
    const err = new Error('UPI payment gateway is not configured on the server. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Vercel Environment Variables.');
    err.statusCode = 503;
    throw err;
  }
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const res = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency: 'INR',
      receipt,
      payment_capture: 1,
      notes,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) {
    const msg = (data.error && data.error.description) || 'Failed to create gateway UPI order.';
    const err = new Error(msg);
    err.statusCode = 502;
    throw err;
  }
  return data;
}

async function fetchGatewayPayment(paymentId) {
  const { keyId, keySecret } = getGatewayCredentials();
  if (!keyId || !keySecret) {
    const err = new Error('UPI payment gateway credentials are not configured.');
    err.statusCode = 503;
    throw err;
  }
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const res = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Basic ${auth}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) {
    const msg = (data.error && data.error.description) || 'Unable to verify payment with gateway.';
    const err = new Error(msg);
    err.statusCode = 502;
    throw err;
  }
  return data;
}

/**
 * Idempotently verifies payment attributes and creates/confirms the AKS MiniMart order.
 * Safe against duplicate webhooks or concurrent verify + webhook calls.
 */
function finalizeVerifiedUpiPayment({ intent, gatewayPayment, verifiedVia }) {
  if (!intent || !gatewayPayment) {
    throw new Error('Missing payment intent or gateway payment payload.');
  }

  // Strict server-side verification of payment ID, order ID, amount, currency, and captured status
  if (gatewayPayment.order_id !== intent.gateway_order_id) {
    throw new Error('Gateway order reference mismatch.');
  }
  if (Number(gatewayPayment.amount) !== Number(intent.amount_paise)) {
    throw new Error(`Payment amount mismatch (expected ${intent.amount_paise} paise, got ${gatewayPayment.amount}).`);
  }
  if (String(gatewayPayment.currency || '').toUpperCase() !== String(intent.currency || 'INR').toUpperCase()) {
    throw new Error('Payment currency mismatch.');
  }
  if (gatewayPayment.status !== 'captured') {
    throw new Error(`Payment is not captured yet (status: ${gatewayPayment.status}).`);
  }

  const finalizeTx = db.transaction(() => {
    const freshIntent = db.prepare('SELECT * FROM payment_intents WHERE id = ?').get(intent.id);
    if (freshIntent.status === 'paid' && freshIntent.order_id) {
      const existingOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(freshIntent.order_id);
      return { duplicate: true, order: existingOrder };
    }

    const existingTx = db.prepare('SELECT order_id FROM payment_transactions WHERE gateway_payment_id = ?').get(gatewayPayment.id);
    if (existingTx && existingTx.order_id) {
      const existingOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(existingTx.order_id);
      return { duplicate: true, order: existingOrder };
    }

    const cartItems = JSON.parse(freshIntent.cart_json || '[]');
    const deliv = JSON.parse(freshIntent.delivery_json || '{}');

    const verifiedItems = [];
    for (const item of cartItems) {
      const qty = parseInt(item.quantity, 10);
      const prod = db.prepare(`
        SELECT p.id, p.name, p.selling_price, p.mrp, p.status, i.available_stock
        FROM products p
        JOIN inventory i ON i.product_id = p.id
        WHERE p.id = ?
      `).get(item.product_id);

      if (!prod || prod.status !== 'active') {
        throw new Error(`Product "${item.product_name || item.product_id}" is no longer available.`);
      }
      if (prod.available_stock < qty) {
        throw new Error(`Insufficient stock for "${prod.name}" after payment.`);
      }
      verifiedItems.push({
        product_id: prod.id,
        variant_id: item.variant_id || null,
        product_name: prod.name,
        unit_price: item.unit_price,
        mrp: item.mrp,
        quantity: qty,
        line_total: item.line_total,
        prev_stock: prod.available_stock,
      });
    }

    const orderNumber = 'ORD-2027-' + String(Math.floor(100000 + Math.random() * 900000));
    const deliveryOtp = String(Math.floor(1000 + Math.random() * 9000));
    const methodLabel = `UPI (${String(gatewayPayment.method || 'upi').toUpperCase()})`;

    const orderRes = db.prepare(`
      INSERT INTO orders (
        order_number, customer_id, customer_email, customer_name, customer_phone,
        delivery_location, delivery_address, delivery_lat, delivery_lng,
        delivery_accuracy_m, delivery_landmark, delivery_instructions,
        delivery_zone_id, delivery_zone_name,
        subtotal, packing_fee, cod_fee, delivery_fee, total_amount, payment_method, payment_status, payment_ref, delivery_otp, status
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PAID', ?, ?, 'placed')
    `).run(
      orderNumber,
      freshIntent.customer_id,
      deliv.customer_email || null,
      deliv.customer_name,
      deliv.customer_phone,
      deliv.delivery_location || 'Map Pin',
      deliv.delivery_address,
      deliv.delivery_lat ?? null,
      deliv.delivery_lng ?? null,
      deliv.delivery_accuracy_m ?? null,
      deliv.delivery_landmark || null,
      deliv.delivery_instructions || null,
      deliv.delivery_zone_id ?? null,
      deliv.delivery_zone_name || null,
      deliv.subtotal,
      Number(deliv.packing_fee || 0),
      0,
      deliv.delivery_fee,
      freshIntent.amount,
      methodLabel,
      freshIntent.payment_ref,
      deliveryOtp
    );

    const orderId = orderRes.lastInsertRowid;
    const insertItem = db.prepare(`
      INSERT INTO order_items (order_id, product_id, variant_id, product_name, unit_price, mrp, quantity, line_total)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const deductStock = db.prepare(`
      UPDATE inventory
      SET available_stock = available_stock - ?, total_stock = total_stock - ?, sold_quantity = sold_quantity + ?, updated_at = CURRENT_TIMESTAMP
      WHERE product_id = ?
    `);
    const insertMovement = db.prepare(`
      INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, reference_type, reference_id, notes)
      VALUES (?, 'sale', ?, ?, ?, 'order', ?, ?)
    `);

    for (const vi of verifiedItems) {
      insertItem.run(orderId, vi.product_id, vi.variant_id, vi.product_name, vi.unit_price, vi.mrp, vi.quantity, vi.line_total);
      deductStock.run(vi.quantity, vi.quantity, vi.quantity, vi.product_id);
      insertMovement.run(vi.product_id, -vi.quantity, vi.prev_stock, vi.prev_stock - vi.quantity, orderNumber, `UPI Paid Order ${orderNumber}`);
    }

    db.prepare(`
      INSERT OR IGNORE INTO payment_transactions (
        payment_ref, order_id, order_number, customer_id, gateway,
        gateway_order_id, gateway_payment_id, amount, currency,
        method, upi_vpa, status, verified_via, raw_payload
      )
      VALUES (?, ?, ?, ?, 'razorpay', ?, ?, ?, ?, ?, ?, 'PAID', ?, ?)
    `).run(
      freshIntent.payment_ref,
      orderId,
      orderNumber,
      freshIntent.customer_id,
      freshIntent.gateway_order_id,
      gatewayPayment.id,
      freshIntent.amount,
      freshIntent.currency,
      gatewayPayment.method || 'upi',
      gatewayPayment.vpa || null,
      verifiedVia,
      JSON.stringify({ id: gatewayPayment.id, order_id: gatewayPayment.order_id, status: gatewayPayment.status, method: gatewayPayment.method, vpa: gatewayPayment.vpa || null })
    );

    db.prepare(`
      UPDATE payment_intents
      SET status = 'paid', order_id = ?, order_number = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(orderId, orderNumber, freshIntent.id);

    db.prepare(`
      INSERT INTO customer_notifications (customer_id, title, message, type)
      VALUES (?, ?, ?, 'success')
    `).run(
      freshIntent.customer_id,
      `Payment Verified & Order Confirmed – ${orderNumber}`,
      `₹${freshIntent.amount} paid via ${methodLabel} (Payment ID: ${gatewayPayment.id}). Your Delivery OTP is ${deliveryOtp}.`
    );

    const createdOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    return { duplicate: false, order: createdOrder };
  });

  const result = finalizeTx();
  if (!result.duplicate) {
    broadcastEvent('stock_updated', { order_number: result.order.order_number });
  }
  return result;
}

function recordFailedUpiPayment({ intent, gatewayPayment, reason, verifiedVia }) {
  if (!intent) return;
  db.prepare(`
    UPDATE payment_intents
    SET status = 'failed', failure_reason = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status != 'paid'
  `).run(String(reason || 'Payment failed'), intent.id);

  if (gatewayPayment && gatewayPayment.id) {
    db.prepare(`
      INSERT OR IGNORE INTO payment_transactions (
        payment_ref, order_id, order_number, customer_id, gateway,
        gateway_order_id, gateway_payment_id, amount, currency,
        method, upi_vpa, status, verified_via, raw_payload
      )
      VALUES (?, NULL, NULL, ?, 'razorpay', ?, ?, ?, ?, ?, ?, 'FAILED', ?, ?)
    `).run(
      intent.payment_ref,
      intent.customer_id,
      intent.gateway_order_id,
      gatewayPayment.id,
      intent.amount,
      intent.currency,
      gatewayPayment.method || 'upi',
      gatewayPayment.vpa || null,
      verifiedVia,
      JSON.stringify({ id: gatewayPayment.id, status: gatewayPayment.status, error_description: gatewayPayment.error_description || reason })
    );
  }
}

module.exports = {
  getGatewayCredentials,
  isGatewayConfigured,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  createGatewayOrder,
  fetchGatewayPayment,
  finalizeVerifiedUpiPayment,
  recordFailedUpiPayment,
};
