import express from 'express';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config/env.js';
import { pool } from './config/db.js';
import apiRouter from './routes/index.js';
import { notFoundHandler, errorHandler } from './middlewares/error.middleware.js';
import { requestLogging } from './middlewares/request-logging.middleware.js';
import { getIO } from './config/socket.js';
import { SOCKET_EVENTS } from './socket/events.js';
import { logger } from './utils/logger.js';
import { apiCache } from './utils/memory-cache.js';

export const app = express();
const uploadsDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../uploads');

// Security Headers Middleware
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (config.nodeEnv === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(requestLogging);

// Loopback origins are allowed only in non-production environments and only
// when the origin is a real localhost/loopback host (not just a substring).
function isLocalDevOrigin(origin) {
  if (config.nodeEnv === 'production') return false;
  try {
    const { protocol, hostname } = new URL(origin);
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

// Secure Configurable CORS with explicit allowlist (no wildcard with credentials)
app.use(cors({
  origin: (origin, callback) => {
    // Allow non-browser requests without origin (cURL, mobile clients, server-to-server)
    if (!origin) return callback(null, true);

    const isAllowed = config.allowedOrigins.includes(origin) || isLocalDevOrigin(origin);

    if (isAllowed) {
      return callback(null, true);
    }

    const corsError = new Error(`CORS blocked: Origin "${origin}" is not authorized by server policy.`);
    corsError.statusCode = 403;
    return callback(corsError, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Guest-Token', 'X-Client-Order-Id'],
  exposedHeaders: ['X-Request-Id', 'X-Cache']
}));

// Body Parsing with safe size limits
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use('/uploads', express.static(uploadsDirectory, {
  fallthrough: false,
  maxAge: config.nodeEnv === 'production' ? '7d' : 0,
  immutable: config.nodeEnv === 'production'
}));

// Public catalog responses can be cached briefly by browsers/proxies;
// account, cart, order and auth endpoints must never be stored.
const PRIVATE_API_PATHS = /^\/api\/v1\/(orders|cart|wishlist|auth|customers|expenses|analytics|notifications|payments|payment-policies|private-uploads|uploads|broadcasts|fraud|refunds|inventory|discounts|couriers|tax|comparison)(\/|$)/i;
const PUBLIC_CATALOG_PATHS = /^\/api\/v1\/(products|categories|brands|banners|settings|deals|ads|seo)(\/|$)/i;
const ADMIN_API_PATHS = /\/(admin|my-orders|payment-proofs)(\/|$)|^\/api\/v1\/seo\/(images|robots|audit|keywords)(\/|$)/i;
app.use('/api/v1', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const pathOnly = req.originalUrl.split('?')[0];
    if (PRIVATE_API_PATHS.test(pathOnly) || ADMIN_API_PATHS.test(pathOnly)) {
      res.setHeader('Cache-Control', 'private, no-store');
    } else if (PUBLIC_CATALOG_PATHS.test(pathOnly)) {
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    }
  }
  next();
});

// Health Check Endpoint (includes a live database probe)
app.get('/api/health', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  let databaseHealthy = false;
  let timer;
  try {
    databaseHealthy = await Promise.race([
      pool.query('SELECT 1').then(() => true),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(false), 3000);
        if (typeof timer.unref === 'function') timer.unref();
      })
    ]);
  } catch {
    databaseHealthy = false;
  } finally {
    if (timer) clearTimeout(timer);
  }

  res.status(databaseHealthy ? 200 : 503).json({
    status: databaseHealthy ? 'healthy' : 'unhealthy',
    database: databaseHealthy ? 'connected' : 'unavailable',
    service: 'atelier-uknow-backend',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    environment: config.nodeEnv
  });
});

// Mount Main API Routes
app.use('/api/v1', (req, res, next) => {
  const method = req.method.toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    return next();
  }
  const requestPath = req.path;
  const resource = requestPath.split('/').filter(Boolean)[0];

  res.once('finish', () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return;

    const adminMutation = req.user?.role === 'admin';
    const customerOrderMutation = resource === 'orders' && requestPath !== '/orders/pricing/calculate';
    const publicReviewSubmission = resource === 'reviews' && method === 'POST';
    const adEngagement = resource === 'ads' && /\/(impression|click)$/.test(requestPath);

    // Purge matching backend cache entries for every successful mutation.
    if (!adEngagement) {
      const purgeMap = {
        products: ['products', 'facets', 'deals'],
        variants: ['products', 'facets', 'deals'],
        inventory: ['products', 'inventory', 'deals'],
        orders: ['products', 'facets', 'deals', 'inventory'],
        categories: ['categories', 'brands', 'facets', 'products'],
        brands: ['categories', 'brands', 'facets', 'products'],
        banners: ['banners', 'facets'],
        settings: ['settings'],
        deals: ['deals'],
        ads: ['ads'],
        reviews: ['reviews', 'products'],
        discounts: ['deals', 'products', 'facets'],
        seo: ['seo']
      };
      const resourcesToPurge = purgeMap[resource];
      if (resourcesToPurge) apiCache.purgeByResources(resourcesToPurge);
    }

    if (!adminMutation && !customerOrderMutation && !publicReviewSubmission && !adEngagement) return;

    try {
      const event = {
        resource,
        timestamp: new Date().toISOString()
      };
      const io = getIO();
      io.to('admin').emit(SOCKET_EVENTS.ADMIN_DATA_CHANGED, event);
      const storefrontMutation = (adminMutation &&
        ['products', 'categories', 'brands', 'banners', 'discounts', 'settings', 'tax', 'ads', 'reviews', 'deals', 'inventory'].includes(resource)) ||
        publicReviewSubmission;
      if (storefrontMutation) {
        io.emit(SOCKET_EVENTS.STOREFRONT_DATA_CHANGED, event);
      }
    } catch (error) {
      logger.error('Failed to broadcast admin data change.', {
        resource,
        message: error.message
      });
    }
  });

  next();
});
app.use('/api/v1', apiRouter);

// 404 Handler
app.use(notFoundHandler);

// Centralized Error Handler
app.use(errorHandler);

export default app;
