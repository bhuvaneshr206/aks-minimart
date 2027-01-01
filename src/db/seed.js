const bcrypt = require('bcryptjs');
const { db, initSchema } = require('./schema');

function slugify(text) {
  return String(text)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

function seedDatabase() {
  initSchema();

  // Bootstrap Super Admin from Environment Variables (persists across Vercel serverless cold starts)
  if (process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD) {
    const uname = String(process.env.ADMIN_USERNAME).trim();
    const existing = db.prepare('SELECT id FROM admin_users WHERE username = ?').get(uname);
    if (!existing) {
      const hash = bcrypt.hashSync(String(process.env.ADMIN_PASSWORD), 12);
      const ownerEmail = process.env.OWNER_ADMIN_EMAIL ? String(process.env.OWNER_ADMIN_EMAIL).trim().toLowerCase() : null;
      db.prepare(`
        INSERT INTO admin_users (username, email, email_verified, password_hash, full_name, role, permissions, two_factor_enabled, token_version)
        VALUES (?, ?, ?, ?, 'Super Admin', 'super_admin', '["all"]', 0, 1)
      `).run(uname, ownerEmail, ownerEmail ? 1 : 0, hash);
    }
  }

  // Seed coupons if empty
  const couponCount = db.prepare('SELECT COUNT(*) as count FROM coupons').get().count;
  if (couponCount === 0) {
    const insCoupon = db.prepare('INSERT INTO coupons (code, title, description, discount_type, discount_value, min_order) VALUES (?, ?, ?, ?, ?, ?)');
    insCoupon.run('FRESH50', '₹50 Off Fresh Groceries', 'Get ₹50 instant discount on orders above ₹499.', 'amount', 50, 499);
    insCoupon.run('AKS10', '10% Welcome Offer', 'Flat 10% off on your first AKS MiniMart order above ₹299.', 'percentage', 10, 299);
  }

  // Note: Do NOT seed hardcoded Super Admin credentials!
  // On fresh installation, the owner completes the Initial Super Admin Account Setup wizard via email OTP.

  const catCount = db.prepare('SELECT COUNT(*) as count FROM categories').get().count;
  if (catCount > 0) {
    return;
  }

  // Service areas
  const insertArea = db.prepare(`
    INSERT INTO service_areas (name, pincode, status, delivery_radius_km) VALUES (?, ?, ?, ?)
  `);
  insertArea.run('Chennai Central', '600001', 'active', 5.0);
  insertArea.run('Anna Nagar', '600040', 'active', 6.0);
  insertArea.run('Adyar', '600020', 'active', 5.0);
  insertArea.run('T. Nagar', '600017', 'active', 4.5);
  insertArea.run('Tambaram', '600045', 'coming_soon', 5.0);

  // Categories
  const insertCategory = db.prepare(`
    INSERT INTO categories (name, slug, description, image_url, sort_order) VALUES (?, ?, ?, ?, ?)
  `);
  const catIds = {};
  const cats = [
    ['Chicken Centre', 'Fresh farm chicken & cuts', '/images/cat-chicken.png', 1],
    ['Mini Mart', 'Everyday groceries & essentials', '/images/cat-minimart.png', 2],
    ['Fresh Juice', 'Cold-pressed & fresh fruit juices', '/images/cat-juice.png', 3],
    ['Fruits & Vegetables', 'Farm fresh produce daily', '/images/cat-fruits-veg.png', 4],
    ['Dairy Products', 'Fresh milk, curd & butter', '/images/cat-dairy.png', 5],
    ['Snacks & Drinks', 'Biscuits, chips & beverages', '/images/cat-snacks.png', 6],
  ];
  for (const [name, desc, img, order] of cats) {
    const res = insertCategory.run(name, slugify(name), desc, img, order);
    catIds[name] = res.lastInsertRowid;
  }

  // Subcategories
  const insertSubcat = db.prepare(`
    INSERT INTO subcategories (category_id, name, slug) VALUES (?, ?, ?)
  `);
  const subcatIds = {};
  const subcats = [
    ['Chicken Centre', 'Fresh Cuts'],
    ['Mini Mart', 'Staples & Grains'],
    ['Mini Mart', 'Biscuits & Bakery'],
    ['Fresh Juice', 'Citrus & Tropical'],
    ['Fruits & Vegetables', 'Fresh Fruits'],
    ['Fruits & Vegetables', 'Fresh Vegetables'],
    ['Dairy Products', 'Milk & Cream'],
    ['Snacks & Drinks', 'Biscuits & Cookies'],
    ['Snacks & Drinks', 'Beverages'],
  ];
  for (const [catName, subName] of subcats) {
    const res = insertSubcat.run(catIds[catName], subName, slugify(subName));
    subcatIds[subName] = res.lastInsertRowid;
  }

  // Suppliers
  const insertSupplier = db.prepare(`
    INSERT INTO suppliers (name, contact_person, phone, email, address, gst_number)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const sup1 = insertSupplier.run('Sri Murugan Distributors', 'Murugan S', '+91 98401 11223', 'orders@srimurugan.in', '42 Broadway, Chennai 600001', '33AABCS1234A1Z5').lastInsertRowid;
  const sup2 = insertSupplier.run('Chennai Fresh Farms', 'Lakshmi Narayanan', '+91 98402 33445', 'supply@chennaifresh.in', '18 Koyambedu Market, Chennai 600092', '33AABCC5678B1Z2').lastInsertRowid;
  const sup3 = insertSupplier.run('Parle & Britannia Wholesale', 'Ramesh Babu', '+91 98403 55667', 'b2b@parlewholesale.in', '105 Anna Salai, Chennai 600002', '33AABCP9012C1Z8').lastInsertRowid;

  // Products
  const insertProduct = db.prepare(`
    INSERT INTO products (
      name, slug, brand, primary_barcode, description, category_id, subcategory_id,
      weight, weight_unit, packaging_type, manufacturer, ingredients,
      purchase_price, selling_price, mrp, discount_type, discount_value, offer_price, tax_rate,
      status, data_source, field_sources
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertBarcode = db.prepare(`
    INSERT INTO product_barcodes (product_id, barcode, barcode_format, is_primary) VALUES (?, ?, ?, 1)
  `);

  const insertImage = db.prepare(`
    INSERT INTO product_images (product_id, image_url, source, is_primary, sort_order) VALUES (?, ?, 'generated', 1, 0)
  `);

  const insertInventory = db.prepare(`
    INSERT INTO inventory (product_id, total_stock, available_stock, reserved_stock, sold_quantity, min_stock_level, stock_unit, storage_location, supplier_id)
    VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)
  `);

  const insertMovement = db.prepare(`
    INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, unit_cost, reference_type, notes)
    VALUES (?, 'initial', ?, 0, ?, ?, 'seed', 'Initial opening stock')
  `);

  const seedProducts = [
    {
      name: 'Fresh Chicken', brand: 'AKS Farm Fresh', barcode: '8901000001012',
      desc: 'Antibiotic-free, tender skinless curry cut fresh chicken.', cat: 'Chicken Centre', sub: 'Fresh Cuts',
      weight: 1, weightUnit: 'kg', pack: 'Chilled Tray', mfg: 'AKS Poultry Farms', ingredients: '100% Fresh Chicken',
      purchase: 120, selling: 160, mrp: 200, discType: 'percentage', discVal: 20, tax: 0,
      stock: 35, minStock: 10, stockUnit: 'Kilogram', loc: 'Cold Storage A1', sup: sup2, img: '/images/prod-chicken.png',
    },
    {
      name: 'Banana (Robusta)', brand: 'Chennai Fresh', barcode: '8901000001029',
      desc: 'Naturally ripened sweet Robusta bananas.', cat: 'Fruits & Vegetables', sub: 'Fresh Fruits',
      weight: 1, weightUnit: 'kg', pack: 'Bunch', mfg: 'Chennai Fresh Farms', ingredients: 'Fresh Banana',
      purchase: 32, selling: 45, mrp: 50, discType: 'percentage', discVal: 10, tax: 0,
      stock: 48, minStock: 12, stockUnit: 'Kilogram', loc: 'Produce Rack B2', sup: sup2, img: '/images/prod-banana.png',
    },
    {
      name: 'Aavin Milk', brand: 'Aavin', barcode: '8901000001036',
      desc: 'Pasteurised toned fresh milk, rich in calcium.', cat: 'Dairy Products', sub: 'Milk & Cream',
      weight: 1, weightUnit: 'L', pack: 'Pouch', mfg: 'TCMPF Aavin', ingredients: 'Toned Milk',
      purchase: 44, selling: 52, mrp: 52, discType: 'none', discVal: 0, tax: 0,
      stock: 5, minStock: 15, stockUnit: 'Litre', loc: 'Dairy Chiller D1', sup: sup1, img: '/images/prod-milk.png',
    },
    {
      name: 'Parle-G Biscuits', brand: 'Parle', barcode: '8901719110023',
      desc: 'India’s favourite original Gluco biscuits for tea-time.', cat: 'Snacks & Drinks', sub: 'Biscuits & Cookies',
      weight: 200, weightUnit: 'g', pack: 'Packet', mfg: 'Parle Products Pvt Ltd', ingredients: 'Wheat Flour, Sugar, Edible Vegetable Oil, Invert Syrup, Milk Solids',
      purchase: 15, selling: 20, mrp: 20, discType: 'none', discVal: 0, tax: 5,
      stock: 50, minStock: 15, stockUnit: 'Packet', loc: 'Aisle 3 Shelf 2', sup: sup3, img: '/images/prod-parleg.png',
    },
    {
      name: 'Orange Juice', brand: 'AKS Fresh Press', barcode: '8901000001050',
      desc: '100% pure cold-pressed Valencia orange juice with no added sugar.', cat: 'Fresh Juice', sub: 'Citrus & Tropical',
      weight: 1, weightUnit: 'L', pack: 'Bottle', mfg: 'AKS Fresh Press', ingredients: '100% Fresh Orange Juice',
      purchase: 65, selling: 90, mrp: 100, discType: 'percentage', discVal: 10, tax: 5,
      stock: 24, minStock: 8, stockUnit: 'Bottle', loc: 'Beverage Chiller C2', sup: sup2, img: '/images/prod-juice.png',
    },
    {
      name: 'Fresh Tomato', brand: 'Chennai Fresh', barcode: '8901000001067',
      desc: 'Farm-picked juicy red country tomatoes.', cat: 'Fruits & Vegetables', sub: 'Fresh Vegetables',
      weight: 1, weightUnit: 'kg', pack: 'Net Bag', mfg: 'Chennai Fresh Farms', ingredients: 'Fresh Tomatoes',
      purchase: 20, selling: 30, mrp: 35, discType: 'amount', discVal: 5, tax: 0,
      stock: 3, minStock: 10, stockUnit: 'Kilogram', loc: 'Produce Rack A1', sup: sup2, img: '/images/prod-tomato.png',
    },
    {
      name: 'Shimla Apple', brand: 'Himachal Orchards', barcode: '8901000001074',
      desc: 'Crisp, sweet red apples sourced directly from Himachal.', cat: 'Fruits & Vegetables', sub: 'Fresh Fruits',
      weight: 1, weightUnit: 'kg', pack: 'Box', mfg: 'Himachal Orchards', ingredients: 'Fresh Apples',
      purchase: 90, selling: 120, mrp: 140, discType: 'amount', discVal: 20, tax: 0,
      stock: 30, minStock: 10, stockUnit: 'Kilogram', loc: 'Produce Chiller B1', sup: sup2, img: '/images/prod-apple.png',
    }
  ];

  for (const p of seedProducts) {
    const res = insertProduct.run(
      p.name, slugify(p.name) + '-' + p.barcode.slice(-4), p.brand, p.barcode, p.desc,
      catIds[p.cat], subcatIds[p.sub], p.weight, p.weightUnit, p.pack, p.mfg, p.ingredients,
      p.purchase, p.selling, p.mrp, p.discType, p.discVal, p.selling, p.tax,
      'active', 'internal', JSON.stringify({ name: 'internal', brand: 'internal', barcode: 'internal' })
    );
    const pid = res.lastInsertRowid;
    insertBarcode.run(pid, p.barcode, 'EAN_13');
    insertImage.run(pid, p.img);
    insertInventory.run(pid, p.stock, p.stock, 12, p.minStock, p.stockUnit, p.loc, p.sup);
    insertMovement.run(pid, p.stock, p.stock, p.purchase);
  }
}

if (require.main === module) {
  seedDatabase();
  console.log('AKS MiniMart database seeded successfully.');
}

module.exports = { seedDatabase };
