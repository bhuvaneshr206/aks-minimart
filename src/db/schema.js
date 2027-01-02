const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const { restoreDbFromCloud, scheduleCloudBackup, isCloudSyncEnabled } = require('../services/cloudSync');

const dataDir = process.env.VERCEL
  ? '/tmp/aks-minimart-data'
  : path.join(__dirname, '../../data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'aks_minimart.db');
let rawDb = new DatabaseSync(dbPath);
let dbDirty = false;
let cloudBackupPaused = false;
let dbDirtyVersion = 0;
let cloudRestored = false;
let cloudRestorePromise = null;

function applyPragmas(conn) {
  conn.exec('PRAGMA foreign_keys = ON;');
  try {
    conn.exec(process.env.VERCEL ? 'PRAGMA journal_mode = DELETE;' : 'PRAGMA journal_mode = WAL;');
  } catch (_) {}
}
applyPragmas(rawDb);

async function ensureCloudRestored() {
  if (cloudRestored || !isCloudSyncEnabled()) return;
  if (!cloudRestorePromise) {
    cloudRestorePromise = (async () => {
      try {
        const tmpPath = `${dbPath}.cloudtmp`;
        const ok = await restoreDbFromCloud(tmpPath);
        if (ok && fs.existsSync(tmpPath)) {
          try { rawDb.close(); } catch (_) {}
          fs.renameSync(tmpPath, dbPath);
          rawDb = new DatabaseSync(dbPath);
          applyPragmas(rawDb);
        }
      } catch (_) {}
      cloudRestored = true;
    })();
  }
  await cloudRestorePromise;
}

function normalizeParams(args) {
  return args.map((v) => (v === undefined ? null : v));
}

const db = {
  exec(sql) {
    return rawDb.exec(sql);
  },
  pragma(pragmaStr) {
    return rawDb.exec(`PRAGMA ${pragmaStr};`);
  },
  prepare(sql) {
    const stmt = rawDb.prepare(sql);
    const isWrite = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
    return {
      get(...args) {
        return stmt.get(...normalizeParams(args));
      },
      all(...args) {
        return stmt.all(...normalizeParams(args));
      },
      run(...args) {
        const res = stmt.run(...normalizeParams(args));
        if (isWrite && res.changes > 0) {
          dbDirty = true;
          dbDirtyVersion += 1;
          if (!cloudBackupPaused) scheduleCloudBackup(dbPath);
        }
        return {
          lastInsertRowid: Number(res.lastInsertRowid),
          changes: Number(res.changes),
        };
      },
    };
  },
  transaction(fn) {
    return (...args) => {
      rawDb.exec('BEGIN');
      try {
        const result = fn(...args);
        rawDb.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          rawDb.exec('ROLLBACK');
        } catch (_) {}
        throw err;
      }
    };
  },
};

function safeAddColumn(table, columnDef) {
  const colName = columnDef.trim().split(/\s+/)[0];
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === colName)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
  }
}

function initSchema() {
  db.exec(`
    -- Admin Users & Roles (completely separate from customers)
    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      email TEXT UNIQUE,
      email_verified INTEGER NOT NULL DEFAULT 0,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('super_admin', 'inventory_manager', 'store_manager', 'delivery_staff', 'staff')),
      permissions TEXT NOT NULL DEFAULT '[]',
      two_factor_enabled INTEGER NOT NULL DEFAULT 0,
      two_factor_method TEXT DEFAULT 'email_otp',
      two_factor_secret TEXT,
      token_version INTEGER NOT NULL DEFAULT 1,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Email OTP & Verification Challenges
    CREATE TABLE IF NOT EXISTS email_otps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purpose TEXT NOT NULL CHECK(purpose IN (
        'superadmin_setup',
        'admin_2fa',
        'admin_recovery',
        'customer_register',
        'customer_link_google',
        'customer_reset_password'
      )),
      email TEXT NOT NULL,
      normalized_email TEXT NOT NULL,
      otp_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      resend_count INTEGER NOT NULL DEFAULT 1,
      payload TEXT DEFAULT '{}',
      expires_at DATETIME NOT NULL,
      used_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Customers (completely separate from admin_users)
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL,
      normalized_email TEXT NOT NULL UNIQUE,
      mobile TEXT,
      password_hash TEXT,
      google_sub TEXT UNIQUE,
      auth_providers TEXT NOT NULL DEFAULT '[]',
      email_verified INTEGER NOT NULL DEFAULT 0,
      accepted_terms_at DATETIME,
      token_version INTEGER NOT NULL DEFAULT 1,
      is_active INTEGER NOT NULL DEFAULT 1,
      deleted_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Customer Saved Addresses
    CREATE TABLE IF NOT EXISTS customer_addresses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      label TEXT NOT NULL DEFAULT 'Home',
      recipient_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      delivery_location TEXT NOT NULL,
      address_line TEXT NOT NULL,
      pincode TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    );

    -- Customer Saved / Wishlist Products
    CREATE TABLE IF NOT EXISTS customer_saved_products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
      UNIQUE(customer_id, product_id)
    );

    -- Customer Notifications
    CREATE TABLE IF NOT EXISTS customer_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      type TEXT DEFAULT 'info',
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    );

    -- Customer Support Tickets
    CREATE TABLE IF NOT EXISTS support_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      subject TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'in_progress', 'resolved')),
      admin_reply TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    );

    -- Coupons & Offers
    CREATE TABLE IF NOT EXISTS coupons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      description TEXT,
      discount_type TEXT NOT NULL CHECK(discount_type IN ('percentage', 'amount')),
      discount_value REAL NOT NULL,
      min_order REAL NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      expires_at DATETIME
    );

    -- Service Areas (Delivery Locations)
    CREATE TABLE IF NOT EXISTS service_areas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      pincode TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'coming_soon', 'unavailable')),
      delivery_radius_km REAL DEFAULT 5.0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Categories
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL UNIQUE,
      description TEXT,
      image_url TEXT,
      sort_order INTEGER DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Subcategories
    CREATE TABLE IF NOT EXISTS subcategories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE,
      UNIQUE(category_id, slug)
    );

    -- Suppliers
    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      contact_person TEXT,
      phone TEXT,
      email TEXT,
      address TEXT,
      gst_number TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Products
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      brand TEXT,
      primary_barcode TEXT UNIQUE,
      description TEXT,
      category_id INTEGER,
      subcategory_id INTEGER,
      weight REAL,
      weight_unit TEXT DEFAULT 'g',
      packaging_type TEXT,
      manufacturer TEXT,
      ingredients TEXT,
      purchase_price REAL NOT NULL DEFAULT 0 CHECK(purchase_price >= 0),
      selling_price REAL NOT NULL DEFAULT 0 CHECK(selling_price >= 0),
      mrp REAL CHECK(mrp IS NULL OR mrp >= 0),
      discount_type TEXT DEFAULT 'none' CHECK(discount_type IN ('none', 'percentage', 'amount')),
      discount_value REAL DEFAULT 0 CHECK(discount_value >= 0),
      offer_price REAL,
      tax_rate REAL DEFAULT 0 CHECK(tax_rate >= 0),
      status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'active', 'disabled', 'archived')),
      data_source TEXT DEFAULT 'manual',
      field_sources TEXT DEFAULT '{}',
      available_locations TEXT DEFAULT '["all"]',
      created_by INTEGER,
      updated_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL,
      FOREIGN KEY (subcategory_id) REFERENCES subcategories(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by) REFERENCES admin_users(id) ON DELETE SET NULL,
      FOREIGN KEY (updated_by) REFERENCES admin_users(id) ON DELETE SET NULL
    );

    -- Product Barcodes (supports multiple barcodes per product)
    CREATE TABLE IF NOT EXISTS product_barcodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      barcode TEXT NOT NULL UNIQUE,
      barcode_format TEXT NOT NULL DEFAULT 'EAN_13',
      is_primary INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    );

    -- Product Images
    CREATE TABLE IF NOT EXISTS product_images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      image_url TEXT NOT NULL,
      source TEXT DEFAULT 'upload' CHECK(source IN ('upload', 'external_url', 'generated')),
      is_primary INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER DEFAULT 0,
      file_size_bytes INTEGER,
      mime_type TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    );

    -- Product Variants
    CREATE TABLE IF NOT EXISTS product_variants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      variant_name TEXT NOT NULL,
      weight REAL,
      unit TEXT,
      sku TEXT,
      barcode TEXT UNIQUE,
      purchase_price REAL DEFAULT 0,
      selling_price REAL NOT NULL DEFAULT 0,
      mrp REAL,
      stock_quantity INTEGER DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    );

    -- Inventory
    CREATE TABLE IF NOT EXISTS inventory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL UNIQUE,
      total_stock INTEGER NOT NULL DEFAULT 0 CHECK(total_stock >= 0),
      available_stock INTEGER NOT NULL DEFAULT 0 CHECK(available_stock >= 0),
      reserved_stock INTEGER NOT NULL DEFAULT 0 CHECK(reserved_stock >= 0),
      sold_quantity INTEGER NOT NULL DEFAULT 0 CHECK(sold_quantity >= 0),
      min_stock_level INTEGER NOT NULL DEFAULT 10 CHECK(min_stock_level >= 0),
      stock_unit TEXT NOT NULL DEFAULT 'Piece' CHECK(stock_unit IN ('Piece', 'Packet', 'Box', 'Bottle', 'Kilogram', 'Gram', 'Litre', 'Millilitre')),
      storage_location TEXT,
      supplier_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL
    );

    -- Stock Movements
    CREATE TABLE IF NOT EXISTS stock_movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      movement_type TEXT NOT NULL CHECK(movement_type IN ('initial', 'purchase', 'sale', 'reserve', 'release', 'adjustment', 'return')),
      quantity INTEGER NOT NULL,
      previous_stock INTEGER NOT NULL,
      new_stock INTEGER NOT NULL,
      unit_cost REAL,
      reference_type TEXT,
      reference_id TEXT,
      notes TEXT,
      performed_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
      FOREIGN KEY (performed_by) REFERENCES admin_users(id) ON DELETE SET NULL
    );

    -- Purchase Records
    CREATE TABLE IF NOT EXISTS purchase_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      invoice_number TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      purchase_price REAL NOT NULL CHECK(purchase_price >= 0),
      total_cost REAL NOT NULL CHECK(total_cost >= 0),
      purchase_date DATE NOT NULL,
      received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      notes TEXT,
      recorded_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
      FOREIGN KEY (recorded_by) REFERENCES admin_users(id) ON DELETE SET NULL
    );

    -- Product Lookup History
    CREATE TABLE IF NOT EXISTS product_lookup_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      barcode TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('internal', 'open_food_facts', 'manual', 'none')),
      found INTEGER NOT NULL DEFAULT 0,
      raw_payload TEXT,
      error_message TEXT,
      looked_up_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (looked_up_by) REFERENCES admin_users(id) ON DELETE SET NULL
    );

    -- Barcode Scan History
    CREATE TABLE IF NOT EXISTS barcode_scan_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      barcode TEXT NOT NULL,
      barcode_format TEXT,
      scan_mode TEXT NOT NULL DEFAULT 'camera' CHECK(scan_mode IN ('camera', 'usb', 'bluetooth', 'manual', 'bulk')),
      scan_result TEXT NOT NULL CHECK(scan_result IN ('found_internal', 'found_external', 'not_found', 'invalid', 'error')),
      product_id INTEGER,
      scanned_by INTEGER,
      device_info TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
      FOREIGN KEY (scanned_by) REFERENCES admin_users(id) ON DELETE SET NULL
    );

    -- Product Import Batches (Bulk Scan / CSV Import)
    CREATE TABLE IF NOT EXISTS product_import_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_name TEXT NOT NULL,
      import_type TEXT NOT NULL DEFAULT 'bulk_scan' CHECK(import_type IN ('bulk_scan', 'csv_import')),
      total_items INTEGER NOT NULL DEFAULT 0,
      saved_items INTEGER NOT NULL DEFAULT 0,
      published_items INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'completed', 'partial')),
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (created_by) REFERENCES admin_users(id) ON DELETE SET NULL
    );

    -- Product Import Items
    CREATE TABLE IF NOT EXISTS product_import_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL,
      barcode TEXT NOT NULL,
      product_id INTEGER,
      raw_data TEXT NOT NULL DEFAULT '{}',
      item_status TEXT NOT NULL DEFAULT 'pending' CHECK(item_status IN ('pending', 'duplicate', 'unrecognised', 'saved_draft', 'published', 'removed', 'error')),
      error_message TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (batch_id) REFERENCES product_import_batches(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL
    );

    -- Admin Audit Logs
    CREATE TABLE IF NOT EXISTS admin_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER,
      admin_username TEXT,
      admin_role TEXT,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      old_values TEXT,
      new_values TEXT,
      ip_address TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (admin_id) REFERENCES admin_users(id) ON DELETE SET NULL
    );

    -- Customer Orders
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT NOT NULL UNIQUE,
      customer_id INTEGER,
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      delivery_location TEXT NOT NULL,
      delivery_address TEXT NOT NULL,
      subtotal REAL NOT NULL,
      delivery_fee REAL NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL,
      payment_method TEXT DEFAULT 'COD',
      payment_status TEXT DEFAULT 'paid',
      status TEXT NOT NULL DEFAULT 'placed' CHECK(status IN ('placed', 'preparing', 'out_for_delivery', 'delivered', 'cancelled')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL
    );

    -- Order Items (preserves historical prices!)
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      variant_id INTEGER,
      product_name TEXT NOT NULL,
      unit_price REAL NOT NULL,
      mrp REAL,
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      line_total REAL NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT
    );

    -- Indexes for fast lookups
    CREATE INDEX IF NOT EXISTS idx_products_status ON products(status);
    CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);
    CREATE INDEX IF NOT EXISTS idx_products_barcode ON products(primary_barcode);
    CREATE INDEX IF NOT EXISTS idx_product_barcodes_code ON product_barcodes(barcode);
    CREATE INDEX IF NOT EXISTS idx_inventory_product ON inventory(product_id);
    CREATE INDEX IF NOT EXISTS idx_scan_history_barcode ON barcode_scan_history(barcode);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON admin_audit_logs(entity_type, entity_id);
    CREATE INDEX IF NOT EXISTS idx_orders_number ON orders(order_number);
    CREATE INDEX IF NOT EXISTS idx_customers_norm_email ON customers(normalized_email);
    CREATE INDEX IF NOT EXISTS idx_otps_lookup ON email_otps(purpose, normalized_email);
  `);

  // Safe migrations for existing DBs
  safeAddColumn('admin_users', 'email TEXT');
  safeAddColumn('admin_users', 'email_verified INTEGER NOT NULL DEFAULT 0');
  safeAddColumn('admin_users', 'two_factor_enabled INTEGER NOT NULL DEFAULT 0');
  safeAddColumn('admin_users', "two_factor_method TEXT DEFAULT 'email_otp'");
  safeAddColumn('admin_users', 'two_factor_secret TEXT');
  safeAddColumn('admin_users', 'token_version INTEGER NOT NULL DEFAULT 1');
  safeAddColumn('orders', 'customer_id INTEGER');
  safeAddColumn('orders', "payment_method TEXT DEFAULT 'Cash on Delivery'");
  safeAddColumn('orders', "payment_status TEXT DEFAULT 'paid'");
  safeAddColumn('orders', 'payment_ref TEXT');
  safeAddColumn('orders', 'delivery_lat REAL');
  safeAddColumn('orders', 'delivery_lng REAL');
  safeAddColumn('orders', 'delivery_otp TEXT');
  safeAddColumn('orders', 'delivery_accuracy_m REAL');
  safeAddColumn('orders', 'delivery_landmark TEXT');
  safeAddColumn('orders', 'delivery_instructions TEXT');
  safeAddColumn('orders', 'delivery_zone_id INTEGER');
  safeAddColumn('orders', 'delivery_zone_name TEXT');
  safeAddColumn('customer_addresses', 'lat REAL');
  safeAddColumn('customer_addresses', 'lng REAL');
  safeAddColumn('customer_addresses', 'accuracy_m REAL');
  safeAddColumn('customer_addresses', 'landmark TEXT');
  safeAddColumn('customer_addresses', 'delivery_instructions TEXT');

  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_zones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'disabled', 'coming_soon')),
      delivery_fee REAL NOT NULL DEFAULT 30 CHECK(delivery_fee >= 0),
      min_free_delivery REAL DEFAULT 499,
      polygon_json TEXT NOT NULL,
      color TEXT DEFAULT '#16a34a',
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (created_by) REFERENCES admin_users(id) ON DELETE SET NULL
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      merchant_name TEXT NOT NULL DEFAULT 'AKS MiniMart',
      upi_id TEXT DEFAULT '',
      bank_name TEXT DEFAULT '',
      qr_image_url TEXT DEFAULT '',
      enable_gpay_qr INTEGER NOT NULL DEFAULT 1,
      enable_phonepe_qr INTEGER NOT NULL DEFAULT 1,
      enable_cod INTEGER NOT NULL DEFAULT 1,
      enable_other_upi INTEGER NOT NULL DEFAULT 1,
      updated_by INTEGER,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    INSERT OR IGNORE INTO payment_settings (id, merchant_name, upi_id, bank_name, enable_gpay_qr, enable_phonepe_qr, enable_cod, enable_other_upi)
    VALUES (1, 'AKS MiniMart', 'aksminimart@okaxis', 'AKS Business Bank', 1, 1, 1, 1);
  `);

  safeAddColumn('payment_settings', 'accepting_orders INTEGER NOT NULL DEFAULT 1');
  safeAddColumn('payment_settings', 'enable_cod_fee INTEGER NOT NULL DEFAULT 1');
  safeAddColumn('payment_settings', 'cod_fee REAL NOT NULL DEFAULT 20');
  safeAddColumn('payment_settings', 'enable_packing_fee INTEGER NOT NULL DEFAULT 1');
  safeAddColumn('payment_settings', 'packing_fee REAL NOT NULL DEFAULT 10');
  safeAddColumn('payment_settings', 'enable_delivery_fee INTEGER NOT NULL DEFAULT 1');
  safeAddColumn('payment_settings', 'delivery_fee REAL NOT NULL DEFAULT 30');
  safeAddColumn('payment_settings', 'free_delivery_above REAL NOT NULL DEFAULT 499');
  safeAddColumn('orders', 'packing_fee REAL NOT NULL DEFAULT 0');
  safeAddColumn('orders', 'cod_fee REAL NOT NULL DEFAULT 0');
  safeAddColumn('orders', 'customer_email TEXT');
  safeAddColumn('products', 'allow_kg_selection INTEGER NOT NULL DEFAULT 0');

  db.exec(`

    CREATE TABLE IF NOT EXISTS brand_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      store_name TEXT NOT NULL DEFAULT 'AKS MiniMart',
      tagline TEXT DEFAULT '10–20 Min Fresh Delivery',
      logo_url TEXT DEFAULT '',
      support_phone TEXT DEFAULT '',
      support_email TEXT DEFAULT '',
      support_hours TEXT DEFAULT 'Daily 7:00 AM – 10:00 PM',
      delivery_eta_text TEXT DEFAULT 'Delivered in 15–20 mins',
      updated_by INTEGER,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    INSERT OR IGNORE INTO brand_settings (id, store_name, tagline, logo_url, support_phone, support_email, support_hours, delivery_eta_text)
    VALUES (1, 'AKS MiniMart', '10–20 Min Fresh Delivery', '', '', '', 'Daily 7:00 AM – 10:00 PM', 'Delivered in 15–20 mins');
    UPDATE brand_settings SET support_phone = '', support_email = '' WHERE id = 1 AND support_phone = '+91 98400 00000' AND support_email = 'support@aksminimart.in';

    -- UPI Payment Intents (pending until verified by server-side gateway API / signed webhook)
    CREATE TABLE IF NOT EXISTS payment_intents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_ref TEXT NOT NULL UNIQUE,
      gateway TEXT NOT NULL DEFAULT 'razorpay',
      gateway_order_id TEXT NOT NULL UNIQUE,
      customer_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      amount_paise INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      cart_json TEXT NOT NULL,
      delivery_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'created' CHECK(status IN ('created', 'paid', 'failed')),
      order_id INTEGER,
      order_number TEXT,
      failure_reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL
    );

    -- Verified Payment Transactions Ledger
    CREATE TABLE IF NOT EXISTS payment_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_ref TEXT NOT NULL,
      order_id INTEGER,
      order_number TEXT,
      customer_id INTEGER,
      gateway TEXT NOT NULL DEFAULT 'razorpay',
      gateway_order_id TEXT NOT NULL,
      gateway_payment_id TEXT NOT NULL UNIQUE,
      amount REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      method TEXT,
      upi_vpa TEXT,
      status TEXT NOT NULL CHECK(status IN ('PAID', 'FAILED', 'PENDING')),
      verified_via TEXT NOT NULL,
      raw_payload TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pay_intents_gw ON payment_intents(gateway_order_id);
    CREATE INDEX IF NOT EXISTS idx_pay_tx_order ON payment_transactions(order_id);

    CREATE TABLE IF NOT EXISTS delivery_tracking (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL UNIQUE,
      order_number TEXT NOT NULL,
      driver_name TEXT,
      driver_phone TEXT,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      accuracy_m REAL,
      is_active INTEGER NOT NULL DEFAULT 1,
      updated_by_admin_id INTEGER,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    );
  `);

  safeAddColumn('delivery_zones', "supported_pincodes TEXT DEFAULT ''");
}

function reopenDb(clearWal = false) {
  try { rawDb.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (_) {}
  try { rawDb.close(); } catch (_) {}
  if (clearWal) {
    for (const suffix of ['-wal', '-shm']) {
      try { if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix); } catch (_) {}
    }
  }
  rawDb = new DatabaseSync(dbPath);
  applyPragmas(rawDb);
  initSchema();
  dbDirty = false;
}

async function flushCloudBackup() {
  if (!isCloudSyncEnabled()) return false;
  const { backupDbToCloudNow } = require('../services/cloudSync');
  return backupDbToCloudNow(dbPath);
}

module.exports = {
  db,
  dbPath,
  initSchema,
  reopenDb,
  ensureCloudRestored,
  flushCloudBackup,
  isCloudSyncEnabled,
  isDbDirty: () => dbDirty,
  setCloudBackupPaused: (paused) => { cloudBackupPaused = Boolean(paused); },
  getDbDirtyVersion: () => dbDirtyVersion,
  clearDbDirty: (version) => {
    if (version === undefined || version === dbDirtyVersion) dbDirty = false;
  },
};
