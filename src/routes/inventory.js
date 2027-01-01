const express = require('express');
const { db } = require('../db/schema');
const { authenticateAdmin, requirePermission, hasPermission, logAudit } = require('../middleware/auth');
const { broadcastEvent } = require('../services/events');

const router = express.Router();
router.use(authenticateAdmin);

// Dashboard overview KPIs
router.get('/dashboard', requirePermission('dashboard:view'), (req, res) => {
  const orderStats = db.prepare(`
    SELECT
      COUNT(*) as total_orders,
      COALESCE(SUM(CASE WHEN status != 'cancelled' THEN total_amount ELSE 0 END), 0) as total_revenue,
      COUNT(CASE WHEN status = 'delivered' THEN 1 END) as delivered_orders,
      COUNT(CASE WHEN status = 'placed' THEN 1 END) as pending_orders,
      COUNT(CASE WHEN status = 'preparing' THEN 1 END) as preparing_orders,
      COUNT(CASE WHEN status = 'out_for_delivery' THEN 1 END) as out_for_delivery_orders
    FROM orders
  `).get();

  const productStats = db.prepare(`
    SELECT
      COUNT(*) as total_products,
      COUNT(CASE WHEN status = 'active' THEN 1 END) as active_products,
      COUNT(CASE WHEN status = 'draft' THEN 1 END) as draft_products,
      COUNT(CASE WHEN status = 'disabled' THEN 1 END) as disabled_products
    FROM products
  `).get();

  const lowStockAlerts = db.prepare(`
    SELECT p.id, p.name, p.primary_barcode, i.available_stock, i.min_stock_level, i.stock_unit,
           (SELECT image_url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC LIMIT 1) as primary_image
    FROM inventory i
    JOIN products p ON p.id = i.product_id
    WHERE p.status != 'archived' AND i.available_stock <= i.min_stock_level
    ORDER BY i.available_stock ASC
    LIMIT 10
  `).all();

  const recentOrders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 6').all();
  const serviceAreas = db.prepare('SELECT * FROM service_areas ORDER BY id ASC').all();

  res.json({ orderStats, productStats, lowStockAlerts, recentOrders, serviceAreas });
});

// Inventory overview
router.get('/inventory', requirePermission('products:view'), (req, res) => {
  const canViewCost = hasPermission(req.admin, 'products:view_cost');
  const rows = db.prepare(`
    SELECT i.*, p.name as product_name, p.brand, p.primary_barcode, p.selling_price, p.purchase_price, p.status as product_status,
           c.name as category_name, s.name as supplier_name,
           (SELECT image_url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC LIMIT 1) as primary_image
    FROM inventory i
    JOIN products p ON p.id = i.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN suppliers s ON s.id = i.supplier_id
    WHERE p.status != 'archived'
    ORDER BY (i.available_stock <= i.min_stock_level) DESC, i.available_stock ASC
  `).all();

  const items = rows.map((r) => {
    if (!canViewCost) delete r.purchase_price;
    return {
      ...r,
      stock_status: r.available_stock === 0 ? 'out_of_stock' : (r.available_stock <= r.min_stock_level ? 'low_stock' : 'in_stock'),
    };
  });

  res.json({ inventory: items });
});

// Stock adjustment
router.post('/inventory/:productId/adjust', requirePermission('products:edit_stock'), (req, res) => {
  const { available_stock, min_stock_level, notes } = req.body || {};
  const newStock = parseInt(available_stock, 10);
  if (!Number.isInteger(newStock) || newStock < 0) {
    return res.status(400).json({ error: 'Stock quantity must be a non-negative integer.' });
  }

  const inv = db.prepare('SELECT * FROM inventory WHERE product_id = ?').get(req.params.productId);
  if (!inv) return res.status(404).json({ error: 'Inventory record not found.' });

  const diff = newStock - inv.available_stock;
  const adjustTx = db.transaction(() => {
    db.prepare(`
      UPDATE inventory
      SET available_stock = ?,
          total_stock = MAX(0, total_stock + ?),
          min_stock_level = COALESCE(?, min_stock_level),
          updated_at = CURRENT_TIMESTAMP
      WHERE product_id = ?
    `).run(newStock, diff, min_stock_level !== undefined ? parseInt(min_stock_level, 10) : null, req.params.productId);

    db.prepare(`
      INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, reference_type, notes, performed_by)
      VALUES (?, 'adjustment', ?, ?, ?, 'manual_adjust', ?, ?)
    `).run(req.params.productId, diff, inv.available_stock, newStock, notes || 'Manual stock adjustment', req.admin.id);
  });

  adjustTx();
  logAudit(req.admin, 'adjust_stock', 'inventory', req.params.productId, { available_stock: inv.available_stock }, { available_stock: newStock, notes }, req);
  broadcastEvent('stock_updated', { product_id: Number(req.params.productId), available_stock: newStock });

  res.json({ ok: true, available_stock: newStock });
});

// Stock movements
router.get('/inventory/movements', requirePermission('products:view'), (req, res) => {
  const rows = db.prepare(`
    SELECT m.*, p.name as product_name, p.primary_barcode, u.username as performed_by_username
    FROM stock_movements m
    JOIN products p ON p.id = m.product_id
    LEFT JOIN admin_users u ON u.id = m.performed_by
    ORDER BY m.created_at DESC
    LIMIT 100
  `).all();
  res.json({ movements: rows });
});

// Suppliers
router.get('/suppliers', requirePermission('products:view'), (req, res) => {
  const suppliers = db.prepare('SELECT * FROM suppliers ORDER BY name ASC').all();
  res.json({ suppliers });
});

router.post('/suppliers', requirePermission('suppliers:manage'), (req, res) => {
  const { name, contact_person, phone, email, address, gst_number } = req.body || {};
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'Supplier name is required.' });
  }
  const r = db.prepare(`
    INSERT INTO suppliers (name, contact_person, phone, email, address, gst_number)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(String(name).trim(), contact_person || null, phone || null, email || null, address || null, gst_number || null);

  logAudit(req.admin, 'create_supplier', 'supplier', r.lastInsertRowid, null, { name }, req);
  res.status(201).json({ id: r.lastInsertRowid });
});

// Purchase Records (updates stock & purchase_price, NEVER auto-changes selling_price!)
router.get('/purchases', requirePermission('products:view_cost'), (req, res) => {
  const purchases = db.prepare(`
    SELECT pr.*, s.name as supplier_name, p.name as product_name, p.primary_barcode, p.selling_price as current_selling_price,
           u.username as recorded_by_username
    FROM purchase_records pr
    JOIN suppliers s ON s.id = pr.supplier_id
    JOIN products p ON p.id = pr.product_id
    LEFT JOIN admin_users u ON u.id = pr.recorded_by
    ORDER BY pr.created_at DESC
    LIMIT 100
  `).all();
  res.json({ purchases });
});

router.post('/purchases', requirePermission('suppliers:manage'), (req, res) => {
  const { supplier_id, product_id, invoice_number, quantity, purchase_price, purchase_date, notes } = req.body || {};
  const qty = parseInt(quantity, 10);
  const cost = parseFloat(purchase_price);

  if (!supplier_id || !product_id || !invoice_number || !Number.isInteger(qty) || qty <= 0 || !Number.isFinite(cost) || cost < 0) {
    return res.status(400).json({ error: 'Supplier, product, invoice number, positive quantity, and valid purchase price are required.' });
  }

  const purchaseTx = db.transaction(() => {
    const inv = db.prepare('SELECT available_stock FROM inventory WHERE product_id = ?').get(product_id);
    if (!inv) throw new Error('Inventory record not found for product.');

    const totalCost = Math.round(qty * cost * 100) / 100;
    const pr = db.prepare(`
      INSERT INTO purchase_records (supplier_id, product_id, invoice_number, quantity, purchase_price, total_cost, purchase_date, notes, recorded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(supplier_id, product_id, String(invoice_number).trim(), qty, cost, totalCost, purchase_date || new Date().toISOString().slice(0, 10), notes || null, req.admin.id);

    // Update stock & latest purchase_price ONLY — selling_price remains untouched until authorised admin updates it
    db.prepare(`
      UPDATE inventory
      SET available_stock = available_stock + ?,
          total_stock = total_stock + ?,
          supplier_id = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE product_id = ?
    `).run(qty, qty, supplier_id, product_id);

    db.prepare(`UPDATE products SET purchase_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(cost, product_id);

    db.prepare(`
      INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, unit_cost, reference_type, reference_id, notes, performed_by)
      VALUES (?, 'purchase', ?, ?, ?, ?, 'purchase_invoice', ?, ?, ?)
    `).run(product_id, qty, inv.available_stock, inv.available_stock + qty, cost, String(invoice_number).trim(), `Goods received (Invoice ${invoice_number})`, req.admin.id);

    return pr.lastInsertRowid;
  });

  try {
    const id = purchaseTx();
    logAudit(req.admin, 'record_purchase', 'purchase_record', id, null, { supplier_id, product_id, invoice_number, qty, purchase_price: cost }, req);
    broadcastEvent('stock_updated', { product_id: Number(product_id) });
    res.status(201).json({ id, note: 'Stock updated. Selling price was preserved and requires authorised admin approval to change.' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Orders Management
router.get('/orders', requirePermission('orders:view'), (req, res) => {
  const orders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 100').all();
  const itemsStmt = db.prepare('SELECT * FROM order_items WHERE order_id = ?');
  const enriched = orders.map((o) => ({ ...o, items: itemsStmt.all(o.id) }));
  res.json({ orders: enriched });
});

router.patch('/orders/:id/status', requirePermission('orders:manage'), (req, res) => {
  const { status } = req.body || {};
  if (!['placed', 'preparing', 'out_for_delivery', 'delivered', 'cancelled'].includes(status)) {
    return res.status(400).json({ error: 'Invalid order status.' });
  }
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  const tx = db.transaction(() => {
    if (status === 'cancelled' && order.status !== 'cancelled') {
      const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id);
      for (const item of items) {
        const inv = db.prepare('SELECT available_stock FROM inventory WHERE product_id = ?').get(item.product_id);
        const prev = inv ? inv.available_stock : 0;
        db.prepare(`
          UPDATE inventory
          SET available_stock = available_stock + ?, total_stock = total_stock + ?, sold_quantity = MAX(0, sold_quantity - ?), updated_at = CURRENT_TIMESTAMP
          WHERE product_id = ?
        `).run(item.quantity, item.quantity, item.quantity, item.product_id);
        db.prepare(`
          INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, reference_type, reference_id, notes, performed_by)
          VALUES (?, 'return', ?, ?, ?, 'order_cancel', ?, ?, ?)
        `).run(item.product_id, item.quantity, prev, prev + item.quantity, order.order_number, `Admin cancelled ${order.order_number}`, req.admin.id);
      }
    }
    db.prepare('UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, order.id);
  });

  tx();
  logAudit(req.admin, 'update_order_status', 'order', order.id, { status: order.status }, { status }, req);
  if (status === 'cancelled') broadcastEvent('stock_updated', { order_id: order.id });
  res.json({ ok: true, status });
});

// Audit Logs
router.get('/audit-logs', requirePermission('dashboard:view'), (req, res) => {
  const logs = db.prepare('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT 150').all();
  res.json({ logs });
});

// Categories management
router.get('/categories', requirePermission('products:view'), (req, res) => {
  const categories = db.prepare('SELECT * FROM categories ORDER BY sort_order ASC, name ASC').all();
  const subcategories = db.prepare('SELECT * FROM subcategories ORDER BY name ASC').all();
  res.json({ categories, subcategories });
});

// Payment & QR Settings (Admin configures UPI ID, Bank Name, QR Image, and enabled payment methods)
router.get('/payment-settings', requirePermission('dashboard:view'), (req, res) => {
  const settings = db.prepare('SELECT * FROM payment_settings WHERE id = 1').get();
  res.json({ settings });
});

router.put('/payment-settings', requirePermission('orders:manage'), (req, res) => {
  const {
    merchant_name = 'AKS MiniMart',
    upi_id = '',
    bank_name = '',
    qr_image_url = '',
    enable_gpay_qr = true,
    enable_phonepe_qr = true,
    enable_cod = true,
    enable_other_upi = true,
  } = req.body || {};

  db.prepare(`
    UPDATE payment_settings
    SET merchant_name = ?, upi_id = ?, bank_name = ?, qr_image_url = ?,
        enable_gpay_qr = ?, enable_phonepe_qr = ?, enable_cod = ?, enable_other_upi = ?,
        updated_by = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = 1
  `).run(
    String(merchant_name || 'AKS MiniMart').trim(),
    String(upi_id || '').trim(),
    String(bank_name || '').trim(),
    String(qr_image_url || '').trim(),
    enable_gpay_qr ? 1 : 0,
    enable_phonepe_qr ? 1 : 0,
    enable_cod ? 1 : 0,
    enable_other_upi ? 1 : 0,
    req.admin.id
  );

  logAudit(req.admin, 'update_payment_settings', 'payment_settings', 1, null, { upi_id, bank_name, enable_gpay_qr, enable_phonepe_qr }, req);
  broadcastEvent('catalog_refresh', { payment_settings_updated: true });
  res.json({ ok: true, settings: db.prepare('SELECT * FROM payment_settings WHERE id = 1').get() });
});

// Verify Bank-Side Payment Received for an Order
router.patch('/orders/:id/verify-payment', requirePermission('orders:manage'), (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  const settings = db.prepare('SELECT bank_name FROM payment_settings WHERE id = 1').get();
  const bankLabel = (settings && settings.bank_name) || 'AKS Business Bank';

  db.prepare("UPDATE orders SET payment_status = 'bank_verified', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(order.id);

  if (order.customer_id) {
    db.prepare(`
      INSERT INTO customer_notifications (customer_id, title, message, type)
      VALUES (?, ?, ?, 'success')
    `).run(
      order.customer_id,
      `Bank Payment Verified – ${order.order_number}`,
      `₹${order.total_amount} received by ${bankLabel} (${order.payment_method}${order.payment_ref ? ', Ref: ' + order.payment_ref : ''}). Your order is confirmed!`
    );
  }

  logAudit(req.admin, 'verify_bank_payment', 'order', order.id, { payment_status: order.payment_status }, { payment_status: 'bank_verified' }, req);
  res.json({ ok: true, payment_status: 'bank_verified', bank_name: bankLabel });
});

module.exports = router;
