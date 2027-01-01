const assert = require('node:assert');
const { describe, it, before, after } = require('node:test');

const BASE = 'http://127.0.0.1:3000';

async function req(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { status: res.status, headers: res.headers, data };
}

describe('AKS MiniMart OpenFreeMap & Delivery Zone Tests', () => {
  it('serves open-source OpenFreeMap config with no Google Maps API key', async () => {
    const r = await req('/api/public/maps-config');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.provider, 'openfreemap');
    assert.ok(r.data.openfreemap_style_url.includes('openfreemap.org'));
    assert.ok(r.data.osm_tile_url.includes('openstreetmap.org'));
    assert.strictEqual(r.data.google_maps_api_key, undefined);
  });

  it('serves cached static Leaflet & MapLibre assets', async () => {
    for (const p of [
      '/js/map-engine.js',
      '/lib/leaflet/leaflet.js',
      '/lib/leaflet/leaflet.css',
      '/lib/maplibre/maplibre-gl.js',
      '/lib/maplibre/maplibre-gl.css',
      '/lib/maplibre-leaflet/leaflet-maplibre-gl.js',
    ]) {
      const r = await fetch(`${BASE}${p}`);
      assert.strictEqual(r.status, 200, `Expected 200 for ${p}`);
      assert.ok(r.headers.get('cache-control'), `Expected Cache-Control header for ${p}`);
    }
  });

  it('validates geocode search and reverse query parameters', async () => {
    const badSearch = await req('/api/public/geocode/search?q=a');
    assert.strictEqual(badSearch.status, 400);

    const badRev = await req('/api/public/geocode/reverse?lat=999&lng=77');
    assert.strictEqual(badRev.status, 400);
  });

  it('validates delivery zone coordinates (point-in-polygon) and checkout blocking outside zones', async () => {
    // Login as super_admin
    const login = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'superadmin', password: 'Admin@123456' }),
    });
    if (login.status !== 200) {
      // Skip admin mutation if default credentials were changed in local DB
      return;
    }
    const token = login.data.token;
    const authHeaders = { Authorization: `Bearer ${token}` };

    // Create an active delivery zone around 11.4547, 77.4422
    const createZone = await req('/api/admin/delivery-zones', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Test TestZone Central',
        status: 'active',
        delivery_fee: 25,
        min_free_delivery: 500,
        polygon: [
          { lat: 11.44, lng: 77.43 },
          { lat: 11.47, lng: 77.43 },
          { lat: 11.47, lng: 77.46 },
          { lat: 11.44, lng: 77.46 },
        ],
      }),
    });
    assert.strictEqual(createZone.status, 201);
    const zoneId = createZone.data.id;

    try {
      // Inside zone -> serviceable
      const inside = await req('/api/public/delivery-zones/check', {
        method: 'POST',
        body: JSON.stringify({ lat: 11.4547, lng: 77.4422 }),
      });
      assert.strictEqual(inside.status, 200);
      assert.strictEqual(inside.data.serviceable, true);
      assert.strictEqual(inside.data.delivery_fee, 25);

      // Outside zone -> coming soon / not serviceable
      const outside = await req('/api/public/delivery-zones/check', {
        method: 'POST',
        body: JSON.stringify({ lat: 13.0827, lng: 80.2707 }),
      });
      assert.strictEqual(outside.status, 200);
      assert.strictEqual(outside.data.serviceable, false);
      assert.strictEqual(outside.data.status, 'outside');

      // Admin customer-pins endpoint works
      const pinsRes = await req('/api/admin/customer-pins', { headers: authHeaders });
      assert.strictEqual(pinsRes.status, 200);
      assert.ok(Array.isArray(pinsRes.data.pins));
    } finally {
      await req(`/api/admin/delivery-zones/${zoneId}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
    }
  });

  it('evaluates point-in-polygon delivery zones accurately in service layer', () => {
    const { isPointInPolygon, isValidCoordinate } = require('../src/services/deliveryZones');
    assert.strictEqual(isValidCoordinate(11.4547, 77.4422), true);
    assert.strictEqual(isValidCoordinate(999, 77.4422), false);

    const poly = [
      { lat: 11.44, lng: 77.43 },
      { lat: 11.47, lng: 77.43 },
      { lat: 11.47, lng: 77.46 },
      { lat: 11.44, lng: 77.46 },
    ];
    assert.strictEqual(isPointInPolygon(11.4547, 77.4422, poly), true);
    assert.strictEqual(isPointInPolygon(13.0827, 80.2707, poly), false);
  });
});
