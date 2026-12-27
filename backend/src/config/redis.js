import redis from 'redis';
import logger from '../utils/logger.js';

let client = null;

/** True when REDIS_URL or REDIS_HOST is set (used at startup and by getRedisClient). */
export function isRedisConfigured() {
  const url = typeof process.env.REDIS_URL === 'string' && process.env.REDIS_URL.trim() !== '';
  const host = typeof process.env.REDIS_HOST === 'string' && process.env.REDIS_HOST.trim() !== '';
  return url || host;
}

const socketOpts = {
  connectTimeout: 5000,
  // Keep trying. Giving up would leave the API without Redis until someone restarts it.
  reconnectStrategy: (retries) => Math.min((retries + 1) * 100, 3000),
};

/** Longest a request waits for Redis before carrying on without it. */
export const REDIS_TIMEOUT_MS = parseInt(process.env.REDIS_TIMEOUT_MS || '1000', 10);

/** Reject when Redis accepts a command but never answers (for example a dropped network link). */
export function withRedisTimeout(promise, ms = REDIS_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Redis did not answer in ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Create Redis client (does not connect — call ensureRedisConnected from server startup).
 * Prefer REDIS_URL (managed Redis providers) over REDIS_HOST/PORT.
 */
export const createRedisClient = () => {
  if (client) {
    return client;
  }

  if (!isRedisConfigured()) {
    logger.info('Redis not configured, continuing without cache...');
    return null;
  }

  const redisUrl = typeof process.env.REDIS_URL === 'string' ? process.env.REDIS_URL.trim() : '';

  const redisConfig = {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
  };

  const password = process.env.REDIS_PASSWORD;
  const usePassword =
    password &&
    typeof password === 'string' &&
    password.trim() !== '' &&
    password.toLowerCase() !== 'null';

  if (process.env.NODE_ENV === 'production' && !redisUrl && redisConfig.host === 'localhost') {
    logger.warn(
      'REDIS_HOST is localhost in production — OTP will fail. Set REDIS_URL from your managed Redis provider or the private Redis hostname.'
    );
  }

  try {
    let clientOptions;
    if (redisUrl) {
      clientOptions = { url: redisUrl, socket: socketOpts };
    } else {
      clientOptions = {
        socket: {
          ...socketOpts,
          host: redisConfig.host,
          port: redisConfig.port,
        },
      };
      if (usePassword) {
        clientOptions.password = password;
      }
    }
    // Without this, commands sent while Redis is down wait for it to come back, and so does every API request.
    clientOptions.disableOfflineQueue = true;
    client = redis.createClient(clientOptions);

    client.on('connect', () => {
      logger.info('Redis client connected');
    });

    client.on('error', (err) => {
      logger.error(`Redis client error: ${err.message}`);
    });

    client.on('end', () => {
      logger.warn('Redis client connection ended');
    });
  } catch (error) {
    logger.error(`Redis client creation error: ${error.message}`);
    client = null;
  }

  return client;
};

/**
 * Connect Redis when REDIS_HOST is set. Call from server startup before accepting traffic.
 * @returns {Promise<boolean>}
 */
export async function ensureRedisConnected() {
  if (process.env.NODE_ENV === 'test') {
    return false;
  }
  if (!isRedisConfigured()) {
    return false;
  }
  const c = createRedisClient();
  if (!c) {
    return false;
  }
  try {
    if (!c.isOpen) {
      // Start without Redis if it is slow to answer. The client keeps connecting in the background.
      await withRedisTimeout(c.connect(), 8000);
    }
    logger.info('Redis ready');
    return true;
  } catch (err) {
    logger.warn(`Redis connection failed: ${err.message}`);
    return false;
  }
}

/**
 * Raw Redis client for GEO, rate-limit sendCommand, OTP keys, etc.
 * May be non-open until ensureRedisConnected() resolves.
 */
export const getRedisClient = () => {
  if (!client && isRedisConfigured()) {
    createRedisClient();
  }
  return client;
};

/**
 * Close Redis connection
 */
export const closeRedisConnection = async () => {
  if (client) {
    const closing = client;
    client = null;
    await (closing.isReady ? closing.quit() : closing.disconnect()).catch(() => {});
    logger.info('Redis connection closed');
  }
};

/**
 * Cache helper functions
 */
export const cache = {
  get: async (key) => {
    try {
      const redisClient = getRedisClient();
      if (!redisClient || !redisClient.isOpen) {
        return null;
      }
      const value = await redisClient.get(key);
      return value ? JSON.parse(value) : null;
    } catch (error) {
      logger.error(`Cache get error: ${error.message}`);
      return null;
    }
  },

  set: async (key, value, expirationInSeconds = 3600) => {
    try {
      const redisClient = getRedisClient();
      if (!redisClient || !redisClient.isOpen) {
        return false;
      }
      await redisClient.setEx(key, expirationInSeconds, JSON.stringify(value));
      return true;
    } catch (error) {
      logger.error(`Cache set error: ${error.message}`);
      return false;
    }
  },

  del: async (key) => {
    try {
      const redisClient = getRedisClient();
      if (!redisClient || !redisClient.isOpen) {
        return false;
      }
      await redisClient.del(key);
      return true;
    } catch (error) {
      logger.error(`Cache delete error: ${error.message}`);
      return false;
    }
  },

  clearPattern: async (pattern) => {
    try {
      const redisClient = getRedisClient();
      if (!redisClient || !redisClient.isOpen) {
        return false;
      }
      const keys = [];
      for await (const key of redisClient.scanIterator({ MATCH: pattern, COUNT: 100 })) {
        keys.push(key);
      }
      if (keys.length > 0) await redisClient.del(keys);
      return true;
    } catch (error) {
      logger.error(`Cache clear pattern error: ${error.message}`);
      return false;
    }
  },
};

export default getRedisClient;
