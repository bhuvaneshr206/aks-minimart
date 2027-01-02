const STORE_DEFAULT_LAT = Number(process.env.STORE_DEFAULT_LAT) || 11.4547;
const STORE_DEFAULT_LNG = Number(process.env.STORE_DEFAULT_LNG) || 77.4422;

const geocodeMemoryCache = new Map();
const GEOCODE_SEARCH_TTL_MS = 15 * 60 * 1000;
const GEOCODE_REVERSE_TTL_MS = 30 * 60 * 1000;

function getStaticKey() {
  return (process.env.MAPPLS_MAP_SDK_KEY || '').trim();
}

function getCachedGeocode(key) {
  const entry = geocodeMemoryCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    geocodeMemoryCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedGeocode(key, value, ttlMs) {
  if (geocodeMemoryCache.size >= 1000) {
    const oldestKey = geocodeMemoryCache.keys().next().value;
    if (oldestKey) geocodeMemoryCache.delete(oldestKey);
  }
  geocodeMemoryCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function getMapplsPublicConfig() {
  const staticKey = getStaticKey();
  return {
    provider: 'mappls',
    configured: Boolean(staticKey),
    map_sdk_key: staticKey || null,
    default_center: [STORE_DEFAULT_LAT, STORE_DEFAULT_LNG],
    message: staticKey
      ? 'Mappls Location System ready.'
      : 'Mappls Static Key (MAPPLS_MAP_SDK_KEY) is not configured in environment variables.',
  };
}

async function reverseGeocodeMappls(lat, lng) {
  const cacheKey = `rev:${Number(lat).toFixed(5)},${Number(lng).toFixed(5)}`;
  const cached = getCachedGeocode(cacheKey);
  if (cached) return { ...cached, cached: true };

  const staticKey = getStaticKey();
  if (!staticKey) {
    const err = new Error('Mappls Static Key (MAPPLS_MAP_SDK_KEY) is not configured.');
    err.code = 'MAPPLS_NOT_CONFIGURED';
    throw err;
  }

  const url = `https://apis.mappls.com/advancedmaps/v1/${encodeURIComponent(staticKey)}/rev_geocode?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5500) });

  if (!res.ok) {
    throw new Error(`Mappls reverse geocode failed (${res.status})`);
  }

  const data = await res.json();
  const best = Array.isArray(data.results) && data.results.length > 0 ? data.results[0] : null;
  if (!best) {
    return null;
  }

  const parsed = {
    source: 'mappls',
    formatted_address: best.formatted_address || '',
    house_number: best.houseNumber || '',
    street: best.street || '',
    locality: best.subLocality || best.locality || best.village || '',
    city: best.city || '',
    district: best.district || '',
    state: best.state || '',
    pincode: best.pincode || '',
  };

  setCachedGeocode(cacheKey, parsed, GEOCODE_REVERSE_TTL_MS);
  return parsed;
}

async function searchAddressMappls(query) {
  const q = String(query || '').trim();
  const cacheKey = `search:${q.toLowerCase()}`;
  const cached = getCachedGeocode(cacheKey);
  if (cached) return { results: cached, cached: true };

  const staticKey = getStaticKey();
  if (!staticKey) {
    const err = new Error('Mappls Static Key (MAPPLS_MAP_SDK_KEY) is not configured.');
    err.code = 'MAPPLS_NOT_CONFIGURED';
    throw err;
  }

  const url = `https://atlas.mappls.com/api/places/search/json?query=${encodeURIComponent(q)}&location=${STORE_DEFAULT_LAT},${STORE_DEFAULT_LNG}&region=IND&access_token=${encodeURIComponent(staticKey)}`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(5500),
  });

  if (!res.ok) {
    throw new Error(`Mappls place search failed (${res.status})`);
  }

  const data = await res.json();
  const rawList = Array.isArray(data.suggestedLocations) ? data.suggestedLocations : [];

  const results = rawList
    .slice(0, 6)
    .map((item) => ({
      source: 'mappls',
      eLoc: item.eLoc || '',
      display_name: [item.placeName, item.placeAddress].filter(Boolean).join(', '),
      name: item.placeName || q,
      street: '',
      locality: item.placeAddress || '',
      city: '',
      state: '',
      pincode: (String(item.placeAddress || '').match(/\b\d{6}\b/) || [''])[0],
      lat: item.latitude !== undefined ? Number(item.latitude) : null,
      lng: item.longitude !== undefined ? Number(item.longitude) : null,
    }))
    .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lng));

  setCachedGeocode(cacheKey, results, GEOCODE_SEARCH_TTL_MS);
  return { results, cached: false };
}

module.exports = {
  getMapplsPublicConfig,
  reverseGeocodeMappls,
  searchAddressMappls,
};
