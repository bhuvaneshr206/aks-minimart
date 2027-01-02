/**
 * AKS MiniMart – Unified Mappls (MapmyIndia) Location, GPS & Geocoding Engine
 * Uses official Mappls Web Maps JS v3.0 SDK + backend-proxied Mappls REST APIs.
 * Browser Geolocation API provides actual device GPS; Mappls displays the map & Indian addresses.
 */
(function (global) {
  'use strict';

  const DEFAULT_CENTER = [11.4547, 77.4422];
  let configPromise = null;
  let sdkPromise = null;
  const reverseCache = new Map();
  const searchCache = new Map();

  function getMapsConfig() {
    if (!configPromise) {
      configPromise = fetch('/api/public/maps-config')
        .then((r) => r.json())
        .catch(() => ({
          provider: 'mappls',
          configured: false,
          map_sdk_key: null,
          default_center: DEFAULT_CENTER,
          message: 'Unable to load Mappls configuration.',
        }));
    }
    return configPromise;
  }

  async function ensureMapplsSdk() {
    const cfg = await getMapsConfig();
    if (!cfg || !cfg.configured || !cfg.map_sdk_key) {
      const err = new Error(cfg?.message || 'Mappls Map SDK key is not configured.');
      err.code = 'MAPPLS_NOT_CONFIGURED';
      throw err;
    }
    if (global.mappls && global.mappls.Map) {
      return cfg;
    }
    if (!sdkPromise) {
      sdkPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = `https://sdk.mappls.com/map/sdk/web?v=3.0&access_token=${encodeURIComponent(cfg.map_sdk_key)}`;
        s.async = true;
        s.onload = () => {
          if (global.mappls && global.mappls.Map) resolve(cfg);
          else reject(new Error('Mappls SDK loaded but mappls.Map is unavailable.'));
        };
        s.onerror = () => reject(new Error('Failed to load Mappls Web Maps SDK.'));
        document.head.appendChild(s);
      });
    }
    return sdkPromise;
  }

  function showLoadingOverlay(containerEl, text = 'Loading Mappls...') {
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
        'background:rgba(248,250,252,0.88)',
        'backdrop-filter:blur(2px)',
        'font-size:0.84rem',
        'font-weight:600',
        'color:#1e293b',
        'pointer-events:none',
        'border-radius:inherit',
      ].join(';');
      containerEl.appendChild(overlay);
    }
    overlay.innerHTML = `<span style="padding:6px 12px;background:#fff;border:1px solid #cbd5e1;border-radius:999px;box-shadow:0 2px 8px rgba(0,0,0,0.08);">🗺️ ${escapeHtml(text)}</span>`;
    overlay.style.display = 'flex';
    return () => {
      if (overlay && overlay.parentNode) overlay.style.display = 'none';
    };
  }

  async function createMap(containerId, options = {}) {
    const containerEl = typeof containerId === 'string' ? document.getElementById(containerId) : containerId;
    if (!containerEl) return null;

    const hideLoading = showLoadingOverlay(containerEl, 'Loading Mappls...');
    try {
      const cfg = await ensureMapplsSdk();
      const center = options.center || cfg.default_center || DEFAULT_CENTER;
      const zoom = options.zoom || 13;

      const map = new global.mappls.Map(containerEl.id, {
        center: [Number(center[0]), Number(center[1])],
        zoom,
        zoomControl: true,
        location: false,
      });

      const finish = () => hideLoading();
      if (map && typeof map.addListener === 'function') {
        map.addListener('load', finish);
      }
      setTimeout(finish, 2500);

      if (options.onClick && map && typeof map.addListener === 'function') {
        map.addListener('click', (e) => {
          const lat = e?.lngLat?.lat ?? e?.latlng?.lat;
          const lng = e?.lngLat?.lng ?? e?.latlng?.lng;
          if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))) {
            options.onClick(Number(lat), Number(lng));
          }
        });
      }

      return {
        map,
        setView(lat, lng, z) {
          try {
            if (typeof map.setCenter === 'function') map.setCenter([Number(lat), Number(lng)]);
            if (z && typeof map.setZoom === 'function') map.setZoom(z);
          } catch (_) {}
        },
        resize() {
          try {
            if (typeof map.resize === 'function') map.resize();
          } catch (_) {}
        },
        remove() {
          try {
            if (typeof map.remove === 'function') map.remove();
          } catch (_) {}
        },
      };
    } catch (err) {
      hideLoading();
      containerEl.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;padding:16px;text-align:center;color:#991b1b;background:#fef2f2;border-radius:10px;font-size:0.84rem;font-weight:600;">${escapeHtml(err.message || 'Mappls map could not be initialized.')}</div>`;
      return null;
    }
  }

  function setMarker(map, existingMarker, { lat, lng, draggable = false, onDragEnd, title = '' }) {
    if (!map || !global.mappls || !global.mappls.Marker) return null;
    const pos = { lat: Number(lat), lng: Number(lng) };
    if (existingMarker && typeof existingMarker.setPosition === 'function') {
      existingMarker.setPosition(pos);
      return existingMarker;
    }
    const marker = new global.mappls.Marker({
      map,
      position: pos,
      draggable,
      title,
    });
    if (draggable && onDragEnd && typeof marker.addListener === 'function') {
      marker.addListener('dragend', () => {
        const p = typeof marker.getPosition === 'function' ? marker.getPosition() : null;
        if (p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))) {
          onDragEnd(Number(p.lat), Number(p.lng));
        }
      });
    }
    return marker;
  }

  function drawPolygon(map, points, { color = '#16a34a', fillOpacity = 0.16, strokeWeight = 2 } = {}) {
    if (!map || !global.mappls || !global.mappls.Polygon || !Array.isArray(points) || points.length < 3) return null;
    return new global.mappls.Polygon({
      map,
      paths: points.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) })),
      strokeColor: color,
      strokeOpacity: 0.85,
      strokeWeight,
      fillColor: color,
      fillOpacity,
    });
  }

  function drawCircle(map, { lat, lng, radius, color = '#16a34a' }) {
    if (!map || !global.mappls || !global.mappls.Circle) return null;
    return new global.mappls.Circle({
      map,
      center: [Number(lat), Number(lng)],
      radius: Number(radius),
      strokeColor: color,
      strokeOpacity: 0.6,
      strokeWeight: 1,
      fillColor: color,
      fillOpacity: 0.12,
    });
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
      '• <strong>Desktop:</strong> Laptops/PCs without GPS hardware often return IP-based coordinates. Search your address or adjust the pin manually.',
    ].join('');
  }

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
            msg = 'Location permission denied. Allow Location in browser settings, then click Retry Location.';
          } else if (err && err.code === 2) {
            msg = 'GPS position unavailable. Turn on device Location/GPS, then click Retry Location or move the pin manually.';
          } else if (err && err.code === 3) {
            msg = 'GPS request timed out. Move near a window or outdoors and click Retry Location, or search/tap the map.';
          }
          onError && onError({ code: err ? err.code : 0, message: msg });
        },
        { enableHighAccuracy: false, timeout: 8000, maximumAge: 30000 }
      );
    };

    const fail = (err) => {
      if (finished) return;
      if (bestPos) {
        finalize(bestPos);
        return;
      }
      if (err && err.code === 1) {
        finished = true;
        cleanup();
        onError && onError({
          code: 1,
          message: 'Location permission denied. Allow Location in browser settings, then click Retry Location.',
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
        if (Number.isFinite(acc) && acc <= 45) {
          finalize(pos);
        }
      },
      (err) => {
        if (err && err.code === 1) fail(err);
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

  global.AKSMappls = {
    createMap,
    setMarker,
    drawPolygon,
    drawCircle,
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
