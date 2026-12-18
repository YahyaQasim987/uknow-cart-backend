import jwt from 'jsonwebtoken';
import { SOCKET_EVENTS } from './events.js';
import { PresenceService } from '../services/presence.service.js';
import { logger } from '../utils/logger.js';
import { config } from '../config/env.js';
import { pool } from '../config/db.js';

async function loadLiveUser(userId) {
  const [rows] = await pool.query('SELECT role, status FROM users WHERE id = ? LIMIT 1', [userId]);
  return rows[0] || null;
}

export function setupSocketGateway(io) {
  // Optional auth middleware for socket connections.
  // A token is trusted only after the live database status is confirmed;
  // failures fall back to a public guest socket (fail closed).
  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (!token) return next();

    let decoded;
    try {
      decoded = jwt.verify(token, config.jwt.secret);
    } catch (err) {
      // Allow unauthenticated connection for public guest shoppers
      return next();
    }

    if (!decoded?.id || decoded.status === 'suspended') {
      return next();
    }

    try {
      const live = await loadLiveUser(decoded.id);
      if (!live || live.status === 'suspended') {
        return next();
      }
      socket.user = {
        ...decoded,
        role: live.role || decoded.role,
        status: live.status || 'active'
      };
    } catch (dbErr) {
      // Never grant an authenticated socket identity when the DB is unavailable.
      logger.warn(`Socket ${socket.id} auth status check failed: ${dbErr.message}`);
      return next();
    }
    next();
  });

  io.on('connection', (socket) => {
    logger.info(`Socket connected: ${socket.id} (user: ${socket.user?.id || 'guest'})`);

    const deny = (callback, message) => {
      if (typeof callback === 'function') callback({ success: false, message });
    };

    // Auto-join user-specific room and admin room if authorized
    if (socket.user?.id) {
      socket.join(`user:${socket.user.id}`);
      if (socket.user.role === 'admin') {
        socket.join('admin');
        socket.join(`admin:${socket.user.id}`);
        logger.info(`Socket ${socket.id} joined admin room.`);
      }
    }

    // Secure channel join with strict room authorization (Fix 11)
    socket.on('join', async (room, optionsOrCallback, callbackArgument) => {
      const options = typeof optionsOrCallback === 'object' && optionsOrCallback !== null
        ? optionsOrCallback
        : {};
      const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : callbackArgument;
      if (typeof room !== 'string' || room.length > 100) {
        deny(callback, 'Invalid room identifier.');
        return;
      }

      const isAdminRoom = room === 'admin' || room.startsWith('admin:');
      const isUserRoom = room.startsWith('user:');
      const isOrderRoom = room.startsWith('order:');

      if (!isAdminRoom && !isUserRoom && !isOrderRoom) {
        deny(callback, 'Forbidden. Unknown room.');
        return;
      }

      // Re-check the live account status on every secure room join so a
      // suspension or role change applies to already connected sockets too.
      if (socket.user?.id) {
        try {
          const live = await loadLiveUser(socket.user.id);
          if (!live || live.status === 'suspended') {
            for (const joinedRoom of socket.rooms) {
              if (joinedRoom !== socket.id) socket.leave(joinedRoom);
            }
            socket.user = undefined;
            logger.warn(`Socket ${socket.id} lost access after live status check.`);
            deny(callback, live ? 'Account is suspended.' : 'Account is no longer active.');
            return;
          }
          socket.user.role = live.role || socket.user.role;
          socket.user.status = live.status || 'active';
        } catch (dbErr) {
          logger.warn(`Socket ${socket.id} live status check failed: ${dbErr.message}`);
          deny(callback, 'Unable to verify account status right now. Please try again.');
          return;
        }
      }

      // 1. Authorize Admin Room (Strictly only 'admin' role)
      if (isAdminRoom) {
        if (socket.user?.role !== 'admin') {
          logger.warn(`Unauthorized attempt by socket ${socket.id} to join room "${room}"`);
          deny(callback, 'Forbidden. Admin role required.');
          return;
        }
        if (room.startsWith('admin:') && room !== `admin:${socket.user.id}`) {
          deny(callback, 'Forbidden. You may only join your own merchant room.');
          return;
        }
      }

      // 2. Authorize personal user room (strictly the socket's own room)
      if (isUserRoom) {
        if (!socket.user?.id || room !== `user:${socket.user.id}`) {
          logger.warn(`Unauthorized attempt by socket ${socket.id} to join room "${room}"`);
          deny(callback, 'Forbidden. You may only join your own user room.');
          return;
        }
      }

      // 3. Authorize Order Room ("order:AUK-123456-789")
      if (isOrderRoom) {
        const orderId = room.slice('order:'.length).trim();
        if (!orderId) {
          deny(callback, 'Invalid order identifier.');
          return;
        }
        const isAdmin = socket.user?.role === 'admin';

        if (!isAdmin) {
          try {
            const [rows] = await pool.query('SELECT user_id, customer_id, guest_access_token FROM `orders` WHERE id = ?', [orderId]);
            if (rows.length === 0) {
              deny(callback, 'Order not found.');
              return;
            }

            const order = rows[0];
            const guestToken = options.guestToken || socket.handshake.auth?.guestToken || socket.handshake.query?.guestToken;

            const orderOwnerId = order.customer_id || order.user_id;
            const isOwner = Boolean(socket.user?.id && orderOwnerId && socket.user.id === orderOwnerId);
            const isValidGuest = !orderOwnerId &&
              typeof guestToken === 'string' &&
              guestToken.length > 0 &&
              guestToken === order.guest_access_token;

            if (!isOwner && !isValidGuest) {
              logger.warn(`Unauthorized attempt to join order room "${room}" by socket ${socket.id}`);
              deny(callback, 'Forbidden. Order ownership required.');
              return;
            }
          } catch (dbErr) {
            // Fail closed: never allow a room when ownership cannot be verified.
            logger.warn(`Order room authorization failed for socket ${socket.id}: ${dbErr.message}`);
            deny(callback, 'Unable to verify order access right now. Please try again.');
            return;
          }
        }
      }

      socket.join(room);
      logger.debug(`Socket ${socket.id} authorized and joined room: ${room}`);
      if (typeof callback === 'function') callback({ success: true, room });
    });

    socket.on('leave', (room) => {
      if (typeof room === 'string') {
        socket.leave(room);
        logger.debug(`Socket ${socket.id} left room: ${room}`);
      }
    });

    // Shopper presence registration (Deduplicated multi-tab)
    socket.on(SOCKET_EVENTS.PRESENCE_JOIN, (payload = {}) => {
      const { visitorId, tabId, isVisible = true, userId = null } = payload;
      const count = PresenceService.registerTab(
        visitorId,
        tabId,
        socket.id,
        isVisible,
        socket.user?.id || userId
      );
      socket.emit(SOCKET_EVENTS.PRESENCE_COUNT, {
        activeShoppers: count,
        timestamp: new Date().toISOString()
      });
    });

    // Visibility toggle (tab switched or minimized)
    socket.on(SOCKET_EVENTS.PRESENCE_VISIBILITY, (payload = {}) => {
      const { visitorId, tabId, isVisible } = payload;
      PresenceService.updateTabVisibility(visitorId, tabId, isVisible);
    });

    // Explicit tab close
    socket.on(SOCKET_EVENTS.PRESENCE_LEAVE, (payload = {}) => {
      const { visitorId, tabId } = payload;
      PresenceService.removeTab(visitorId, tabId);
    });

    // Query active count directly
    socket.on('presence:get_count', () => {
      socket.emit(SOCKET_EVENTS.PRESENCE_COUNT, {
        activeShoppers: PresenceService.getActiveCount(),
        timestamp: new Date().toISOString()
      });
    });

    // Disconnect cleanup
    socket.on('disconnect', (reason) => {
      logger.info(`Socket disconnected: ${socket.id} (${reason})`);
      PresenceService.removeSocket(socket.id);
    });
  });
}
