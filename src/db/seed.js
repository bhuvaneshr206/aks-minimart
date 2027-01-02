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

  // One-time cleanup of previously seeded dummy data
  const cleaned = db.prepare("SELECT COUNT(*) as cnt FROM admin_audit_logs WHERE action = 'cleanup_dummy_data_v1'").get().cnt;
  if (cleaned === 0) {
    const dummyBarcodes = [
      '8901000001012', '8901000001029', '8901000001036',
      '8901719110023', '8901000001050', '8901000001067', '8901000001074',
    ];
    for (const bc of dummyBarcodes) {
      const p = db.prepare('SELECT id FROM products WHERE primary_barcode = ?').get(bc);
      if (p) {
        const hasOrders = db.prepare('SELECT COUNT(*) as cnt FROM order_items WHERE product_id = ?').get(p.id).cnt > 0;
        if (hasOrders) {
          db.prepare("UPDATE products SET status = 'archived' WHERE id = ?").run(p.id);
        } else {
          db.prepare('DELETE FROM stock_movements WHERE product_id = ?').run(p.id);
          db.prepare('DELETE FROM inventory WHERE product_id = ?').run(p.id);
          db.prepare('DELETE FROM product_images WHERE product_id = ?').run(p.id);
          db.prepare('DELETE FROM product_barcodes WHERE product_id = ?').run(p.id);
          db.prepare('DELETE FROM products WHERE id = ?').run(p.id);
        }
      }
    }
    db.prepare("DELETE FROM suppliers WHERE name IN ('Sri Murugan Distributors', 'Chennai Fresh Farms', 'Parle & Britannia Wholesale')").run();
    db.prepare("DELETE FROM service_areas WHERE name IN ('Chennai Central', 'Anna Nagar', 'Adyar', 'T. Nagar', 'Tambaram')").run();
    db.prepare("DELETE FROM coupons WHERE code IN ('FRESH50', 'AKS10')").run();
    db.prepare("INSERT INTO admin_audit_logs (admin_username, admin_role, action, entity_type, new_values) VALUES ('system', 'system', 'cleanup_dummy_data_v1', 'system', 'Removed initial dummy products, suppliers, areas, and coupons')").run();
  }

  const catCount = db.prepare('SELECT COUNT(*) as count FROM categories').get().count;
  if (catCount > 0) {
    return;
  }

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
    insertSubcat.run(catIds[catName], subName, slugify(subName));
  }
}

if (require.main === module) {
  seedDatabase();
  console.log('AKS MiniMart database initialized.');
}

module.exports = { seedDatabase };
