import { Server } from 'socket.io';
import { config } from './env.js';
import { logger } from '../utils/logger.js';

let ioInstance = null;

export function initSocketServer(httpServer) {
  // Localhost origins are only trusted outside production.
  const localDevOrigins = config.nodeEnv === 'production'
    ? []
    : [
        'http://localhost:3000',
        'https://localhost:3000',
        'http://127.0.0.1:3000',
        'https://127.0.0.1:3000'
      ];
  const socketOrigins = [...new Set([...config.allowedOrigins, ...localDevOrigins])];

  ioInstance = new Server(httpServer, {
    cors: {
      origin: socketOrigins,
      methods: ['GET', 'POST'],
      credentials: true
    },
    pingTimeout: 20000,
    pingInterval: 25000
  });

  logger.info('Socket.IO real-time server attached to HTTP listener.');
  return ioInstance;
}

export function getIO() {
  if (!ioInstance) {
    logger.warn('Socket.IO accessed before initialization. Falling back to dummy emitter for tests.');
    return {
      to: () => ({ emit: () => {} }),
      emit: () => {}
    };
  }
  return ioInstance;
}
