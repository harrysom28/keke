import crypto from 'crypto';
import { getRedisClient } from '../config/redis.js';
import logger from './logger.js';
import { ValidationError } from './errors.js';

/**
 * Key for hashing stored codes. Without OTP_SECRET, derive one from JWT_SECRET rather than using a value that is
 * readable in the source: a 6-digit code hashed with a known key can be recovered instantly from Redis.
 */
function resolveOtpSecret() {
  if (process.env.OTP_SECRET) return process.env.OTP_SECRET;
  if (process.env.JWT_SECRET) {
    return crypto.createHmac('sha256', process.env.JWT_SECRET).update('keke:otp-secret').digest('hex');
  }
  if (process.env.NODE_ENV === 'production') {
    logger.error('OTP_SECRET and JWT_SECRET are both unset: OTP codes are hashed with a public default key');
  }
  return 'default-otp-secret';
}
const OTP_SECRET = resolveOtpSecret();
const OTP_EXPIRE_MINUTES = parseInt(process.env.OTP_EXPIRE_MINUTES || '10', 10);
const OTP_REDIS_RL_MAX = parseInt(process.env.OTP_REDIS_RL_MAX || '5', 10);
const OTP_REDIS_RL_WINDOW_SEC = parseInt(process.env.OTP_REDIS_RL_WINDOW_SEC || '600', 10);
const MAX_VERIFY_ATTEMPTS = 5;
/** How long a rider may take to fill in their name after confirming the code. */
const SIGNUP_PROOF_TTL_SEC = parseInt(process.env.SIGNUP_PROOF_TTL_SEC || '3600', 10);
const SIGNUP_PROOF_PURPOSE = 'signup_proof';

function otpDataKey(identifier, purpose) {
  return `otp:data:${purpose}:${identifier}`;
}

/** Attempt counter lives in its own key so it can be INCRemented atomically. */
function otpAttemptsKey(identifier, purpose) {
  return `otp:att:${purpose}:${identifier}`;
}

function otpRlKey(identifier, purpose) {
  return `otp:reqrl:${purpose}:${identifier}`;
}

function hashStoredOtp(identifier, purpose, otp) {
  return crypto.createHmac('sha256', OTP_SECRET).update(`${purpose}:${identifier}:${otp}`).digest('hex');
}

async function ensureRedisForOtp() {
  const client = getRedisClient();
  if (!client) {
    throw new ValidationError(
      'Verification service is temporarily unavailable. Set REDIS_URL (recommended) or REDIS_HOST to a reachable Redis instance.'
    );
  }
  if (!client.isOpen) {
    try {
      await client.connect();
    } catch (err) {
      logger.error(`Redis connect failed for OTP: ${err.message}`);
      throw new ValidationError(
        'Verification service is temporarily unavailable. Please try again in a few minutes.'
      );
    }
  }
  if (!client.isReady) {
    throw new ValidationError(
      'Verification service is temporarily unavailable. Please try again in a few minutes.'
    );
  }
  return client;
}

/**
 * Generate OTP code
 */
export const generateOTP = (length = 6) => {
  const digits = '0123456789';
  let otp = '';
  for (let i = 0; i < length; i++) {
    otp += digits[crypto.randomInt(10)];
  }
  return otp;
};

/**
 * Store OTP in Redis (HMAC hash only + attempt counter). Belt-and-suspenders rate limit per identifier.
 */
export const storeOTP = async (identifier, otp, purpose = 'verification') => {
  const client = await ensureRedisForOtp();
  const id = typeof identifier === 'string' ? identifier.trim().toLowerCase() : String(identifier);
  const rlKey = otpRlKey(id, purpose);
  const attempts = await client.incr(rlKey);
  if (attempts === 1) {
    await client.expire(rlKey, OTP_REDIS_RL_WINDOW_SEC);
  }
  if (attempts > OTP_REDIS_RL_MAX) {
    throw new ValidationError('Too many OTP requests for this number or email. Please try again later.');
  }

  const key = otpDataKey(id, purpose);
  const ttlSec = OTP_EXPIRE_MINUTES * 60;
  const hash = hashStoredOtp(id, purpose, otp);
  const payload = JSON.stringify({ h: hash, a: 0 });

  await client.setEx(key, ttlSec, payload);
  await client.del(otpAttemptsKey(id, purpose));
  logger.info(`OTP stored (hashed) for ${id}, purpose: ${purpose}`);
  return true;
};

/**
 * Verify OTP (timing-safe compare). Deletes the code on success unless `consume` is false.
 * The attempt is counted BEFORE the comparison with an atomic INCR, so parallel guesses cannot share one attempt.
 */
export const verifyOTP = async (identifier, otp, purpose = 'verification', { consume = true } = {}) => {
  const id = typeof identifier === 'string' ? identifier.trim().toLowerCase() : String(identifier);
  const key = otpDataKey(id, purpose);

  try {
    const client = await ensureRedisForOtp();
    const raw = await client.get(key);

    if (!raw) {
      return { valid: false, message: 'OTP not found or expired' };
    }

    let stored;
    try {
      stored = JSON.parse(raw);
    } catch {
      return { valid: false, message: 'OTP not found or expired' };
    }

    const attemptsKey = otpAttemptsKey(id, purpose);
    const attempt = await client.incr(attemptsKey);
    if (attempt === 1) {
      const ttl = await client.ttl(key);
      await client.expire(attemptsKey, ttl > 0 ? ttl : OTP_EXPIRE_MINUTES * 60);
    }
    if (attempt > MAX_VERIFY_ATTEMPTS) {
      await client.del(key);
      return { valid: false, message: 'Too many failed attempts. Request a new OTP' };
    }

    const expectedHex = stored.h;
    if (typeof expectedHex !== 'string' || expectedHex.length < 32) {
      await client.del(key);
      return { valid: false, message: 'OTP not found or expired' };
    }
    const actualHex = hashStoredOtp(id, purpose, otp);
    const a = Buffer.from(actualHex, 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    let match = false;
    if (a.length === b.length && a.length > 0) {
      try {
        match = crypto.timingSafeEqual(a, b);
      } catch {
        match = false;
      }
    }

    if (!match) {
      return {
        valid: false,
        message: 'Invalid OTP',
        attemptsRemaining: Math.max(0, MAX_VERIFY_ATTEMPTS - attempt),
      };
    }

    if (consume) {
      // DEL reports how many keys it removed: of two simultaneous correct submissions only one may win.
      const removed = await client.del(key);
      if (removed !== 1) return { valid: false, message: 'OTP not found or expired' };
      await client.del(attemptsKey);
    }
    return { valid: true, message: 'OTP verified successfully' };
  } catch (err) {
    if (err instanceof ValidationError) {
      return { valid: false, message: err.message };
    }
    logger.error(`Failed to verify OTP: ${err.message}`);
    return { valid: false, message: 'Error verifying OTP' };
  }
};

/**
 * Remember that this user just proved ownership of their phone/email with `otp`. /confirm-otp consumes the code, but
 * the app sends the same code again with /complete-signup, which must be able to check it.
 */
export const storeSignupProof = async (userId, otp) => {
  const client = await ensureRedisForOtp();
  const id = String(userId);
  const payload = JSON.stringify({ h: hashStoredOtp(id, SIGNUP_PROOF_PURPOSE, otp), a: 0 });
  await client.setEx(otpDataKey(id, SIGNUP_PROOF_PURPOSE), SIGNUP_PROOF_TTL_SEC, payload);
  await client.del(otpAttemptsKey(id, SIGNUP_PROOF_PURPOSE));
};

/** Check the proof without using it up, so a failed save (e.g. email already taken) can be retried. */
export const verifySignupProof = (userId, otp) =>
  verifyOTP(String(userId), otp, SIGNUP_PROOF_PURPOSE, { consume: false });

export const clearSignupProof = (userId) => deleteOTP(String(userId), SIGNUP_PROOF_PURPOSE);

/**
 * Check if OTP exists (for resend logic)
 */
export const checkOTPExists = async (identifier, purpose = 'verification') => {
  const id = typeof identifier === 'string' ? identifier.trim().toLowerCase() : String(identifier);
  const key = otpDataKey(id, purpose);
  try {
    const client = getRedisClient();
    if (!client?.isOpen) {
      return false;
    }
    const v = await client.get(key);
    return !!v;
  } catch {
    return false;
  }
};

/**
 * True if a verification OTP was stored recently (based on Redis TTL), to avoid
 * double-submit / duplicate API calls issuing a second code and invalidating the first.
 */
export const wasOtpIssuedRecently = async (
  identifier,
  purpose = 'verification',
  recentSeconds = parseInt(process.env.OTP_ISSUE_COOLDOWN_SEC || '75', 10)
) => {
  const id = typeof identifier === 'string' ? identifier.trim().toLowerCase() : String(identifier);
  const key = otpDataKey(id, purpose);
  try {
    const client = getRedisClient();
    if (!client?.isOpen) {
      return false;
    }
    const ttl = await client.ttl(key);
    if (ttl <= 0) {
      return false;
    }
    const maxTtl = OTP_EXPIRE_MINUTES * 60;
    const ageSeconds = maxTtl - ttl;
    return ageSeconds < recentSeconds;
  } catch {
    return false;
  }
};

/**
 * Delete OTP
 */
export const deleteOTP = async (identifier, purpose = 'verification') => {
  const id = typeof identifier === 'string' ? identifier.trim().toLowerCase() : String(identifier);
  const key = otpDataKey(id, purpose);
  try {
    const client = getRedisClient();
    if (client?.isOpen) {
      await client.del(key);
      await client.del(otpAttemptsKey(id, purpose));
    }
  } catch (err) {
    logger.warn(`deleteOTP: ${err.message}`);
  }
};

export const generateOTPHash = (otp) => {
  const hash = crypto.createHmac('sha256', OTP_SECRET).update(otp).digest('hex');
  return hash;
};

export const verifyOTPHash = (otp, hash) => {
  const computedHash = generateOTPHash(otp);
  const a = Buffer.from(computedHash, 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
