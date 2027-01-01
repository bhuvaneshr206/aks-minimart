const assert = require('assert');

const BASE = 'http://localhost:3000';

async function req(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function runTests() {
  console.log('Running AKS MiniMart Acceptance Tests...\n');

  // 1. Health check
  const health = await req('/api/health');
  assert.strictEqual(health.status, 200);
  assert.strictEqual(health.data.ok, true);
  console.log('✓ 1. Server health check passed');

  // 2. Admin login (Super Admin, Inventory Manager, Staff)
  const superLogin = await req('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'superadmin', password: 'Admin@123' }),
  });
  assert.strictEqual(superLogin.status, 200);
  const superToken = superLogin.data.token;

  const invLogin = await req('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'inventory', password: 'Inv@123' }),
  });
  assert.strictEqual(invLogin.status, 200);
  const invToken = invLogin.data.token;

  const staffLogin = await req('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'staff', password: 'Staff@123' }),
  });
  assert.strictEqual(staffLogin.status, 200);
  const staffToken = staffLogin.data.token;
  console.log('✓ 2. Role-based authentication passed');

  // 3. RBAC enforcement
  const staffScan = await req('/api/admin/scanner/lookup', {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}` },
    body: JSON.stringify({ barcode: '8901719110023' }),
  });
  assert.strictEqual(staffScan.status, 403);
  const staffProds = await req('/api/admin/products', {
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  assert.strictEqual(staffProds.status, 200);
  assert.strictEqual(staffProds.data.products[0].purchase_price, undefined, 'Staff must not see purchase_price');
  console.log('✓ 3. RBAC permission & purchase cost protection passed');

  // 4. Invalid barcode checksum check
  const invalidBc = await req('/api/admin/scanner/lookup', {
    method: 'POST',
    headers: { Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ barcode: '8901719110029', scan_mode: 'manual' }),
  });
  assert.strictEqual(invalidBc.status, 200);
  assert.strictEqual(invalidBc.data.valid, false);
  console.log('✓ 4. Invalid barcode checksum rejected cleanly');

  // 5. Recognised internal barcode -> Duplicate protection
  const dupScan = await req('/api/admin/scanner/lookup', {
    method: 'POST',
    headers: { Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ barcode: '8901719110023', scan_mode: 'camera' }),
  });
  assert.strictEqual(dupScan.data.valid, true);
  assert.strictEqual(dupScan.data.duplicate, true);
  assert.strictEqual(dupScan.data.existing_product.name, 'Parle-G Biscuits');
  console.log('✓ 5. Duplicate barcode detection passed');

  // 6. Unknown barcode -> Save as Draft -> Not visible on website
  function makeEAN13(prefix12) {
    let sum = 0;
    for (let i = 0; i < 12; i++) {
      const d = parseInt(prefix12[11 - i], 10);
      sum += i % 2 === 0 ? d * 3 : d;
    }
    return prefix12 + ((10 - (sum % 10)) % 10);
  }
  const uniqueSuffix = String(Date.now()).slice(-6);
  const testBarcode = makeEAN13('890999' + uniqueSuffix);
  const unknownScan = await req('/api/admin/scanner/lookup', {
    method: 'POST',
    headers: { Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ barcode: testBarcode, scan_mode: 'manual' }),
  });
  assert.strictEqual(unknownScan.data.valid, true);
  assert.strictEqual(unknownScan.data.duplicate, false);

  const createDraft = await req('/api/admin/products', {
    method: 'POST',
    headers: { Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({
      name: `AKS Masala Tea ${uniqueSuffix}`,
      brand: 'AKS Tea',
      barcode: testBarcode,
      category_id: 2,
      weight: 250,
      weight_unit: 'g',
      purchase_price: 85,
      selling_price: 110,
      mrp: 125,
      initial_stock: 25,
      stock_unit: 'Packet',
      status: 'draft',
    }),
  });
  assert.strictEqual(createDraft.status, 201);
  const newProdId = createDraft.data.id;

  const publicBefore = await req(`/api/public/catalog?search=${encodeURIComponent('AKS Masala Tea ' + uniqueSuffix)}`);
  assert.strictEqual(publicBefore.data.products.length, 0, 'Draft product must NOT appear on public website');
  console.log('✓ 6. Draft product hidden from customer website');

  // 7. Duplicate barcode creation blocked with 409
  const dupCreate = await req('/api/admin/products', {
    method: 'POST',
    headers: { Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({
      name: 'Duplicate Test',
      barcode: testBarcode,
      purchase_price: 10,
      selling_price: 20,
      initial_stock: 5,
      status: 'draft',
    }),
  });
  assert.strictEqual(dupCreate.status, 409);
  console.log('✓ 7. Duplicate barcode creation blocked (409 Conflict)');

  // 8. Inventory Manager cannot publish directly (403), Super Admin publishes -> Appears on website
  const invPub = await req(`/api/admin/products/${newProdId}/status`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${invToken}` },
    body: JSON.stringify({ status: 'active' }),
  });
  assert.strictEqual(invPub.status, 403);

  const superPub = await req(`/api/admin/products/${newProdId}/status`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ status: 'active' }),
  });
  assert.strictEqual(superPub.status, 200);

  const publicAfter = await req(`/api/public/catalog?search=${encodeURIComponent('AKS Masala Tea ' + uniqueSuffix)}`);
  assert.strictEqual(publicAfter.data.products.length, 1);
  assert.strictEqual(publicAfter.data.products[0].selling_price, 110);
  assert.strictEqual(publicAfter.data.products[0].available_stock, 25);
  console.log('✓ 8. Published product appears on customer website with correct price & stock');

  // 9. Customer checkout (verifies backend price authority & stock deduction)
  const orderRes = await req('/api/public/orders', {
    method: 'POST',
    body: JSON.stringify({
      customer_name: 'Test Customer',
      customer_phone: '9840099999',
      delivery_location: 'Chennai Central',
      delivery_address: '100 Mount Road, Chennai',
      items: [{ product_id: newProdId, quantity: 3, selling_price: 1 }], // tampered price 1 should be ignored!
    }),
  });
  assert.strictEqual(orderRes.status, 201);
  assert.strictEqual(orderRes.data.order.subtotal, 330, 'Backend must enforce ₹110 × 3 = ₹330');
  const orderNumber = orderRes.data.order.order_number;

  const afterOrderCatalog = await req(`/api/public/catalog?search=${encodeURIComponent('AKS Masala Tea ' + uniqueSuffix)}`);
  assert.strictEqual(afterOrderCatalog.data.products[0].available_stock, 22);
  console.log('✓ 9. Checkout backend price verification & stock deduction passed');

  // 10. Update price -> Website reflects new price, historical order preserved
  await req(`/api/admin/products/${newProdId}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ selling_price: 115 }),
  });
  const afterPriceUpdate = await req(`/api/public/catalog?search=${encodeURIComponent('AKS Masala Tea ' + uniqueSuffix)}`);
  assert.strictEqual(afterPriceUpdate.data.products[0].selling_price, 115);

  const ordersList = await req('/api/admin/orders', { headers: { Authorization: `Bearer ${superToken}` } });
  const ourOrder = ordersList.data.orders.find((o) => o.order_number === orderNumber);
  assert.strictEqual(ourOrder.items[0].unit_price, 110, 'Historical order item price must remain ₹110');
  console.log('✓ 10. Price update sync & historical order price preservation passed');

  // 11. Cancel order -> Stock restored
  const cancelRes = await req(`/api/public/orders/${orderNumber}/cancel`, { method: 'POST' });
  assert.strictEqual(cancelRes.status, 200);
  const afterCancel = await req(`/api/public/catalog?search=${encodeURIComponent('AKS Masala Tea ' + uniqueSuffix)}`);
  assert.strictEqual(afterCancel.data.products[0].available_stock, 25);
  console.log('✓ 11. Order cancellation stock restoration passed');

  // 12. Bulk scanning workflow
  const bulkBc = makeEAN13('890888' + uniqueSuffix);
  const bulkScan = await req('/api/admin/scanner/bulk/scan', {
    method: 'POST',
    headers: { Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ barcode: bulkBc }),
  });
  assert.strictEqual(bulkScan.status, 200);
  const bulkItemId = bulkScan.data.item.id;
  await req(`/api/admin/scanner/bulk/items/${bulkItemId}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ raw_data: { name: 'Bulk Test Biscuits', purchase_price: 18, selling_price: 25, stock: 40, category_name: 'Snacks & Drinks' } }),
  });
  const bulkSave = await req('/api/admin/scanner/bulk/save', {
    method: 'POST',
    headers: { Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ item_ids: [bulkItemId], publish: true }),
  });
  assert.strictEqual(bulkSave.data.saved.length, 1);
  console.log('✓ 12. Bulk scanning & publish workflow passed');

  // 13. Audit logs recorded
  const auditRes = await req('/api/admin/audit-logs', { headers: { Authorization: `Bearer ${superToken}` } });
  assert.ok(auditRes.data.logs.length > 0);
  console.log('✓ 13. Admin audit logs verified');

  console.log('\nALL ACCEPTANCE TESTS PASSED SUCCESSFULLY!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
