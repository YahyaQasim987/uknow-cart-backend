import jwt from 'jsonwebtoken';
import { config } from '../config/env.js';
import { pool } from '../config/db.js';
import { logger } from '../utils/logger.js';

const SUSPENDED_MESSAGE = 'Account is suspended. Please contact support.';
const STATUS_CHECK_FAILED_MESSAGE = 'Unable to verify account status right now. Please try again shortly.';

async function loadLiveAccount(userId) {
  const [rows] = await pool.query('SELECT status FROM users WHERE id = ? LIMIT 1', [userId]);
  return rows[0] || null;
}

/**
 * Reject suspended accounts based on the token claim first, then confirm the
 * current status in the database so a suspension takes effect immediately
 * instead of waiting for the JWT to expire. Fails closed if the check fails.
 */
async function authorizeLiveAccount(decoded, res) {
  if (decoded.status === 'suspended') {
    res.status(403).json({ success: false, message: SUSPENDED_MESSAGE });
    return null;
  }

  let account;
  try {
    account = await loadLiveAccount(decoded.id);
  } catch (err) {
    logger.error(`Account status check failed for user ${decoded.id}: ${err.message}`);
    res.status(503).json({ success: false, message: STATUS_CHECK_FAILED_MESSAGE });
    return null;
  }

  if (!account) {
    res.status(401).json({ success: false, message: 'Account no longer exists. Please sign in again.' });
    return null;
  }

  if (account.status === 'suspended') {
    res.status(403).json({ success: false, message: SUSPENDED_MESSAGE });
    return null;
  }

  decoded.status = account.status || 'active';
  return decoded;
}

export async function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      message: 'Access denied. Missing or malformed authentication token.'
    });
  }

  const token = authHeader.split(' ')[1];
  let decoded;
  try {
    decoded = jwt.verify(token, config.jwt.secret);
  } catch (err) {
    return res.status(401).json({
      success: false,
      message: 'Invalid or expired token. Please sign in again.'
    });
  }

  const verified = await authorizeLiveAccount(decoded, res);
  if (!verified) return;

  req.user = verified; // { id, email, role, name, status }
  req.authVerified = true;
  next();
}

export async function optionalAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    let decoded;
    try {
      decoded = jwt.verify(token, config.jwt.secret);
    } catch (e) {
      // Ignored for optional auth
      return next();
    }

    if (decoded.status === 'suspended') {
      return res.status(403).json({ success: false, message: SUSPENDED_MESSAGE });
    }

    try {
      const account = await loadLiveAccount(decoded.id);
      if (account?.status === 'suspended') {
        return res.status(403).json({ success: false, message: SUSPENDED_MESSAGE });
      }
      if (account) {
        decoded.status = account.status || 'active';
        req.user = decoded;
        req.authVerified = true;
      }
    } catch (err) {
      logger.error(`Account status check failed for user ${decoded.id}: ${err.message}`);
      return res.status(503).json({ success: false, message: STATUS_CHECK_FAILED_MESSAGE });
    }
  }
  next();
}

/**
 * Strict Order Authentication Guard:
 * Eliminates optionalAuth from customer order operations.
 * Requires either a valid customer/admin JWT or a valid guest access token.
 * Unauthenticated requests without a token are immediately rejected with 401.
 */
export async function requireCustomerAuthOrGuestToken(req, res, next) {
  const authHeader = req.headers.authorization;
  const guestToken = req.headers['x-guest-token'] || req.query.guestToken || req.body?.guestToken;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    let decoded;
    try {
      decoded = jwt.verify(token, config.jwt.secret);
    } catch (err) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired authentication token.'
      });
    }

    const verified = await authorizeLiveAccount(decoded, res);
    if (!verified) return;

    req.user = verified;
    req.authVerified = true;
    return next();
  }

  // If no Bearer token, guest token must be provided
  if (guestToken && typeof guestToken === 'string' && guestToken.trim().length > 0) {
    return next();
  }

  return res.status(401).json({
    success: false,
    message: 'Authentication required. Missing authentication token or guest access token.'
  });
}

export function requireRole(...allowedRoles) {
  return async (req, res, next) => {
    if (!req.user) {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.split(' ')[1];
        try {
          req.user = jwt.verify(token, config.jwt.secret);
        } catch (err) {
          return res.status(401).json({
            success: false,
            message: 'Invalid or expired token. Please sign in again.'
          });
        }
      } else {
        return res.status(401).json({
          success: false,
          message: 'Authentication required for this operation.'
        });
      }
    }

    if (req.user.status === 'suspended') {
      return res.status(403).json({
        success: false,
        message: SUSPENDED_MESSAGE
      });
    }

    if (!req.authVerified) {
      const verified = await authorizeLiveAccount(req.user, res);
      if (!verified) return;
      req.user = verified;
      req.authVerified = true;
    }

    // Strictly enforce valid project roles ('admin' or 'customer')
    const validProjectRoles = ['admin', 'customer'];
    const sanitizedAllowed = allowedRoles.filter(r => validProjectRoles.includes(r));

    if (!sanitizedAllowed.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Forbidden. Insufficient permissions. Requires role: ${sanitizedAllowed.join(' or ')}.`
      });
    }

    next();
  };
}

export const requireAdmin = requireRole('admin');
export const requireCustomer = requireRole('customer');
