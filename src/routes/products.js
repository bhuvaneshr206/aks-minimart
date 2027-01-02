const express = require('express');
const multer = require('multer');
let sharp = null;
try {
  sharp = require('sharp');
} catch (_) {
  sharp = null;
}
const path = require('path');
const fs = require('fs');
const { db } = require('../db/schema');
const { authenticateAdmin, requirePermission, hasPermission, logAudit } = require('../middleware/auth');
const { validateAndNormalizeBarcode } = require('../utils/barcode');
const { broadcastEvent } = require('../services/events');

const router = express.Router();
router.use(authenticateAdmin);

const uploadDir = process.env.VERCEL
  ? '/tmp/aks-minimart-uploads'
  : path.join(__dirname, '../../public/uploads/products');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error('Invalid image format. Allowed: JPEG, PNG, WebP, GIF.'));
    }
    cb(null, true);
  },
});

// Upload & optimize product image
router.post('/upload-image', requirePermission('products:create'), upload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No image file uploaded.' });
    }
    if (sharp) {
      const buf = await sharp(req.file.buffer)
        .resize(600, 600, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 75, effort: 2 })
        .toBuffer();

      if (process.env.VERCEL) {
        return res.json({
          image_url: `data:image/webp;base64,${buf.toString('base64')}`,
          file_size_bytes: buf.length,
          mime_type: 'image/webp',
        });
      }

      const filename = `prod-${Date.now()}-${Math.round(Math.random() * 1e6)}.webp`;
      fs.writeFileSync(path.join(uploadDir, filename), buf);
      return res.json({
        image_url: `/uploads/products/${filename}`,
        file_size_bytes: buf.length,
        mime_type: 'image/webp',
      });
    }

    if (process.env.VERCEL) {
      const mime = req.file.mimetype || 'image/png';
      return res.json({
        image_url: `data:${mime};base64,${req.file.buffer.toString('base64')}`,
        file_size_bytes: req.file.size,
        mime_type: mime,
      });
    }

    const ext = req.file.mimetype.split('/')[1] || 'png';
    const filename = `prod-${Date.now()}-${Math.round(Math.random() * 1e6)}.${ext}`;
    fs.writeFileSync(path.join(uploadDir, filename), req.file.buffer);
    res.json({
      image_url: `/uploads/products/${filename}`,
      file_size_bytes: req.file.size,
      mime_type: req.file.mimetype,
    });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Image processing failed.' });
  }
});

// List all products for admin
router.get('/', requirePermission('products:view'), (req, res) => {
  const { status, search, category_id } = req.query;
  const where = ['1=1'];
  const params = [];

  if (status && status !== 'all') {
    where.push('p.status = ?');
    params.push(status);
  }
  if (category_id) {
    where.push('p.category_id = ?');
    params.push(category_id);
  }
  if (search && String(search).trim()) {
    const q = `%${String(search).trim()}%`;
    where.push('(p.name LIKE ? OR p.brand LIKE ? OR p.primary_barcode LIKE ?)');
    params.push(q, q, q);
  }

  const rows = db.prepare(`
    SELECT p.*, c.name as category_name, sc.name as subcategory_name,
           COALESCE(i.total_stock, 0) as total_stock,
           COALESCE(i.available_stock, 0) as available_stock,
           COALESCE(i.reserved_stock, 0) as reserved_stock,
           COALESCE(i.sold_quantity, 0) as sold_quantity,
           COALESCE(i.min_stock_level, 10) as min_stock_level,
           COALESCE(i.stock_unit, 'Piece') as stock_unit,
           i.storage_location, i.supplier_id,
           (SELECT image_url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC, sort_order ASC LIMIT 1) as primary_image
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN subcategories sc ON sc.id = p.subcategory_id
    LEFT JOIN inventory i ON i.product_id = p.id
    WHERE ${where.join(' AND ')}
    ORDER BY p.updated_at DESC
  `).all(...params);

  const canViewCost = hasPermission(req.admin, 'products:view_cost');
  const products = rows.map((r) => {
    if (!canViewCost) delete r.purchase_price;
    return r;
  });

  res.json({ products });
});

// Get single product details for admin
router.get('/:id', requirePermission('products:view'), (req, res) => {
  const product = db.prepare(`
    SELECT p.*, c.name as category_name, sc.name as subcategory_name,
           i.total_stock, i.available_stock, i.reserved_stock, i.sold_quantity,
           i.min_stock_level, i.stock_unit, i.storage_location, i.supplier_id
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN subcategories sc ON sc.id = p.subcategory_id
    LEFT JOIN inventory i ON i.product_id = p.id
    WHERE p.id = ?
  `).get(req.params.id);

  if (!product) return res.status(404).json({ error: 'Product not found.' });
  if (!hasPermission(req.admin, 'products:view_cost')) delete product.purchase_price;

  const images = db.prepare('SELECT * FROM product_images WHERE product_id = ? ORDER BY is_primary DESC, sort_order ASC').all(product.id);
  const barcodes = db.prepare('SELECT * FROM product_barcodes WHERE product_id = ?').all(product.id);
  const variants = db.prepare('SELECT * FROM product_variants WHERE product_id = ?').all(product.id);

  res.json({ product: { ...product, images, barcodes, variants } });
});

// Create & optionally publish product from barcode scanner or form
router.post('/', requirePermission('products:create'), async (req, res) => {
  const body = req.body || {};
  const targetStatus = body.status || 'draft';

  if (targetStatus === 'active' && !hasPermission(req.admin, 'products:publish')) {
    return res.status(403).json({ error: 'Your role cannot publish products directly. Please save as Draft for Store Manager approval.' });
  }

  if (!body.name || !String(body.name).trim()) {
    return res.status(400).json({ error: 'Product name is required.' });
  }

  const purchasePrice = parseFloat(body.purchase_price ?? 0);
  const sellingPrice = parseFloat(body.selling_price ?? 0);
  const mrp = body.mrp !== undefined && body.mrp !== '' && body.mrp !== null ? parseFloat(body.mrp) : null;
  const stockQty = parseInt(body.initial_stock ?? body.available_stock ?? 0, 10);
  const minStock = parseInt(body.min_stock_level ?? 10, 10);

  if (!Number.isFinite(purchasePrice) || purchasePrice < 0) {
    return res.status(400).json({ error: 'Invalid purchase price.' });
  }
  if (!Number.isFinite(sellingPrice) || sellingPrice < 0 || (targetStatus === 'active' && sellingPrice <= 0)) {
    return res.status(400).json({ error: 'Valid selling price (> ₹0) is required to publish.' });
  }
  if (!Number.isInteger(stockQty) || stockQty < 0) {
    return res.status(400).json({ error: 'Invalid stock quantity (must be 0 or greater).' });
  }

  let normalizedBarcode = null;
  let barcodeFormat = 'EAN_13';
  if (body.barcode && String(body.barcode).trim()) {
    const v = validateAndNormalizeBarcode(body.barcode);
    if (!v.valid) {
      return res.status(400).json({ error: v.error });
    }
    normalizedBarcode = v.barcode;
    barcodeFormat = v.format;

    const dup = db.prepare('SELECT product_id FROM product_barcodes WHERE barcode = ?').get(normalizedBarcode);
    if (dup) {
      return res.status(409).json({
        error: `Duplicate barcode ${normalizedBarcode} already exists on product ID ${dup.product_id}.`,
        existing_product_id: dup.product_id,
      });
    }
  }

  const createTx = db.transaction(() => {
    const slug = `${String(body.name).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString().slice(-6)}`;
    const resProd = db.prepare(`
      INSERT INTO products (
        name, slug, brand, primary_barcode, description, category_id, subcategory_id,
        weight, weight_unit, packaging_type, manufacturer, ingredients,
        purchase_price, selling_price, mrp, discount_type, discount_value, offer_price, tax_rate,
        status, data_source, field_sources, allow_kg_selection, created_by, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(body.name).trim(),
      slug,
      body.brand || null,
      normalizedBarcode,
      body.description || null,
      body.category_id || null,
      body.subcategory_id || null,
      body.weight ? parseFloat(body.weight) : null,
      body.weight_unit || 'g',
      body.packaging_type || null,
      body.manufacturer || null,
      body.ingredients || null,
      purchasePrice,
      sellingPrice,
      mrp,
      body.discount_type || 'none',
      parseFloat(body.discount_value || 0),
      body.offer_price ? parseFloat(body.offer_price) : sellingPrice,
      parseFloat(body.tax_rate || 0),
      targetStatus,
      body.data_source || 'manual',
      JSON.stringify(body.field_sources || {}),
      body.allow_kg_selection ? 1 : 0,
      req.admin.id,
      req.admin.id
    );

    const productId = resProd.lastInsertRowid;

    if (normalizedBarcode) {
      db.prepare('INSERT INTO product_barcodes (product_id, barcode, barcode_format, is_primary) VALUES (?, ?, ?, 1)')
        .run(productId, normalizedBarcode, barcodeFormat);
    }

    const images = Array.isArray(body.images) ? body.images : (body.image_url ? [{ image_url: body.image_url, is_primary: 1 }] : []);
    images.forEach((img, idx) => {
      if (img && img.image_url) {
        db.prepare('INSERT INTO product_images (product_id, image_url, source, is_primary, sort_order) VALUES (?, ?, ?, ?, ?)')
          .run(productId, img.image_url, img.image_url.startsWith('/uploads/') ? 'upload' : 'external_url', idx === 0 ? 1 : 0, idx);
      }
    });

    db.prepare(`
      INSERT INTO inventory (product_id, total_stock, available_stock, min_stock_level, stock_unit, storage_location, supplier_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      productId,
      stockQty,
      stockQty,
      Number.isInteger(minStock) && minStock >= 0 ? minStock : 10,
      body.stock_unit || 'Piece',
      body.storage_location || null,
      body.supplier_id || null
    );

    db.prepare(`
      INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, unit_cost, reference_type, notes, performed_by)
      VALUES (?, 'initial', ?, 0, ?, ?, 'product_create', 'Initial stock on product registration', ?)
    `).run(productId, stockQty, stockQty, purchasePrice, req.admin.id);

    return productId;
  });

  try {
    const productId = createTx();
    logAudit(req.admin, 'create_product', 'product', productId, null, { name: body.name, barcode: normalizedBarcode, status: targetStatus, selling_price: sellingPrice, stock: stockQty }, req);
    if (targetStatus === 'active') {
      broadcastEvent('product_updated', { product_id: productId, action: 'published' });
    }
    const { flushCloudBackup } = require('../db/schema');
    await flushCloudBackup().catch(() => {});
    res.status(201).json({ id: productId, status: targetStatus });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Update existing product
router.put('/:id', requirePermission('products:create'), (req, res) => {
  const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Product not found.' });

  const body = req.body || {};
  const nextStatus = body.status || existing.status;

  if (nextStatus === 'active' && existing.status !== 'active' && !hasPermission(req.admin, 'products:publish')) {
    return res.status(403).json({ error: 'Your role cannot publish products.' });
  }

  const nextSellingPrice = body.selling_price !== undefined ? parseFloat(body.selling_price) : existing.selling_price;
  if (nextSellingPrice !== existing.selling_price && !hasPermission(req.admin, 'products:edit_price') && !hasPermission(req.admin, 'products:publish')) {
    return res.status(403).json({ error: 'Your role cannot modify selling prices.' });
  }

  const nextPurchasePrice = body.purchase_price !== undefined ? parseFloat(body.purchase_price) : existing.purchase_price;
  if (!Number.isFinite(nextSellingPrice) || nextSellingPrice < 0 || !Number.isFinite(nextPurchasePrice) || nextPurchasePrice < 0) {
    return res.status(400).json({ error: 'Prices must be valid non-negative numbers.' });
  }

  const updateTx = db.transaction(() => {
    db.prepare(`
      UPDATE products SET
        name = ?, brand = ?, description = ?, category_id = ?, subcategory_id = ?,
        weight = ?, weight_unit = ?, packaging_type = ?, manufacturer = ?, ingredients = ?,
        purchase_price = ?, selling_price = ?, mrp = ?, discount_type = ?, discount_value = ?,
        offer_price = ?, tax_rate = ?, status = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      body.name ?? existing.name,
      body.brand !== undefined ? body.brand : existing.brand,
      body.description !== undefined ? body.description : existing.description,
      body.category_id !== undefined ? body.category_id : existing.category_id,
      body.subcategory_id !== undefined ? body.subcategory_id : existing.subcategory_id,
      body.weight !== undefined ? (body.weight ? parseFloat(body.weight) : null) : existing.weight,
      body.weight_unit ?? existing.weight_unit,
      body.packaging_type !== undefined ? body.packaging_type : existing.packaging_type,
      body.manufacturer !== undefined ? body.manufacturer : existing.manufacturer,
      body.ingredients !== undefined ? body.ingredients : existing.ingredients,
      nextPurchasePrice,
      nextSellingPrice,
      body.mrp !== undefined ? (body.mrp ? parseFloat(body.mrp) : null) : existing.mrp,
      body.discount_type ?? existing.discount_type,
      body.discount_value !== undefined ? parseFloat(body.discount_value || 0) : existing.discount_value,
      body.offer_price !== undefined ? parseFloat(body.offer_price || nextSellingPrice) : nextSellingPrice,
      body.tax_rate !== undefined ? parseFloat(body.tax_rate || 0) : existing.tax_rate,
      nextStatus,
      req.admin.id,
      existing.id
    );

    if (Array.isArray(body.images)) {
      db.prepare('DELETE FROM product_images WHERE product_id = ?').run(existing.id);
      body.images.forEach((img, idx) => {
        if (img && img.image_url) {
          db.prepare('INSERT INTO product_images (product_id, image_url, source, is_primary, sort_order) VALUES (?, ?, ?, ?, ?)')
            .run(existing.id, img.image_url, img.image_url.startsWith('/uploads/') ? 'upload' : 'external_url', idx === 0 ? 1 : 0, idx);
        }
      });
    }

    if (body.available_stock !== undefined) {
      const inv = db.prepare('SELECT * FROM inventory WHERE product_id = ?').get(existing.id);
      const newAvail = parseInt(body.available_stock, 10);
      if (!Number.isInteger(newAvail) || newAvail < 0) {
        throw new Error('Invalid stock quantity.');
      }
      if (inv && newAvail !== inv.available_stock) {
        const diff = newAvail - inv.available_stock;
        db.prepare(`
          UPDATE inventory
          SET available_stock = ?, total_stock = MAX(0, total_stock + ?),
              min_stock_level = COALESCE(?, min_stock_level),
              stock_unit = COALESCE(?, stock_unit),
              storage_location = COALESCE(?, storage_location),
              updated_at = CURRENT_TIMESTAMP
          WHERE product_id = ?
        `).run(newAvail, diff, body.min_stock_level, body.stock_unit, body.storage_location, existing.id);

        db.prepare(`
          INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, reference_type, notes, performed_by)
          VALUES (?, 'adjustment', ?, ?, ?, 'product_update', 'Stock updated via product editor', ?)
        `).run(existing.id, diff, inv.available_stock, newAvail, req.admin.id);
      }
    }
  });

  try {
    updateTx();
    logAudit(req.admin, 'update_product', 'product', existing.id, { selling_price: existing.selling_price, status: existing.status }, { selling_price: nextSellingPrice, status: nextStatus }, req);
    broadcastEvent('product_updated', { product_id: existing.id, status: nextStatus });
    res.json({ ok: true, id: existing.id, status: nextStatus });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Change product status (Draft, Active, Disabled, Archived)
router.patch('/:id/status', requirePermission('products:publish'), (req, res) => {
  const { status } = req.body || {};
  if (!['draft', 'active', 'disabled', 'archived'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status.' });
  }
  const existing = db.prepare('SELECT id, status FROM products WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Product not found.' });

  db.prepare('UPDATE products SET status = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(status, req.admin.id, existing.id);

  logAudit(req.admin, 'change_product_status', 'product', existing.id, { status: existing.status }, { status }, req);
  broadcastEvent('product_updated', { product_id: existing.id, status });
  res.json({ ok: true, id: existing.id, status });
});

// Link an additional barcode to an existing product (legitimate packaging/supplier variations)
router.post('/:id/barcodes', requirePermission('scanner:use'), (req, res) => {
  const { barcode, notes } = req.body || {};
  const v = validateAndNormalizeBarcode(barcode);
  if (!v.valid) return res.status(400).json({ error: v.error });

  const dup = db.prepare('SELECT product_id FROM product_barcodes WHERE barcode = ?').get(v.barcode);
  if (dup) {
    return res.status(409).json({ error: `Barcode ${v.barcode} is already assigned to product ID ${dup.product_id}.` });
  }

  db.prepare('INSERT INTO product_barcodes (product_id, barcode, barcode_format, is_primary, notes) VALUES (?, ?, ?, 0, ?)')
    .run(req.params.id, v.barcode, v.format, notes || null);

  logAudit(req.admin, 'add_alternate_barcode', 'product', req.params.id, null, { barcode: v.barcode }, req);
  res.status(201).json({ ok: true, barcode: v.barcode, format: v.format });
});

router.patch('/:id/toggle-kg', requirePermission('products:publish'), (req, res) => {
  const existing = db.prepare('SELECT id, allow_kg_selection FROM products WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Product not found.' });
  const next = existing.allow_kg_selection ? 0 : 1;
  db.prepare('UPDATE products SET allow_kg_selection = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(next, existing.id);
  logAudit(req.admin, 'toggle_product_kg', 'product', existing.id, { allow_kg_selection: existing.allow_kg_selection }, { allow_kg_selection: next }, req);
  broadcastEvent('product_updated', { product_id: existing.id, allow_kg_selection: Boolean(next) });
  res.json({ ok: true, allow_kg_selection: Boolean(next) });
});

router.delete('/:id', requirePermission('products:publish'), async (req, res) => {
  const existing = db.prepare('SELECT id, name FROM products WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Product not found.' });

  const tx = db.transaction(() => {
    try { db.prepare('DELETE FROM product_images WHERE product_id = ?').run(existing.id); } catch (_) {}
    try { db.prepare('DELETE FROM product_barcodes WHERE product_id = ?').run(existing.id); } catch (_) {}
    try { db.prepare('DELETE FROM product_variants WHERE product_id = ?').run(existing.id); } catch (_) {}
    try { db.prepare('DELETE FROM inventory_transactions WHERE product_id = ?').run(existing.id); } catch (_) {}
    try { db.prepare('DELETE FROM inventory WHERE product_id = ?').run(existing.id); } catch (_) {}
    try { db.prepare('UPDATE order_items SET product_id = NULL WHERE product_id = ?').run(existing.id); } catch (_) {}
    db.prepare('DELETE FROM products WHERE id = ?').run(existing.id);
  });
  tx();

  const { flushCloudBackup } = require('../db/schema');
  await flushCloudBackup().catch(() => {});
  logAudit(req.admin, 'delete_product', 'product', existing.id, { name: existing.name }, null, req);
  broadcastEvent('product_updated', { product_id: existing.id, deleted: true });
  res.json({ ok: true });
});

module.exports = router;
