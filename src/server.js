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

seedDatabase();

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
app.use('/lib/leaflet', express.static(path.join(__dirname, '../node_modules/leaflet/dist'), { maxAge: '7d', etag: true }));
app.use('/lib/maplibre', express.static(path.join(__dirname, '../node_modules/maplibre-gl/dist'), { maxAge: '7d', etag: true }));
app.use('/lib/maplibre-leaflet', express.static(path.join(__dirname, '../node_modules/@maplibre/maplibre-gl-leaflet'), { maxAge: '7d', etag: true }));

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
