const jwt = require('jsonwebtoken');
const { db } = require('../db/schema');

const ADMIN_JWT_SECRET = process.env.AKS_ADMIN_JWT_SECRET || 'aks-minimart-admin-secret-change-in-prod';
const CUSTOMER_JWT_SECRET = process.env.AKS_CUSTOMER_JWT_SECRET || 'aks-minimart-customer-secret-change-in-prod';

const ROLE_PERMISSIONS = {
  super_admin: ['all'],
  inventory_manager: [
    'scanner:use',
    'products:view',
    'products:create',
    'products:edit_stock',
    'products:view_cost',
    'inventory:manage',
    'suppliers:manage',
    'dashboard:view',
  ],
  store_manager: [
    'scanner:use',
    'products:view',
    'products:create',
    'products:publish',
    'products:edit_price',
    'products:view_cost',
    'orders:manage',
    'dashboard:view',
  ],
  staff: ['products:view', 'orders:view', 'dashboard:view'],
};

function hasPermission(user, permission) {
  if (!user) return false;
  if (user.role === 'super_admin') return true;
  const rolePerms = ROLE_PERMISSIONS[user.role] || [];
  let customPerms = [];
  try {
    customPerms = Array.isArray(user.permissions) ? user.permissions : JSON.parse(user.permissions || '[]');
  } catch (_) {
    customPerms = [];
  }
  const all = new Set([...rolePerms, ...customPerms]);
  return all.has('all') || all.has(permission);
}

function authenticateAdmin(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const token = bearerToken || (req.cookies && req.cookies.aks_admin_token);

  if (!token) {
    return res.status(401).json({ error: 'Admin authentication required.' });
  }

  try {
    const decoded = jwt.verify(token, ADMIN_JWT_SECRET, { audience: 'aks-admin' });
    if (decoded.type !== 'admin') {
      return res.status(403).json({ error: 'Invalid token type for admin portal.' });
    }
    const user = db.prepare('SELECT id, username, email, full_name, role, permissions, token_version, is_active, two_factor_enabled, two_factor_method FROM admin_users WHERE id = ?').get(decoded.id);
    if (!user || !user.is_active || user.token_version !== decoded.tv) {
      return res.status(401).json({ error: 'Admin session expired or revoked. Please log in again.' });
    }
    req.admin = user;
    next();
  } catch (_) {
    return res.status(401).json({ error: 'Invalid or expired admin session.' });
  }
}

function authenticateCustomer(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const token = bearerToken || (req.cookies && req.cookies.aks_customer_token);

  if (!token) {
    return res.status(401).json({ error: 'Please sign in to your customer account.' });
  }

  try {
    const decoded = jwt.verify(token, CUSTOMER_JWT_SECRET, { audience: 'aks-customer' });
    if (decoded.type !== 'customer') {
      return res.status(403).json({ error: 'Invalid token type for customer account.' });
    }
    let customer = db.prepare('SELECT id, full_name, email, normalized_email, mobile, auth_providers, email_verified, token_version, is_active, deleted_at, created_at FROM customers WHERE id = ?').get(decoded.id);
    if (!customer && decoded.normalized_email) {
      customer = db.prepare('SELECT id, full_name, email, normalized_email, mobile, auth_providers, email_verified, token_version, is_active, deleted_at, created_at FROM customers WHERE normalized_email = ?').get(decoded.normalized_email);
    }
    if (!customer && decoded.email && decoded.normalized_email) {
      // Re-hydrate verified customer on fresh serverless /tmp DB so valid sessions are never dropped
      const ins = db.prepare(`
        INSERT OR IGNORE INTO customers (full_name, email, normalized_email, mobile, auth_providers, email_verified, token_version, is_active)
        VALUES (?, ?, ?, ?, '["password"]', 1, ?, 1)
      `).run(
        decoded.full_name || 'Customer',
        decoded.email,
        decoded.normalized_email,
        decoded.mobile || null,
        decoded.tv || 1
      );
      customer = db.prepare('SELECT id, full_name, email, normalized_email, mobile, auth_providers, email_verified, token_version, is_active, deleted_at, created_at FROM customers WHERE normalized_email = ?').get(decoded.normalized_email);
    }
    if (!customer || !customer.is_active || customer.deleted_at) {
      return res.status(401).json({ error: 'Customer session expired. Please sign in again.' });
    }
    if (customer.id === decoded.id && customer.token_version !== decoded.tv) {
      return res.status(401).json({ error: 'Customer session expired. Please sign in again.' });
    }
    req.customer = customer;
    next();
  } catch (_) {
    return res.status(401).json({ error: 'Invalid or expired customer session.' });
  }
}

function optionalCustomer(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const token = bearerToken || (req.cookies && req.cookies.aks_customer_token);
  if (!token) return next();
  try {
    const decoded = jwt.verify(token, CUSTOMER_JWT_SECRET, { audience: 'aks-customer' });
    if (decoded.type === 'customer') {
      const customer = db.prepare('SELECT id, full_name, email, normalized_email, mobile, token_version, is_active, deleted_at FROM customers WHERE id = ?').get(decoded.id);
      if (customer && customer.is_active && !customer.deleted_at && customer.token_version === decoded.tv) {
        req.customer = customer;
      }
    }
  } catch (_) {}
  next();
}

function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.admin) {
      return res.status(401).json({ error: 'Admin authentication required.' });
    }
    if (!hasPermission(req.admin, permission)) {
      return res.status(403).json({
        error: `Access denied. Your role (${req.admin.role}) lacks the '${permission}' permission.`,
      });
    }
    next();
  };
}

function logAudit(admin, action, entityType, entityId, oldValues, newValues, req = null) {
  try {
    db.prepare(`
      INSERT INTO admin_audit_logs (admin_id, admin_username, admin_role, action, entity_type, entity_id, old_values, new_values, ip_address)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      admin ? admin.id : null,
      admin ? admin.username : 'system',
      admin ? admin.role : 'system',
      action,
      entityType,
      entityId !== undefined && entityId !== null ? String(entityId) : null,
      oldValues ? JSON.stringify(oldValues) : null,
      newValues ? JSON.stringify(newValues) : null,
      req ? req.ip : null
    );
  } catch (err) {
    console.error('Audit log error:', err);
  }
}

module.exports = {
  ADMIN_JWT_SECRET,
  CUSTOMER_JWT_SECRET,
  hasPermission,
  authenticateAdmin,
  authenticateCustomer,
  optionalCustomer,
  requirePermission,
  logAudit,
};
