const { db } = require('../db/schema');

function isValidCoordinate(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Ray-casting point-in-polygon algorithm.
 * polygon: array of { lat: number, lng: number }
 */
function isPointInPolygon(lat, lng, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = Number(polygon[i].lat);
    const yi = Number(polygon[i].lng);
    const xj = Number(polygon[j].lat);
    const yj = Number(polygon[j].lng);
    if (!Number.isFinite(xi) || !Number.isFinite(yi) || !Number.isFinite(xj) || !Number.isFinite(yj)) {
      continue;
    }
    const intersect = (yi > lng) !== (yj > lng) && lat < ((xj - xi) * (lng - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function parsePolygon(jsonStr) {
  try {
    const arr = JSON.parse(jsonStr);
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

function getAllDeliveryZones() {
  const rows = db.prepare('SELECT * FROM delivery_zones ORDER BY id ASC').all();
  return rows.map((z) => ({
    ...z,
    polygon: parsePolygon(z.polygon_json),
  }));
}

/**
 * Evaluates whether coordinates (lat, lng) fall inside an active delivery zone.
 * If no active or coming_soon zones have been configured yet by Admin, delivery is
 * allowed with standard fee rules until zones are drawn.
 */
function evaluateDeliveryLocation(lat, lng) {
  const zones = getAllDeliveryZones();
  const activeZones = zones.filter((z) => z.status === 'active' && z.polygon.length >= 3);
  const comingSoonZones = zones.filter((z) => z.status === 'coming_soon' && z.polygon.length >= 3);

  if (activeZones.length === 0 && comingSoonZones.length === 0) {
    return {
      serviceable: true,
      zones_configured: false,
      status: 'open',
      zone: null,
      delivery_fee: 30,
      min_free_delivery: 499,
      message: 'Delivery available.',
    };
  }

  if (!isValidCoordinate(lat, lng)) {
    return {
      serviceable: false,
      zones_configured: true,
      status: 'invalid_coords',
      zone: null,
      message: 'Please pin a valid delivery location on the map.',
    };
  }

  for (const zone of activeZones) {
    if (isPointInPolygon(lat, lng, zone.polygon)) {
      return {
        serviceable: true,
        zones_configured: true,
        status: 'active',
        zone: {
          id: zone.id,
          name: zone.name,
          delivery_fee: Number(zone.delivery_fee),
          min_free_delivery: zone.min_free_delivery !== null ? Number(zone.min_free_delivery) : 499,
        },
        delivery_fee: Number(zone.delivery_fee),
        min_free_delivery: zone.min_free_delivery !== null ? Number(zone.min_free_delivery) : 499,
        message: `Delivery available in ${zone.name}!`,
      };
    }
  }

  for (const zone of comingSoonZones) {
    if (isPointInPolygon(lat, lng, zone.polygon)) {
      return {
        serviceable: false,
        zones_configured: true,
        status: 'coming_soon',
        zone: { id: zone.id, name: zone.name },
        message: 'Sorry! Delivery is not currently available at your selected location. This area is coming soon.',
      };
    }
  }

  return {
    serviceable: false,
    zones_configured: true,
    status: 'outside',
    zone: null,
    message: 'Sorry! Delivery is not currently available at your selected location. This area is coming soon.',
  };
}

module.exports = {
  isValidCoordinate,
  isPointInPolygon,
  getAllDeliveryZones,
  evaluateDeliveryLocation,
};
