const MAX_TRACKED_KEYS = 10000;

function extractClientIp(req) {
  const candidates = [
    req.ip,
    req.socket?.remoteAddress,
    req.headers['x-forwarded-for']
  ];
  for (const candidate of candidates) {
    const raw = Array.isArray(candidate) ? candidate[0] : candidate;
    if (typeof raw !== 'string') continue;
    const first = raw.split(',')[0].trim();
    if (first) return first;
  }
  return 'unknown';
}

export function rateLimit({ windowMs = 60 * 1000, max = 60, message = 'Too many requests, please try again later.' } = {}) {
  // Each limiter gets its own bucket map so separate routes never share counters.
  const requestsMap = new Map();

  const cleanupExpired = () => {
    const now = Date.now();
    for (const [key, record] of requestsMap) {
      if (now > record.resetTime) requestsMap.delete(key);
    }
  };

  // Remove expired entries regularly and never keep the timer alive on its own.
  const cleanupTimer = setInterval(cleanupExpired, Math.max(windowMs, 30 * 1000));
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  return (req, res, next) => {
    const ip = extractClientIp(req);
    const now = Date.now();

    if (requestsMap.size >= MAX_TRACKED_KEYS) {
      cleanupExpired();
      // Still at cap after pruning expired entries: drop the oldest key to bound memory.
      while (requestsMap.size >= MAX_TRACKED_KEYS) {
        const oldestKey = requestsMap.keys().next().value;
        if (oldestKey === undefined) break;
        requestsMap.delete(oldestKey);
      }
    }

    let record = requestsMap.get(ip);
    if (!record || now > record.resetTime) {
      record = { count: 0, resetTime: now + windowMs };
      requestsMap.set(ip, record);
    }
    record.count += 1;

    if (record.count > max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((record.resetTime - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        success: false,
        message,
        retryAfterSeconds
      });
    }

    next();
  };
}
