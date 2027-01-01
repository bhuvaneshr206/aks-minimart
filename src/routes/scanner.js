const express = require('express');
const { db } = require('../db/schema');
const { authenticateAdmin, requirePermission, hasPermission, logAudit } = require('../middleware/auth');
const { lookupBarcode } = require('../services/barcodeLookup');
const { broadcastEvent } = require('../services/events');

const router = express.Router();
router.use(authenticateAdmin);

// Single barcode lookup (camera, USB, Bluetooth, manual)
router.post('/lookup', requirePermission('scanner:use'), async (req, res) => {
  const { barcode, format, scan_mode = 'manual', device_info } = req.body || {};
  const result = await lookupBarcode({
    rawBarcode: barcode,
    hintedFormat: format,
    scanMode: scan_mode,
    adminId: req.admin.id,
    deviceInfo: device_info || req.headers['user-agent']?.slice(0, 120),
  });

  // Hide purchase_price on existing_product if user lacks products:view_cost
  if (result.existing_product && !hasPermission(req.admin, 'products:view_cost')) {
    delete result.existing_product.purchase_price;
  }

  res.json(result);
});

// Scan history
router.get('/history', requirePermission('scanner:use'), (req, res) => {
  const rows = db.prepare(`
    SELECT h.*, p.name as product_name, p.selling_price, p.status as product_status, u.username as scanned_by_username
    FROM barcode_scan_history h
    LEFT JOIN products p ON p.id = h.product_id
    LEFT JOIN admin_users u ON u.id = h.scanned_by
    ORDER BY h.created_at DESC
    LIMIT 100
  `).all();
  res.json({ history: rows });
});

// Pending (Draft) products
router.get('/pending', requirePermission('products:view'), (req, res) => {
  const rows = db.prepare(`
    SELECT p.*, c.name as category_name,
           COALESCE(i.available_stock, 0) as available_stock,
           COALESCE(i.stock_unit, 'Piece') as stock_unit,
           (SELECT image_url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC LIMIT 1) as primary_image
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN inventory i ON i.product_id = p.id
    WHERE p.status = 'draft'
    ORDER BY p.updated_at DESC
  `).all();

  const canViewCost = hasPermission(req.admin, 'products:view_cost');
  const sanitized = rows.map((r) => {
    if (!canViewCost) delete r.purchase_price;
    return r;
  });
  res.json({ pending_products: sanitized });
});

// Imported batches & items
router.get('/imported', requirePermission('products:view'), (req, res) => {
  const batches = db.prepare(`
    SELECT b.*, u.username as created_by_username
    FROM product_import_batches b
    LEFT JOIN admin_users u ON u.id = b.created_by
    ORDER BY b.created_at DESC
    LIMIT 25
  `).all();

  const activeBatchId = req.query.batch_id || (batches[0] ? batches[0].id : null);
  let items = [];
  if (activeBatchId) {
    items = db.prepare(`
      SELECT * FROM product_import_items
      WHERE batch_id = ? AND item_status != 'removed'
      ORDER BY id DESC
    `).all(activeBatchId);
  }
  res.json({ batches, active_batch_id: activeBatchId, items });
});

// Bulk scan: add a scanned barcode to a batch
router.post('/bulk/scan', requirePermission('scanner:use'), async (req, res) => {
  const { batch_id, barcode, format, scan_mode = 'bulk' } = req.body || {};

  let batchId = batch_id;
  if (!batchId) {
    const bRes = db.prepare(`
      INSERT INTO product_import_batches (batch_name, import_type, created_by)
      VALUES (?, 'bulk_scan', ?)
    `).run(`Bulk Scan ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, req.admin.id);
    batchId = bRes.lastInsertRowid;
  }

  const lookup = await lookupBarcode({
    rawBarcode: barcode,
    hintedFormat: format,
    scanMode: scan_mode,
    adminId: req.admin.id,
  });

  if (!lookup.valid) {
    return res.status(400).json({ error: lookup.error });
  }

  // Check if already in this batch
  const inBatch = db.prepare(`
    SELECT id FROM product_import_items
    WHERE batch_id = ? AND barcode = ? AND item_status != 'removed'
  `).get(batchId, lookup.barcode);
  if (inBatch) {
    return res.json({ batch_id: batchId, already_in_batch: true, message: `Barcode ${lookup.barcode} is already in this bulk list.` });
  }

  let itemStatus = 'unrecognised';
  let rawData = {
    barcode: lookup.barcode,
    name: '',
    brand: '',
    image_url: '',
    weight: '',
    weight_unit: 'g',
    purchase_price: '',
    selling_price: '',
    stock: 10,
    stock_unit: 'Packet',
    category_name: 'Mini Mart',
    status: 'draft',
  };

  if (lookup.duplicate && lookup.existing_product) {
    itemStatus = 'duplicate';
    const ep = lookup.existing_product;
    rawData = {
      barcode: lookup.barcode,
      existing_product_id: ep.id,
      name: ep.name,
      brand: ep.brand || '',
      image_url: ep.primary_image || '',
      weight: ep.weight || '',
      weight_unit: ep.weight_unit || 'g',
      purchase_price: hasPermission(req.admin, 'products:view_cost') ? ep.purchase_price : '',
      selling_price: ep.selling_price,
      stock: ep.available_stock || 0,
      stock_unit: ep.stock_unit || 'Piece',
      category_name: ep.category_name || 'Mini Mart',
      status: ep.status,
    };
  } else if (lookup.found && lookup.retrieved) {
    itemStatus = 'pending';
    const r = lookup.retrieved;
    rawData = {
      barcode: lookup.barcode,
      name: r.name || '',
      brand: r.brand || '',
      image_url: r.image_url || '',
      weight: r.weight || '',
      weight_unit: r.weight_unit || 'g',
      description: r.description || '',
      ingredients: r.ingredients || '',
      manufacturer: r.manufacturer || '',
      packaging_type: r.packaging_type || '',
      purchase_price: '',
      selling_price: '',
      stock: 10,
      stock_unit: 'Packet',
      category_name: r.category_suggestion || 'Mini Mart',
      status: 'draft',
    };
  }

  const ins = db.prepare(`
    INSERT INTO product_import_items (batch_id, barcode, product_id, raw_data, item_status)
    VALUES (?, ?, ?, ?, ?)
  `).run(batchId, lookup.barcode, lookup.existing_product?.id || null, JSON.stringify(rawData), itemStatus);

  db.prepare('UPDATE product_import_batches SET total_items = total_items + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(batchId);

  const item = db.prepare('SELECT * FROM product_import_items WHERE id = ?').get(ins.lastInsertRowid);
  res.json({ batch_id: batchId, item, lookup });
});

// Bulk CSV Import
router.post('/bulk/import-csv', requirePermission('products:create'), (req, res) => {
  const { rows } = req.body || {};
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ error: 'No CSV rows provided.' });
  }

  const bRes = db.prepare(`
    INSERT INTO product_import_batches (batch_name, import_type, total_items, created_by)
    VALUES (?, 'csv_import', ?, ?)
  `).run(`CSV Import ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, rows.length, req.admin.id);
  const batchId = bRes.lastInsertRowid;

  const insertItem = db.prepare(`
    INSERT INTO product_import_items (batch_id, barcode, product_id, raw_data, item_status)
    VALUES (?, ?, ?, ?, ?)
  `);

  for (const r of rows) {
    const bc = String(r.barcode || '').trim();
    if (!bc) continue;
    const existing = db.prepare('SELECT product_id FROM product_barcodes WHERE barcode = ?').get(bc);
    const status = existing ? 'duplicate' : (r.name ? 'pending' : 'unrecognised');
    insertItem.run(batchId, bc, existing ? existing.product_id : null, JSON.stringify(r), status);
  }

  const items = db.prepare('SELECT * FROM product_import_items WHERE batch_id = ? ORDER BY id DESC').all(batchId);
  res.json({ batch_id: batchId, items });
});

// Update or remove a bulk item
router.patch('/bulk/items/:id', requirePermission('scanner:use'), (req, res) => {
  const item = db.prepare('SELECT * FROM product_import_items WHERE id = ?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Bulk item not found.' });

  if (req.body.remove) {
    db.prepare(`UPDATE product_import_items SET item_status = 'removed', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(item.id);
    return res.json({ ok: true });
  }

  const existingData = JSON.parse(item.raw_data || '{}');
  const merged = { ...existingData, ...(req.body.raw_data || {}) };
  const newStatus = item.item_status === 'unrecognised' && merged.name ? 'pending' : item.item_status;

  db.prepare(`
    UPDATE product_import_items SET raw_data = ?, item_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
  `).run(JSON.stringify(merged), newStatus, item.id);

  res.json({ ok: true, item: db.prepare('SELECT * FROM product_import_items WHERE id = ?').get(item.id) });
});

// Save or Publish selected bulk items
router.post('/bulk/save', requirePermission('products:create'), (req, res) => {
  const { item_ids, publish = false } = req.body || {};
  if (!Array.isArray(item_ids) || item_ids.length === 0) {
    return res.status(400).json({ error: 'Select at least one item to save.' });
  }
  if (publish && !hasPermission(req.admin, 'products:publish')) {
    return res.status(403).json({ error: 'Your role cannot publish products directly. Save as Draft instead.' });
  }

  const targetStatus = publish ? 'active' : 'draft';
  const results = { saved: [], errors: [] };

  const saveTx = db.transaction(() => {
    for (const id of item_ids) {
      const item = db.prepare('SELECT * FROM product_import_items WHERE id = ?').get(id);
      if (!item || item.item_status === 'removed') continue;
      const data = JSON.parse(item.raw_data || '{}');

      if (!data.name || !String(data.name).trim()) {
        results.errors.push({ id, barcode: item.barcode, error: 'Product name is required before saving.' });
        continue;
      }
      const sellPrice = parseFloat(data.selling_price);
      const purchPrice = parseFloat(data.purchase_price || 0);
      const stockQty = parseInt(data.stock || 0, 10);

      if (publish && (!Number.isFinite(sellPrice) || sellPrice <= 0)) {
        results.errors.push({ id, barcode: item.barcode, error: 'Valid selling price (> ₹0) is required to publish.' });
        continue;
      }

      // Prevent duplicate barcode creation
      const dup = db.prepare('SELECT product_id FROM product_barcodes WHERE barcode = ?').get(item.barcode);
      if (dup) {
        results.errors.push({ id, barcode: item.barcode, error: 'Duplicate barcode already exists in catalog.' });
        continue;
      }

      const cat = db.prepare('SELECT id FROM categories WHERE name = ?').get(data.category_name || 'Mini Mart')
        || db.prepare('SELECT id FROM categories LIMIT 1').get();

      const slug = `${String(data.name).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${item.barcode.slice(-5)}-${Date.now().toString().slice(-4)}`;
      const pRes = db.prepare(`
        INSERT INTO products (
          name, slug, brand, primary_barcode, description, category_id,
          weight, weight_unit, packaging_type, manufacturer, ingredients,
          purchase_price, selling_price, mrp, status, data_source, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'bulk_scan', ?)
      `).run(
        String(data.name).trim(),
        slug,
        data.brand || null,
        item.barcode,
        data.description || null,
        cat ? cat.id : null,
        data.weight ? parseFloat(data.weight) : null,
        data.weight_unit || 'g',
        data.packaging_type || null,
        data.manufacturer || null,
        data.ingredients || null,
        Number.isFinite(purchPrice) ? purchPrice : 0,
        Number.isFinite(sellPrice) ? sellPrice : 0,
        data.mrp ? parseFloat(data.mrp) : (Number.isFinite(sellPrice) ? sellPrice : 0),
        targetStatus,
        req.admin.id
      );

      const productId = pRes.lastInsertRowid;
      db.prepare('INSERT INTO product_barcodes (product_id, barcode, barcode_format, is_primary) VALUES (?, ?, ?, 1)')
        .run(productId, item.barcode, 'EAN_13');

      if (data.image_url) {
        db.prepare('INSERT INTO product_images (product_id, image_url, source, is_primary) VALUES (?, ?, ?, 1)')
          .run(productId, data.image_url, data.image_url.startsWith('/uploads/') ? 'upload' : 'external_url');
      }

      const validStock = Number.isInteger(stockQty) && stockQty >= 0 ? stockQty : 0;
      db.prepare(`
        INSERT INTO inventory (product_id, total_stock, available_stock, stock_unit)
        VALUES (?, ?, ?, ?)
      `).run(productId, validStock, validStock, data.stock_unit || 'Packet');

      db.prepare(`
        INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, unit_cost, reference_type, notes, performed_by)
        VALUES (?, 'initial', ?, 0, ?, ?, 'bulk_import', 'Bulk barcode import', ?)
      `).run(productId, validStock, validStock, Number.isFinite(purchPrice) ? purchPrice : 0, req.admin.id);

      db.prepare(`
        UPDATE product_import_items
        SET product_id = ?, item_status = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(productId, publish ? 'published' : 'saved_draft', id);

      results.saved.push({ id, product_id: productId, barcode: item.barcode, status: targetStatus });
    }
  });

  saveTx();

  if (results.saved.length > 0) {
    logAudit(req.admin, publish ? 'bulk_publish_products' : 'bulk_save_drafts', 'product_import', null, null, results.saved, req);
    if (publish) {
      broadcastEvent('catalog_refresh', { count: results.saved.length });
    }
  }

  res.json(results);
});

module.exports = router;
