import crypto from 'crypto';
import rateLimit, { MemoryStore } from 'express-rate-limit';
import RedisStore from 'rate-limit-redis';
import logger from '../utils/logger.js';
import { getRedisClient, isRedisConfigured, withRedisTimeout } from '../config/redis.js';
import { normalizePhone } from '../utils/phone.js';

const windowMs = parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000', 10);
/** Mobile apps poll several endpoints; default 100/15min per IP was too easy to hit from one driver session. */
const maxRequests = parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '1000', 10);

let lastFallbackLogAt = 0;

/**
 * Counts in Redis, so all server copies share one limit. While Redis is unreachable it counts in this process's memory
 * instead. Every request passes a limiter, so an error here would take the whole API down with Redis.
 */
export class ResilientRateLimitStore {
  constructor(prefix, getClient = getRedisClient) {
    this.prefix = prefix;
    this.getClient = getClient;
    this.memory = new MemoryStore();
    this.redis = null;
  }

  init(options) {
    this.options = options;
    this.memory.init(options);
  }

  redisStore() {
    if (!this.redis) {
      const store = new RedisStore({
        sendCommand: (...args) => withRedisTimeout(this.getClient().sendCommand(args)),
        prefix: this.prefix,
      });
      // Loaded up front by the library and reloaded on use; a failure here must not be an unhandled rejection.
      store.incrementScriptSha.catch(() => {});
      store.getScriptSha.catch(() => {});
      store.init(this.options);
      this.redis = store;
    }
    return this.redis;
  }

  async run(method, key) {
    if (this.getClient()?.isReady) {
      try {
        return await this.redisStore()[method](key);
      } catch (err) {
        if (Date.now() - lastFallbackLogAt > 60_000) {
          lastFallbackLogAt = Date.now();
          logger.warn(`Rate limiting in memory, Redis failed: ${err.message}`);
        }
      }
    }
    return this.memory[method](key);
  }

  increment(key) {
    return this.run('increment', key);
  }

  decrement(key) {
    return this.run('decrement', key);
  }

  resetKey(key) {
    return this.run('resetKey', key);
  }
}

function makeRedisStore(prefix) {
  if (process.env.NODE_ENV === 'test' || !isRedisConfigured()) {
    return undefined;
  }
  return new ResilientRateLimitStore(prefix);
}

/** Authenticated requests get a per-user bucket; unauthenticated stay IP-keyed. */
export function userOrIpKey(req) {
  const userId = req.user?._id?.toString() || req.user?.id;
  if (userId) return `user:${userId}`;
  return `ip:${req.ip}`;
}

/**
 * Bucket by the identity the route will actually look up. Reading any other body field would let a caller add a
 * random extra field to every request and get a fresh bucket each time. Phone shapes (0803…, 234803…, +234 803…) are
 * one account, so they share one bucket.
 */
export function otpRateLimitKey(req) {
  const body = req.body || {};
  const isEmailRoute = /\/email\/(login|register)\b/.test(req.originalUrl || req.url || '');
  const raw = isEmailRoute
    ? body.email
    : body.email_phone_number || body.emailPhoneNumber || body.phone || body.email;
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value) {
    return `otp:${value.includes('@') ? value : normalizePhone(value) || value}`;
  }
  return req.ip || 'unknown';
}

/**
 * Refresh is keyed by the token itself. Many riders share one carrier IP, so an IP bucket signs out honest users.
 * Guessing tokens is not a concern (they are signed), and the general per-IP limiter still applies.
 */
export function refreshRateLimitKey(req) {
  const token = req.body?.refresh_token;
  if (typeof token === 'string' && token) {
    return `rt:${crypto.createHash('sha256').update(token).digest('hex')}`;
  }
  return `ip:${req.ip}`;
}

/** Populated by initRateLimiters() — must run before importing route modules. */
export const limiters = {};

/**
 * Build rate limiters after Redis connectivity is known (see server.js).
 */
export function initRateLimiters() {
  if (limiters.apiLimiter) {
    return;
  }

  limiters.apiLimiter = rateLimit({
    windowMs,
    max: process.env.NODE_ENV === 'production' ? maxRequests : 10000,
    store: makeRedisStore('rl:api:'),
    keyGenerator: userOrIpKey,

    skip: (req) => {
      if (process.env.NODE_ENV === 'test') {
        return true;
      }

      if (process.env.NODE_ENV !== 'production' && process.env.SKIP_RATE_LIMIT === 'true') {
        const clientIp = req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress;
        const isLocal =
          clientIp === '::1' ||
          clientIp === '127.0.0.1' ||
          clientIp === '::ffff:127.0.0.1' ||
          clientIp?.includes('10.0.2.2') ||
          clientIp?.includes('localhost') ||
          clientIp?.startsWith('192.168.') ||
          clientIp?.startsWith('172.') ||
          clientIp?.startsWith('10.');

        if (isLocal) {
          return true;
        }
      }

      // Skip rate limiting for authenticated admin users
      if (req.user?.role === 'admin') return true;

      // Skip for authenticated users on polling endpoints
      // (notifications, health, earnings - high-frequency but legitimate)
      const pollingPaths = [
        '/api/notifications/unread-count',
        '/api/driver/earnings',
        '/api/auth/user/me',
        '/api/health',
        '/api/config/public',
        '/api/driver/home',
        // Location PATCH has its own limiter (see locationUpdateLimiter); exclude from global bucket.
        '/api/update/locations/drivers-passengers',
      ];
      const requestUrl = req.originalUrl || req.url || '';
      if (req.user && pollingPaths.some((p) => requestUrl.includes(p))) {
        return true;
      }

      return false;
    },

    message: {
      status: 'error',
      message: 'Too many requests from this IP, please try again later.',
    },
    standardHeaders: true,
    legacyHeaders: false,

    handler: (req, res) => {
      logger.warn(`Rate limit exceeded for IP: ${req.ip}`);
      res.status(429).json({
        status: 'error',
        message: 'Too many requests from this IP, please try again later.',
      });
    },
  });

  limiters.adminLimiter = rateLimit({
    windowMs,
    max: process.env.NODE_ENV === 'production' ? 2000 : 10000,
    store: makeRedisStore('rl:admin:'),

    skip: (req) => {
      if (process.env.NODE_ENV === 'test') {
        return true;
      }

      if (process.env.NODE_ENV !== 'production' && process.env.SKIP_RATE_LIMIT === 'true') {
        const clientIp = req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress;
        const isLocal =
          clientIp === '::1' ||
          clientIp === '127.0.0.1' ||
          clientIp === '::ffff:127.0.0.1' ||
          clientIp?.includes('10.0.2.2') ||
          clientIp?.includes('localhost') ||
          clientIp?.startsWith('192.168.') ||
          clientIp?.startsWith('172.') ||
          clientIp?.startsWith('10.');

        if (isLocal) {
          return true;
        }
      }
      return false;
    },

    message: {
      status: 'error',
      message: 'Too many admin requests, please try again later.',
    },
    standardHeaders: true,
    legacyHeaders: false,

    handler: (req, res) => {
      logger.warn(`Admin rate limit exceeded for IP: ${req.ip}`);
      res.status(429).json({
        status: 'error',
        message: 'Too many admin requests, please try again later.',
      });
    },
  });

  const authRateLimitMax = parseInt(
    process.env.AUTH_RATE_LIMIT_MAX ||
      (process.env.NODE_ENV === 'production' ? '30' : '1000'),
    10
  );
  limiters.authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: authRateLimitMax,
    store: makeRedisStore('rl:auth:'),
    // Same identity key as otpLimiter: phone or email first, IP only when neither is present.
    keyGenerator: otpRateLimitKey,
    message: {
      status: 'error',
      message: 'Too many authentication attempts, please try again later.',
    },
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,

    skip: (req) => {
      return process.env.NODE_ENV !== 'production' && process.env.SKIP_RATE_LIMIT === 'true';
    },
  });
  logger.info(
    `Auth rate limit: ${authRateLimitMax} failed attempts / 15 min, keyed by phone or email`
  );

  limiters.otpLimiter = rateLimit({
    windowMs: parseInt(process.env.OTP_RATE_LIMIT_WINDOW_MS || '900000', 10),
    max: parseInt(
      process.env.OTP_RATE_LIMIT_MAX || (process.env.NODE_ENV === 'development' ? '10' : '5'),
      10
    ),
    store: makeRedisStore('rl:otp:'),
    keyGenerator: otpRateLimitKey,
    message: {
      status: 'error',
      message: 'Too many OTP requests, please try again later.',
    },
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => {
      return process.env.NODE_ENV === 'test';
    },
    handler: (req, res) => {
      const resetTime = new Date(Date.now() + parseInt(process.env.OTP_RATE_LIMIT_WINDOW_MS || '900000', 10));
      res.status(429).json({
        status: 'error',
        message: 'Too many OTP requests, please try again later.',
        retryAfter: Math.ceil(parseInt(process.env.OTP_RATE_LIMIT_WINDOW_MS || '900000', 10) / 1000),
        retryAfterDate: resetTime.toISOString(),
      });
    },
  });

  /** Verify attempts (confirm / login-with-otp): separate bucket so SMS resends do not exhaust verify budget. */
  limiters.otpVerifyLimiter = rateLimit({
    windowMs: parseInt(process.env.OTP_VERIFY_RATE_LIMIT_WINDOW_MS || '900000', 10),
    max: parseInt(process.env.OTP_VERIFY_RATE_LIMIT_MAX || '40', 10),
    store: makeRedisStore('rl:otpverify:'),
    keyGenerator: otpRateLimitKey,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => {
      return process.env.NODE_ENV === 'test';
    },
    message: {
      status: 'error',
      message: 'Too many verification attempts, please try again later.',
    },
    handler: (req, res) => {
      const windowMs = parseInt(process.env.OTP_VERIFY_RATE_LIMIT_WINDOW_MS || '900000', 10);
      res.status(429).json({
        status: 'error',
        message: 'Too many verification attempts, please try again later.',
        retryAfter: Math.ceil(windowMs / 1000),
      });
    },
  });

  limiters.passwordResetLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 3,
    store: makeRedisStore('rl:pwdreset:'),
    message: {
      status: 'error',
      message: 'Too many password reset attempts, please try again later.',
    },
    standardHeaders: true,
    legacyHeaders: false,
  });

  limiters.refreshTokenLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 30 : 200,
    store: makeRedisStore('rl:refresh:'),
    keyGenerator: refreshRateLimitKey,
    message: {
      status: 'error',
      message: 'Too many token refresh attempts, please try again later.',
    },
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => process.env.NODE_ENV === 'test',
  });

  limiters.adminLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 5 : 50,
    store: makeRedisStore('rl:adminlogin:'),
    message: {
      status: 'error',
      message: 'Too many admin login attempts, please try again later.',
    },
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    skip: (req) => process.env.NODE_ENV === 'test',
  });

  limiters.rideCreationLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 3 : 20,
    store: makeRedisStore('rl:ridecreate:'),
    message: { status: 'error', message: 'Too many booking attempts. Please wait.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.user?._id?.toString() || req.ip || 'anon',
    skip: (req) => process.env.NODE_ENV === 'test',
  });

  limiters.walletOpsLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 10 : 60,
    store: makeRedisStore('rl:wallet:'),
    message: { status: 'error', message: 'Too many wallet requests. Please wait.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.user?._id?.toString() || req.ip || 'anon',
    skip: (req) => process.env.NODE_ENV === 'test',
  });

  limiters.supportTicketsLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 5 : 20,
    store: makeRedisStore('rl:support:'),
    message: { status: 'error', message: 'Too many support requests. Please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.user?._id?.toString() || req.ip || 'anon',
    skip: (req) => process.env.NODE_ENV === 'test',
  });

  limiters.bankResolveLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 25 : 100,
    store: makeRedisStore('rl:bankresolve:'),
    message: { status: 'error', message: 'Too many account lookups. Please wait a moment.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.user?._id?.toString() || req.ip || 'anon',
    skip: (req) => process.env.NODE_ENV === 'test',
  });

  /** Driver/rider GPS PATCH — high-frequency but legitimate; separate from global api bucket. */
  limiters.locationUpdateLimiter = rateLimit({
    windowMs,
    max: parseInt(process.env.LOCATION_UPDATE_RATE_LIMIT_MAX || '500', 10),
    store: makeRedisStore('rl:location:'),
    keyGenerator: userOrIpKey,
    message: {
      status: 'error',
      message: 'Too many location updates, please try again later.',
    },
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => process.env.NODE_ENV === 'test',
    handler: (req, res) => {
      logger.warn(`Location update rate limit exceeded for ${userOrIpKey(req)}`);
      res.status(429).json({
        status: 'error',
        message: 'Too many location updates, please try again later.',
      });
    },
  });
}
