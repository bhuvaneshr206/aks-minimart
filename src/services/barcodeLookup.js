const { db } = require('../db/schema');
const { validateAndNormalizeBarcode } = require('../utils/barcode');

function parseWeightAndUnit(quantityStr) {
  if (!quantityStr || typeof quantityStr !== 'string') return { weight: null, weight_unit: null };
  const match = quantityStr.trim().match(/^(\d+(?:\.\d+)?)\s*(kg|g|gm|gms|l|litre|litres|ml|pcs|pc|pack|packet)?/i);
  if (!match) return { weight: null, weight_unit: null };
  const weight = parseFloat(match[1]);
  let unit = (match[2] || '').toLowerCase();
  if (unit === 'gm' || unit === 'gms') unit = 'g';
  if (unit === 'litre' || unit === 'litres') unit = 'L';
  if (unit === 'l') unit = 'L';
  if (unit === 'pcs' || unit === 'pc') unit = 'Piece';
  return { weight: Number.isFinite(weight) ? weight : null, weight_unit: unit || null };
}

function mapCategorySuggestion(offCategories = []) {
  const joined = (Array.isArray(offCategories) ? offCategories.join(' ') : String(offCategories || '')).toLowerCase();
  if (!joined) return null;
  if (/milk|dairy|yogurt|curd|cheese|butter|ghee/.test(joined)) return 'Dairy Products';
  if (/juice|smoothie|nectar/.test(joined)) return 'Fresh Juice';
  if (/chicken|poultry|meat/.test(joined)) return 'Chicken Centre';
  if (/fruit|vegetable|produce|banana|apple|tomato/.test(joined)) return 'Fruits & Vegetables';
  if (/biscuit|cookie|snack|chip|beverage|soda|drink|tea|coffee|chocolate/.test(joined)) return 'Snacks & Drinks';
  return 'Mini Mart';
}

function findInternalProductByBarcode(barcode) {
  const row = db.prepare(`
    SELECT p.*, c.name as category_name, sc.name as subcategory_name,
           i.total_stock, i.available_stock, i.reserved_stock, i.sold_quantity,
           i.min_stock_level, i.stock_unit, i.storage_location, i.supplier_id,
           (SELECT image_url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC, sort_order ASC LIMIT 1) as primary_image
    FROM product_barcodes pb
    JOIN products p ON p.id = pb.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN subcategories sc ON sc.id = p.subcategory_id
    LEFT JOIN inventory i ON i.product_id = p.id
    WHERE pb.barcode = ?
    LIMIT 1
  `).get(barcode);

  if (!row) return null;

  const images = db.prepare('SELECT id, image_url, source, is_primary FROM product_images WHERE product_id = ? ORDER BY is_primary DESC, sort_order ASC').all(row.id);
  const barcodes = db.prepare('SELECT id, barcode, barcode_format, is_primary FROM product_barcodes WHERE product_id = ?').all(row.id);
  return { ...row, images, barcodes };
}

async function queryOpenFactsEndpoint(barcode, baseUrl, sourceName) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const url = `${baseUrl}/api/v2/product/${encodeURIComponent(barcode)}.json`;
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'AKSMiniMart/1.0 (admin@aksminimart.local)',
        Accept: 'application/json',
      },
    });
    if (resp.status === 404) {
      return { ok: true, found: false };
    }
    if (!resp.ok) {
      return { ok: false, error: `${sourceName} returned HTTP ${resp.status}` };
    }
    const data = await resp.json();
    if (data.status !== 1 || !data.product) {
      return { ok: true, found: false };
    }
    const p = data.product;
    const { weight, weight_unit } = parseWeightAndUnit(p.quantity);
    const categorySuggestion = mapCategorySuggestion(p.categories_tags || p.categories);

    const retrieved = {
      name: p.product_name || p.product_name_en || null,
      brand: p.brands ? p.brands.split(',')[0].trim() : null,
      barcode,
      description: p.generic_name || p.generic_name_en || null,
      image_url: p.image_front_url || p.image_url || null,
      weight,
      weight_unit,
      raw_quantity: p.quantity || null,
      packaging_type: p.packaging || null,
      ingredients: p.ingredients_text || p.ingredients_text_en || null,
      category_suggestion: categorySuggestion,
      manufacturer: p.manufacturing_places || p.brands_tags?.[0] || null,
    };

    const fieldSources = {};
    for (const [key, val] of Object.entries(retrieved)) {
      fieldSources[key] = val !== null && val !== '' ? sourceName : 'manual_required';
    }

    return {
      ok: true,
      found: true,
      source: sourceName,
      retrieved,
      field_sources: fieldSources,
      raw_payload: {
        code: data.code,
        product_name: p.product_name,
        brands: p.brands,
        quantity: p.quantity,
        categories: p.categories,
      },
    };
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    return {
      ok: false,
      error: isAbort ? 'External lookup timed out. You can enter product details manually.' : 'External lookup unavailable (network/API error). You can enter product details manually.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function lookupBarcode({ rawBarcode, hintedFormat, scanMode = 'manual', adminId = null, deviceInfo = null }) {
  const validation = validateAndNormalizeBarcode(rawBarcode, hintedFormat);
  if (!validation.valid) {
    db.prepare(`
      INSERT INTO barcode_scan_history (barcode, barcode_format, scan_mode, scan_result, scanned_by, device_info)
      VALUES (?, ?, ?, 'invalid', ?, ?)
    `).run(String(rawBarcode || '').slice(0, 64), validation.format || null, scanMode, adminId, deviceInfo);

    return {
      valid: false,
      error: validation.error,
      format: validation.format || null,
    };
  }

  const { barcode, format } = validation;

  // 1. Always search internal AKS MiniMart database first
  const existing = findInternalProductByBarcode(barcode);
  if (existing) {
    db.prepare(`
      INSERT INTO product_lookup_history (barcode, source, found, looked_up_by)
      VALUES (?, 'internal', 1, ?)
    `).run(barcode, adminId);

    db.prepare(`
      INSERT INTO barcode_scan_history (barcode, barcode_format, scan_mode, scan_result, product_id, scanned_by, device_info)
      VALUES (?, ?, ?, 'found_internal', ?, ?, ?)
    `).run(barcode, format, scanMode, existing.id, adminId, deviceInfo);

    return {
      valid: true,
      barcode,
      format,
      duplicate: true,
      source: 'internal',
      existing_product: existing,
    };
  }

  // 2. Query external product databases in order: Open Food Facts -> Open Products Facts
  let ext = await queryOpenFactsEndpoint(barcode, 'https://world.openfoodfacts.org', 'open_food_facts');
  if (!ext.ok || !ext.found) {
    const opf = await queryOpenFactsEndpoint(barcode, 'https://world.openproductsfacts.org', 'open_products_facts');
    if (opf.ok && opf.found) {
      ext = opf;
    } else if (!ext.ok && !opf.ok) {
      ext = { ok: false, error: `${ext.error}; ${opf.error}` };
    } else if (ext.ok && !opf.ok) {
      ext = { ok: true, found: false };
    }
  }

  if (!ext.ok) {
    db.prepare(`
      INSERT INTO product_lookup_history (barcode, source, found, error_message, looked_up_by)
      VALUES (?, 'open_food_facts', 0, ?, ?)
    `).run(barcode, ext.error, adminId);

    db.prepare(`
      INSERT INTO barcode_scan_history (barcode, barcode_format, scan_mode, scan_result, scanned_by, device_info)
      VALUES (?, ?, ?, 'error', ?, ?)
    `).run(barcode, format, scanMode, adminId, deviceInfo);

    return {
      valid: true,
      barcode,
      format,
      duplicate: false,
      found: false,
      api_error: true,
      warning: ext.error,
      source: 'manual',
      retrieved: { barcode },
      field_sources: { barcode: 'scanner', name: 'manual_required', selling_price: 'manual_required', purchase_price: 'manual_required' },
    };
  }

  if (ext.found) {
    db.prepare(`
      INSERT INTO product_lookup_history (barcode, source, found, raw_payload, looked_up_by)
      VALUES (?, ?, 1, ?, ?)
    `).run(barcode, ext.source, JSON.stringify(ext.raw_payload), adminId);

    db.prepare(`
      INSERT INTO barcode_scan_history (barcode, barcode_format, scan_mode, scan_result, scanned_by, device_info)
      VALUES (?, ?, ?, 'found_external', ?, ?)
    `).run(barcode, format, scanMode, adminId, deviceInfo);

    return {
      valid: true,
      barcode,
      format,
      duplicate: false,
      found: true,
      source: ext.source,
      retrieved: ext.retrieved,
      field_sources: ext.field_sources,
    };
  }

  // 3. Not found in internal or external databases
  db.prepare(`
    INSERT INTO product_lookup_history (barcode, source, found, looked_up_by)
    VALUES (?, 'none', 0, ?)
  `).run(barcode, adminId);

  db.prepare(`
    INSERT INTO barcode_scan_history (barcode, barcode_format, scan_mode, scan_result, scanned_by, device_info)
    VALUES (?, ?, ?, 'not_found', ?, ?)
  `).run(barcode, format, scanMode, adminId, deviceInfo);

  return {
    valid: true,
    barcode,
    format,
    duplicate: false,
    found: false,
    source: 'manual',
    retrieved: { barcode },
    field_sources: { barcode: 'scanner', name: 'manual_required', selling_price: 'manual_required', purchase_price: 'manual_required' },
  };
}

module.exports = { lookupBarcode, findInternalProductByBarcode };
