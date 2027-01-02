const STORE_DEFAULT_LAT = Number(process.env.STORE_DEFAULT_LAT) || 11.4547;
const STORE_DEFAULT_LNG = Number(process.env.STORE_DEFAULT_LNG) || 77.4422;

const geocodeMemoryCache = new Map();
const GEOCODE_SEARCH_TTL_MS = 15 * 60 * 1000;
const GEOCODE_REVERSE_TTL_MS = 30 * 60 * 1000;

let oauthTokenCache = {
  token: null,
  expiresAt: 0,
};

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
  const sdkKey = (process.env.MAPPLS_MAP_SDK_KEY || '').trim();
  return {
    provider: 'mappls',
    configured: Boolean(sdkKey),
    map_sdk_key: sdkKey || null,
    default_center: [STORE_DEFAULT_LAT, STORE_DEFAULT_LNG],
    message: sdkKey
      ? 'Mappls Location System ready.'
      : 'Mappls Map SDK key (MAPPLS_MAP_SDK_KEY) is not configured in environment variables.',
  };
}

async function getMapplsAccessToken() {
  const clientId = (process.env.MAPPLS_CLIENT_ID || '').trim();
  const clientSecret = (process.env.MAPPLS_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) return null;

  if (oauthTokenCache.token && Date.now() < oauthTokenCache.expiresAt - 60000) {
    return oauthTokenCache.token;
  }

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
  });

  const res = await fetch('https://outpost.mappls.com/api/security/oauth/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(6000),
  });

  if (!res.ok) {
    throw new Error(`Mappls OAuth failed (${res.status})`);
  }
  const data = await res.json();
  if (!data.access_token) {
    throw new Error('Mappls OAuth did not return an access_token');
  }
  const expiresInSec = Number(data.expires_in) || 3600;
  oauthTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + expiresInSec * 1000,
  };
  return oauthTokenCache.token;
}

async function reverseGeocodeMappls(lat, lng) {
  const cacheKey = `rev:${Number(lat).toFixed(5)},${Number(lng).toFixed(5)}`;
  const cached = getCachedGeocode(cacheKey);
  if (cached) return { ...cached, cached: true };

  const restKey = (process.env.MAPPLS_REST_KEY || '').trim();
  const token = restKey ? null : await getMapplsAccessToken().catch(() => null);

  if (!restKey && !token) {
    const err = new Error('Mappls REST credentials (MAPPLS_REST_KEY or MAPPLS_CLIENT_ID/SECRET) are not configured.');
    err.code = 'MAPPLS_NOT_CONFIGURED';
    throw err;
  }

  let res;
  if (restKey) {
    const url = `https://apis.mappls.com/advancedmaps/v1/${encodeURIComponent(restKey)}/rev_geocode?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`;
    res = await fetch(url, { signal: AbortSignal.timeout(5500) });
  } else {
    const url = `https://apis.mappls.com/advancedmaps/v1/rev_geocode?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`;
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5500),
    });
  }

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

  const token = await getMapplsAccessToken().catch(() => null);
  if (!token) {
    const err = new Error('Mappls OAuth credentials (MAPPLS_CLIENT_ID and MAPPLS_CLIENT_SECRET) are not configured.');
    err.code = 'MAPPLS_NOT_CONFIGURED';
    throw err;
  }

  const url = `https://atlas.mappls.com/api/places/search/json?query=${encodeURIComponent(q)}&location=${STORE_DEFAULT_LAT},${STORE_DEFAULT_LNG}&region=IND`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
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
