import { apiCache } from '../utils/memory-cache.js';

/**
 * Caches successful GET JSON responses for a set TTL.
 * Cache key includes the role scope: admin responses can include archived or
 * expired products, while public storefront responses never do.
 */
export function cacheResponse(ttlSeconds = 300) {
  return (req, res, next) => {
    if (req.method !== 'GET') return next();

    const role = req.user?.role === 'admin' ? 'admin' : 'public';
    const key = `${role}:${req.originalUrl}`;
    const cached = apiCache.get(key);

    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(cached.status || 200).send(cached.body);
    }

    res.setHeader('X-Cache', 'MISS');
    const originalJson = res.json.bind(res);
    res.json = body => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        try {
          const serialized = JSON.stringify(body);
          if (typeof serialized === 'string') {
            apiCache.set(key, { status: res.statusCode, body: serialized }, ttlSeconds * 1000);
          }
        } catch {
          // Skip caching non-serializable responses.
        }
      }
      return originalJson(body);
    };
    next();
  };
}
