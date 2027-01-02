const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const path = require('path');
const { seedDatabase } = require('./db/seed');
const { addSseClient } = require('./services/events');

const authRoutes = require('./routes/auth');
const customerAuthRoutes = require('./routes/customerAuth');
const customerAccountRoutes = require('./routes/customerAccount');
const publicRoutes = require('./routes/public');
const scannerRoutes = require('./routes/scanner');
const productRoutes = require('./routes/products');
const inventoryRoutes = require('./routes/inventory');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: true, credentials: true }));
app.use(cookieParser());
app.use(express.json({
  limit: '10mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  },
}));
app.use(express.urlencoded({ extended: true }));
const {
  ensureCloudRestored,
  flushCloudBackup,
  isDbDirty,
  getDbDirtyVersion,
  clearDbDirty,
  setCloudBackupPaused,
} = require('./db/schema');

let initializationPromise;
app.use(async (req, res, next) => {
  try {
    if (!initializationPromise) {
      initializationPromise = (async () => {
        // Restore the shared database snapshot before running any seed or migration writes.
        await ensureCloudRestored();

        // Seeding can perform several writes. Pause per-write backups and publish one
        // verified snapshot after initialization is complete.
        setCloudBackupPaused(true);
        try {
          seedDatabase();
        } finally {
          setCloudBackupPaused(false);
        }

        if (isDbDirty()) {
          const version = getDbDirtyVersion();
          const backupOk = await flushCloudBackup();
          if (backupOk) clearDbDirty(version);
          else console.warn('[Startup] Initial database cloud backup could not be verified.');
        }
      })();
    }
    await initializationPromise;
    next();
  } catch (err) {
    next(err);
  }
});

// Serve custom Brand Logo as PNG bytes (192x192 or 512x512) so mobile PWA Install Shortcut always loads it
app.get('/api/public/brand-logo', async (req, res) => {
  const { db } = require('./db/schema');
  const brand = db.prepare('SELECT logo_url FROM brand_settings WHERE id = 1').get() || {};
  const url = brand.logo_url || '';
  const size = Number(req.query.size) === 512 ? 512 : 192;
  const match = url.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (match) {
    try {
      const rawBuf = Buffer.from(match[2], 'base64');
      let sharpLib = null;
      try { sharpLib = require('sharp'); } catch (_) {}
      if (sharpLib) {
        const pngBuf = await sharpLib(rawBuf)
          .resize(size, size, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
          .png()
          .toBuffer();
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        return res.send(pngBuf);
      }
      res.setHeader('Content-Type', match[1]);
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return res.send(rawBuf);
    } catch (_) {}
  }
  return res.sendFile(path.join(__dirname, size === 512 ? '../public/images/icon-512.png' : '../public/images/icon-192.png'));
});

// Dynamic PWA manifest.json using Admin Brand & Logo Settings
app.get('/manifest.json', (req, res) => {
  const { db } = require('./db/schema');
  const brand = db.prepare('SELECT store_name, tagline, logo_url, updated_at FROM brand_settings WHERE id = 1').get() || {};
  const storeName = brand.store_name || 'AKS MiniMart';
  const hasCustomLogo = Boolean(brand.logo_url && brand.logo_url.startsWith('data:image/'));
  const ver = encodeURIComponent(brand.updated_at || '1');
  const icons = hasCustomLogo
    ? [
        { src: `/api/public/brand-logo?size=192&v=${ver}`, sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
        { src: `/api/public/brand-logo?size=512&v=${ver}`, sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      ]
    : [
        { src: '/images/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
        { src: '/images/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      ];
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({
    name: storeName,
    short_name: storeName,
    description: brand.tagline || 'Fresh groceries, chicken, dairy, fruits & everyday essentials delivered fast.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#f8faf9',
    theme_color: '#15803d',
    icons,
  });
});

// Static assets & bundled libraries (never cache HTML so deploys update immediately)
app.use(express.static(path.join(__dirname, '../public'), {
  maxAge: '1d',
  etag: true,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  },
}));
app.use('/lib', express.static(path.join(__dirname, '../node_modules/html5-qrcode'), { maxAge: '7d', etag: true }));

// Real-time SSE stream
app.get('/api/events', addSseClient);

// API routes (Admin auth & Customer auth strictly separated)
app.use('/api/auth', authRoutes);
app.use('/api/customer/auth', customerAuthRoutes);
app.use('/api/customer/account', customerAccountRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/admin/scanner', scannerRoutes);
app.use('/api/admin/products', productRoutes);
app.use('/api/admin', inventoryRoutes);

// Health check
app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'AKS MiniMart API', timestamp: new Date().toISOString() });
});

// Pages
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/admin.html'));
});

app.get('/account', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/account.html'));
});

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/account.html'));
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

if (!process.env.VERCEL) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AKS MiniMart server running on http://localhost:${PORT}`);
  });
}

module.exports = app;
