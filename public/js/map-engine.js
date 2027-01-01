/**
 * AKS MiniMart – Shared Open-Source Map, GPS & Geocoding Engine
 * Uses Leaflet.js + OpenFreeMap (vector tiles via MapLibre GL) + OpenStreetMap fallback.
 * No paid Google Maps APIs or keys required.
 */
(function (global) {
  'use strict';

  const DEFAULT_CONFIG = {
    provider: 'openfreemap',
    openfreemap_style_url: 'https://tiles.openfreemap.org/styles/bright',
    osm_tile_url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    default_center: [11.4547, 77.4422],
  };

  let configPromise = null;
  let assetsPromise = null;
  const reverseCache = new Map();
  const searchCache = new Map();

  function loadCss(href) {
    if (document.querySelector(`link[href="${href}"]`)) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    document.head.appendChild(link);
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing) {
        if (existing.dataset.loaded === '1') return resolve();
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error(`Failed to load ${src}`)), { once: true });
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => {
        s.dataset.loaded = '1';
        resolve();
      };
      s.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(s);
    });
  }

  function getMapsConfig() {
    if (!configPromise) {
      configPromise = fetch('/api/public/maps-config')
        .then((r) => (r.ok ? r.json() : DEFAULT_CONFIG))
        .then((cfg) => ({ ...DEFAULT_CONFIG, ...(cfg || {}) }))
        .catch(() => DEFAULT_CONFIG);
    }
    return configPromise;
  }

  async function ensureMapAssets() {
    if (assetsPromise) return assetsPromise;
    assetsPromise = (async () => {
      loadCss('/lib/leaflet/leaflet.css');
      if (!global.L) {
        await loadScript('/lib/leaflet/leaflet.js');
      }
      loadCss('/lib/maplibre/maplibre-gl.css');
      try {
        if (!global.maplibregl) {
          await loadScript('/lib/maplibre/maplibre-gl.js');
        }
        if (global.L && !global.L.maplibreGL) {
          await loadScript('/lib/maplibre-leaflet/leaflet-maplibre-gl.js');
        }
      } catch (_) {
        // MapLibre optional: OSM raster fallback will still work seamlessly
      }
    })();
    return assetsPromise;
  }

  function hasWebGL() {
    try {
      const canvas = document.createElement('canvas');
      return Boolean(canvas.getContext('webgl2') || canvas.getContext('webgl'));
    } catch (_) {
      return false;
    }
  }

  function showLoadingOverlay(containerEl, text = 'Loading map...') {
    if (!containerEl) return () => {};
    if (getComputedStyle(containerEl).position === 'static') {
      containerEl.style.position = 'relative';
    }
    let overlay = containerEl.querySelector('.aks-map-loading');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'aks-map-loading';
      overlay.style.cssText = [
        'position:absolute',
        'inset:0',
        'z-index:500',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'background:rgba(248,250,252,0.86)',
        'backdrop-filter:blur(2px)',
        'font-size:0.84rem',
        'font-weight:600',
        'color:#1e293b',
        'pointer-events:none',
        'border-radius:inherit',
      ].join(';');
      containerEl.appendChild(overlay);
    }
    overlay.innerHTML = `<span style="padding:6px 12px;background:#fff;border:1px solid #cbd5e1;border-radius:999px;box-shadow:0 2px 8px rgba(0,0,0,0.08);">🗺️ ${text}</span>`;
    overlay.style.display = 'flex';
    return () => {
      if (overlay && overlay.parentNode) {
        overlay.style.display = 'none';
      }
    };
  }

  /**
   * Initializes a fast Leaflet map backed by OpenFreeMap vector tiles (with automatic OSM raster fallback).
   */
  async function createMap(containerId, options = {}) {
    const containerEl = typeof containerId === 'string' ? document.getElementById(containerId) : containerId;
    if (!containerEl) return null;

    const hideLoading = showLoadingOverlay(containerEl, 'Loading OpenFreeMap...');
    const [cfg] = await Promise.all([getMapsConfig(), ensureMapAssets()]);

    if (!global.L) {
      hideLoading();
      containerEl.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;height:100%;color:#991b1b;font-size:0.86rem;padding:16px;text-align:center;">Map engine failed to load. Please check your connection and refresh.</div>';
      return null;
    }

    const center = options.center || cfg.default_center || [11.4547, 77.4422];
    const zoom = options.zoom || 13;

    const map = global.L.map(containerEl, {
      center,
      zoom,
      zoomControl: true,
      tap: true,
      touchZoom: true,
      dragging: true,
      inertia: true,
      inertiaDeceleration: 3000,
      bounceAtZoomLimits: false,
      zoomAnimation: true,
      fadeAnimation: true,
      markerZoomAnimation: true,
      preferCanvas: true,
    });

    const osmAttr = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';
    const ofmAttr = `&copy; <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> &copy; OpenMapTiles ${osmAttr}`;

    const osmRasterLayer = global.L.tileLayer(cfg.osm_tile_url, {
      attribution: osmAttr,
      maxZoom: 19,
      updateWhenIdle: false,
      keepBuffer: 2,
    });

    const satelliteLayer = global.L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      {
        attribution: '&copy; Esri World Imagery',
        maxZoom: 19,
      }
    );

    let streetLayer = osmRasterLayer;
    let usingVector = false;

    if (hasWebGL() && global.maplibregl && global.L.maplibreGL) {
      try {
        const vectorLayer = global.L.maplibreGL({
          style: cfg.openfreemap_style_url,
          attribution: ofmAttr,
          interactive: false,
        });
        streetLayer = vectorLayer;
        usingVector = true;
      } catch (_) {
        streetLayer = osmRasterLayer;
        usingVector = false;
      }
    }

    streetLayer.addTo(map);

    let settled = false;
    const finishLoading = () => {
      if (settled) return;
      settled = true;
      hideLoading();
    };

    const fallbackToRaster = () => {
      if (usingVector && streetLayer !== osmRasterLayer) {
        usingVector = false;
        try {
          if (map.hasLayer(streetLayer)) map.removeLayer(streetLayer);
        } catch (_) {}
        streetLayer = osmRasterLayer;
        streetLayer.addTo(map);
      }
      finishLoading();
    };

    if (usingVector && streetLayer.getMaplibreMap) {
      const glMap = streetLayer.getMaplibreMap();
      if (glMap) {
        glMap.once('load', finishLoading);
        glMap.once('error', fallbackToRaster);
      }
      setTimeout(() => {
        if (!settled) {
          const gl = streetLayer.getMaplibreMap && streetLayer.getMaplibreMap();
          if (gl && gl.loaded && gl.loaded()) finishLoading();
          else finishLoading(); // Hide spinner even on slow connections so map remains usable
        }
      }, 3500);
    } else {
      osmRasterLayer.once('load', finishLoading);
      setTimeout(finishLoading, 2500);
    }

    const layerState = {
      map,
      getStreetLayer: () => streetLayer,
      satelliteLayer,
      isSatellite: false,
      toggleSatellite() {
        this.isSatellite = !this.isSatellite;
        if (this.isSatellite) {
          if (map.hasLayer(streetLayer)) map.removeLayer(streetLayer);
          satelliteLayer.addTo(map);
        } else {
          if (map.hasLayer(satelliteLayer)) map.removeLayer(satelliteLayer);
          streetLayer.addTo(map);
        }
        return this.isSatellite;
      },
    };

    map.whenReady(() => {
      setTimeout(() => map.invalidateSize(), 120);
    });

    return layerState;
  }

  function formatAccuracy(accuracyM) {
    if (accuracyM === null || accuracyM === undefined || !Number.isFinite(Number(accuracyM))) return '';
    const m = Math.round(Number(accuracyM));
    if (m >= 1000) return `±${(m / 1000).toFixed(1)} km (${m.toLocaleString()} m)`;
    return `±${m} m`;
  }

  function getAccuracyQuality(accuracyM) {
    if (!Number.isFinite(Number(accuracyM))) return { level: 'manual', label: 'Manual Pin', isPoor: false };
    const m = Math.round(Number(accuracyM));
    if (m <= 50) return { level: 'high', label: `High GPS (${formatAccuracy(m)})`, isPoor: false };
    if (m <= 500) return { level: 'moderate', label: `Moderate (${formatAccuracy(m)})`, isPoor: false };
    return { level: 'poor', label: `Low / Approximate (${formatAccuracy(m)})`, isPoor: true };
  }

  function getPreciseLocationInstructionsHtml() {
    return [
      '<strong>How to enable Precise GPS Location:</strong><br/>',
      '• <strong>Android (Chrome / Brave):</strong> Settings → Location → App permissions → Browser → Allow &amp; enable <em>Use precise location</em>.<br/>',
      '• <strong>iPhone (Safari / Chrome / Brave):</strong> Settings → Privacy &amp; Security → Location Services → Browser → <em>While Using</em> &amp; turn ON <em>Precise Location</em>.<br/>',
      '• <strong>Desktop:</strong> Laptops/PCs without GPS hardware often return IP-based coordinates (±10–100 km). Search your address or drag the pin manually.',
    ].join('');
  }

  /**
   * Genuine high-accuracy GPS acquisition using watchPosition warm-up
   * to avoid locking onto stale/coarse ±100,000m IP readings when real GPS is available.
   */
  function requestHighAccuracyGps({ onProgress, onSuccess, onError, maxWaitMs = 9000 } = {}) {
    if (!navigator.geolocation) {
      onError && onError({ code: 0, message: 'GPS is not supported on this device/browser. Search your address or tap the map.' });
      return () => {};
    }

    let watchId = null;
    let timerId = null;
    let finished = false;
    let bestPos = null;

    const cleanup = () => {
      if (watchId !== null) {
        try { navigator.geolocation.clearWatch(watchId); } catch (_) {}
        watchId = null;
      }
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };

    const finalize = (pos) => {
      if (finished) return;
      finished = true;
      cleanup();
      onSuccess && onSuccess(pos);
    };

    const tryFallbackGetCurrentPosition = (origErr) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (finished) return;
          finished = true;
          cleanup();
          onSuccess && onSuccess(pos);
        },
        (fbErr) => {
          if (finished) return;
          finished = true;
          cleanup();
          const err = fbErr || origErr;
          let msg = 'Unable to detect GPS location.';
          if (err && err.code === 1) {
            msg = 'Location permission denied. Allow Location in browser settings, then click Retry GPS.';
          } else if (err && err.code === 2) {
            msg = 'GPS position unavailable. Turn on device Location/GPS, then click Retry GPS or move the pin manually.';
          } else if (err && err.code === 3) {
            msg = 'GPS request timed out. Move near a window or outdoors and click Retry GPS, or search/tap the map.';
          }
          onError && onError({ code: err ? err.code : 0, message: msg });
        },
        { enableHighAccuracy: false, timeout: 8000, maximumAge: 30000 }
      );
    };

    const fail = (err) => {
      if (finished) return;
      if (bestPos) {
        finished = true;
        cleanup();
        onSuccess && onSuccess(bestPos);
        return;
      }
      if (err && err.code === 1) {
        finished = true;
        cleanup();
        onError && onError({
          code: 1,
          message: 'Location permission denied. Allow Location in browser settings, then click Retry GPS.',
        });
        return;
      }
      cleanup();
      tryFallbackGetCurrentPosition(err);
    };

    timerId = setTimeout(() => {
      if (bestPos) finalize(bestPos);
      else fail({ code: 3 });
    }, maxWaitMs);

    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (!pos || !pos.coords) return;
        const acc = Number(pos.coords.accuracy);
        if (!bestPos || (Number.isFinite(acc) && acc < Number(bestPos.coords.accuracy))) {
          bestPos = pos;
        }
        onProgress && onProgress(pos);
        // Lock immediately once we have a genuine GPS fix (<= 45m)
        if (Number.isFinite(acc) && acc <= 45) {
          finalize(pos);
        }
      },
      (err) => {
        // Permission denied should fail immediately; transient unavailable/timeout waits for timer or fallback
        if (err && err.code === 1) {
          fail(err);
        }
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );

    return () => {
      finished = true;
      cleanup();
    };
  }

  async function reverseGeocode(lat, lng) {
    const key = `${Number(lat).toFixed(5)},${Number(lng).toFixed(5)}`;
    if (reverseCache.has(key)) return reverseCache.get(key);
    const resp = await fetch(`/api/public/geocode/reverse?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`);
    if (!resp.ok) return null;
    const data = await resp.json();
    reverseCache.set(key, data);
    return data;
  }

  async function searchAddress(query, signal) {
    const q = String(query || '').trim();
    if (q.length < 2) return [];
    const key = q.toLowerCase();
    if (searchCache.has(key)) return searchCache.get(key);
    const resp = await fetch(`/api/public/geocode/search?q=${encodeURIComponent(q)}`, { signal });
    if (!resp.ok) return [];
    const data = await resp.json();
    const results = Array.isArray(data.results) ? data.results : [];
    searchCache.set(key, results);
    return results;
  }

  function attachAddressAutocomplete({ inputEl, resultsEl, onSelect }) {
    if (!inputEl || !resultsEl || inputEl.dataset.acBound === '1') return;
    inputEl.dataset.acBound = '1';

    let debounceTimer = null;
    let activeAbort = null;

    const hide = () => {
      resultsEl.style.display = 'none';
      resultsEl.innerHTML = '';
    };

    const render = (items) => {
      if (!items || items.length === 0) {
        hide();
        return;
      }
      resultsEl.innerHTML = items.map((item, idx) => `
        <button type="button" class="aks-ac-item" data-idx="${idx}" style="display:block;width:100%;text-align:left;padding:9px 12px;border:none;border-bottom:1px solid #e2e8f0;background:#fff;cursor:pointer;font-size:0.82rem;line-height:1.35;">
          <div style="font-weight:700;color:#0f172a;">${escapeHtml(item.name || item.locality || item.display_name)}</div>
          <div style="font-size:0.74rem;color:#475569;">${escapeHtml(item.display_name)}</div>
        </button>
      `).join('');
      resultsEl.style.display = 'block';

      resultsEl.querySelectorAll('.aks-ac-item').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.dataset.idx);
          const chosen = items[idx];
          hide();
          if (chosen && onSelect) onSelect(chosen);
        });
      });
    };

    inputEl.addEventListener('input', () => {
      const q = inputEl.value.trim();
      if (debounceTimer) clearTimeout(debounceTimer);
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      if (q.length < 3) {
        hide();
        return;
      }
      debounceTimer = setTimeout(async () => {
        try {
          activeAbort = new AbortController();
          const items = await searchAddress(q, activeAbort.signal);
          render(items);
        } catch (_) {}
      }, 420);
    });

    document.addEventListener('click', (e) => {
      if (e.target !== inputEl && !resultsEl.contains(e.target)) {
        hide();
      }
    });
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  global.AKSMapEngine = {
    createMap,
    getMapsConfig,
    formatAccuracy,
    getAccuracyQuality,
    getPreciseLocationInstructionsHtml,
    requestHighAccuracyGps,
    reverseGeocode,
    searchAddress,
    attachAddressAutocomplete,
  };
})(window);
