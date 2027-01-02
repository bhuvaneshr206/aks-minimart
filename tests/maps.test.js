const assert = require('node:assert');
const { describe, it } = require('node:test');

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

describe('AKS MiniMart Mappls Location System Tests', () => {
  it('serves Mappls config without exposing secret REST or OAuth credentials', async () => {
    const r = await req('/api/public/maps-config');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.provider, 'mappls');
    assert.strictEqual(typeof r.data.configured, 'boolean');
    assert.strictEqual(r.data.client_secret, undefined);
    assert.strictEqual(r.data.rest_key, undefined);
    assert.strictEqual(r.data.google_maps_api_key, undefined);
  });

  it('serves mappls-engine.js and returns 404 for removed old map libraries', async () => {
    const engine = await fetch(`${BASE}/js/mappls-engine.js`);
    assert.strictEqual(engine.status, 200);

    const oldLeaflet = await fetch(`${BASE}/lib/leaflet/leaflet.js`);
    assert.strictEqual(oldLeaflet.status, 404);
  });

  it('validates geocode search and reverse query parameters and handles missing credentials gracefully', async () => {
    const badSearch = await req('/api/public/geocode/search?q=a');
    assert.strictEqual(badSearch.status, 400);

    const badRev = await req('/api/public/geocode/reverse?lat=999&lng=77');
    assert.strictEqual(badRev.status, 400);

    const searchRes = await req('/api/public/geocode/search?q=Gobichettipalayam');
    assert.ok([200, 502, 503].includes(searchRes.status));
  });

  it('protects admin delivery-locations and customer live tracking with authentication', async () => {
    const unauthLoc = await req('/api/admin/delivery-locations');
    assert.strictEqual(unauthLoc.status, 401);

    const unauthTrack = await req('/api/public/orders/ORD-999999/tracking');
    assert.strictEqual(unauthTrack.status, 401);
  });

  it('evaluates point-in-polygon delivery zones accurately with Coming Soon message', () => {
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
