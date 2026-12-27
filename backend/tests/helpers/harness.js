/**
 * Boots the real server (src/server.js) in this process against throwaway MongoDB and Redis instances.
 *
 * Safety: production can never be reached from here.
 *  - every variable named in backend/.env is blanked before any app code loads (dotenv does not override them)
 *  - MongoDB and Redis are started by this file on random local ports
 *  - all axios traffic goes to `outbound`, which answers from stubs and refuses anything unknown
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import crypto from 'node:crypto';

const onPath = (bin) => {
  try {
    return execFileSync('which', [bin], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
};

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, label, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

export const PAYSTACK_KEY = 'sk_test_harness';

/** Outside world. `sms` and `refunds` record what the app tried to do; `charges` is what Paystack "knows". */
export const outbound = { sms: [], refunds: [], charges: new Map(), smsFails: false };

function answer({ url, method, data }) {
  const body = typeof data === 'string' ? JSON.parse(data || '{}') : data || {};
  if (url.includes('/api/sms/send')) {
    outbound.sms.push({ to: body.to, text: body.sms });
    return outbound.smsFails ? { code: 'error', message: 'rejected' } : { code: 'ok', message_id: `m${Date.now()}` };
  }
  if (url.includes('api.paystack.co/refund')) {
    outbound.refunds.push(body);
    return { status: true, data: {} };
  }
  const verify = url.match(/api\.paystack\.co\/transaction\/verify\/(.+)$/);
  if (verify) {
    const charge = outbound.charges.get(decodeURIComponent(verify[1]));
    if (charge) return { status: true, data: { status: 'success', ...charge } };
  }
  throw new Error(`test blocked outbound ${method} ${url}`);
}

export async function boot() {
  const envFile = new URL('../../.env', import.meta.url);
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split('\n')) {
      const key = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
      if (key) process.env[key] = '';
    }
  }

  const mongod = onPath('mongod');
  if (!mongod) throw new Error('mongod is required to run these tests');
  const mongoPort = await freePort();
  const dbPath = mkdtempSync(join(tmpdir(), 'keke-test-db-'));
  // A replica set, so the Mongo transactions in the payment code really run.
  const mongo = spawn(mongod, ['--port', String(mongoPort), '--bind_ip', '127.0.0.1', '--dbpath', dbPath, '--replSet', 'rs0'], {
    stdio: 'ignore',
  });
  // Also when setup or a test fails, so no database is left running.
  process.on('exit', () => mongo.kill('SIGKILL'));
  const { MongoClient } = await import('mongodb');
  const admin = new MongoClient(`mongodb://127.0.0.1:${mongoPort}/?directConnection=true`, { serverSelectionTimeoutMS: 20000 });
  await admin.connect();
  await admin.db('admin').command({
    replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: `127.0.0.1:${mongoPort}` }] },
  });
  await until(async () => (await admin.db('admin').command({ hello: 1 })).isWritablePrimary, 'mongo primary');
  await admin.close();

  const redisBin = onPath('redis-server');
  if (!redisBin) throw new Error('redis-server is required to run these tests');
  const redisPort = await freePort();
  const redis = spawn(redisBin, ['--port', String(redisPort), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], {
    stdio: 'ignore',
  });
  process.on('exit', () => redis.kill('SIGKILL'));

  const port = await freePort();
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PORT: String(port),
    MONGODB_URI: `mongodb://127.0.0.1:${mongoPort}/keke_test?replicaSet=rs0`,
    REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    JWT_SECRET: 'test-secret',
    JWT_REFRESH_SECRET: 'test-refresh-secret',
    JWT_EXPIRE: '1h',
    JWT_REFRESH_EXPIRE: '7d',
    PAYSTACK_SECRET_KEY: PAYSTACK_KEY,
    TERMII_API_KEY: 'test',
    UPLOAD_PROVIDER: 'local',
    SKIP_RATE_LIMIT: 'true',
    LOG_LEVEL: 'error',
  });

  const { default: axios } = await import('axios');
  axios.defaults.adapter = async (config) => ({
    data: answer(config),
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  });

  const { default: logger } = await import('../../src/utils/logger.js');
  logger.level = process.env.TEST_LOG || 'silent';
  logger.silent = !process.env.TEST_LOG;

  const { default: mongoose } = await import('mongoose');
  await import('../../src/server.js');
  const base = `http://127.0.0.1:${port}`;
  await until(() => fetch(base).then((r) => r.ok, () => false), 'server');
  if (!/^127\.0\.0\.1$/.test(mongoose.connection.host) || mongoose.connection.name !== 'keke_test') {
    throw new Error('refusing to run: not connected to the throwaway database');
  }

  const load = async (name) => (await import(`../../src/models/${name}.js`)).default;
  const names = ['User', 'Driver', 'Ride', 'Payment', 'UserWallet', 'UserWalletTransaction', 'DriverWallet', 'Transaction', 'PaystackWebhookEvent', 'PaystackUnmatchedEvent', 'WalletFundingTransaction', 'UserSession'];
  const models = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await load(n)])));
  // User declares a few indexes twice, which rejects init() although the indexes it needs do get built.
  await Promise.all(Object.values(models).map((m) => m.init().catch(() => {})));
  const { generateTokenPair } = await import('../../src/utils/jwt.js');
  const { getRedisClient } = await import('../../src/config/redis.js');

  let seq = 0;
  const oid = () => new mongoose.Types.ObjectId();

  const makeUser = async (extra = {}) => {
    seq += 1;
    const user = await models.User.create({
      name: `Person ${seq}`,
      phone: `+23480${String(10000000 + seq)}`,
      role: 'passenger',
      isVerified: true,
      isRegCompleted: true,
      ...extra,
    });
    return { user, id: user._id, token: generateTokenPair({ id: user._id, role: user.role }).token };
  };

  const makeDriver = async (balance = 0) => {
    const account = await makeUser({ role: 'driver' });
    const { _id } = await models.Driver.create({
      user: account.id,
      licenseNumber: `LIC${seq}`,
      licenseExpiry: new Date(Date.now() + 1e10),
      vehicleDetails: { vehicleType: oid(), make: 'Bajaj', model: 'RE', year: 2022, color: 'Yellow', plateNumber: `PLT${seq}` },
      verificationStatus: 'approved',
    });
    await models.DriverWallet.create({ driverId: _id, availableBalance: balance });
    return { ...account, driverId: _id };
  };

  const makeRide = (rider, driver, extra = {}) =>
    models.Ride.create({
      rider: rider.id,
      driver: driver?.driverId || null,
      vehicleType: oid(),
      pickupLocation: { type: 'Point', coordinates: [7.5, 6.4], address: 'Pickup Street' },
      dropoffLocation: { type: 'Point', coordinates: [7.6, 6.5], address: 'Dropoff Street' },
      status: 'completed',
      paymentMethod: 'cash',
      fare: { totalFare: 1000, riderChargeTotal: 1000 },
      ...extra,
    });

  const setWallet = (person, availableBalance, heldBalance = 0) =>
    models.UserWallet.findOneAndUpdate(
      { userId: person.id },
      { $set: { availableBalance, heldBalance, userType: 'rider' } },
      { upsert: true, new: true }
    );
  const walletOf = async (person) => (await models.UserWallet.findOne({ userId: person.id }).lean())?.availableBalance ?? 0;
  const driverWalletOf = (driver) => models.DriverWallet.findOne({ driverId: driver.driverId }).lean();

  /** @returns {Promise<{status:number, body:any}>} */
  const api = async (method, path, { as, body, headers = {}, raw } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(raw || body ? { 'Content-Type': 'application/json' } : {}),
        ...(as ? { Authorization: `Bearer ${as.token}` } : {}),
        ...headers,
      },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const text = await res.text();
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: parsed };
  };

  const webhook = (event, signature) => {
    const raw = JSON.stringify(event);
    return api('POST', '/api/payment/paystack/webhook', {
      raw,
      headers: {
        'x-paystack-signature': signature ?? crypto.createHmac('sha512', PAYSTACK_KEY).update(raw).digest('hex'),
      },
    });
  };

  const stop = async () => {
    await mongoose.disconnect().catch(() => {});
    redis.kill();
    mongo.kill('SIGKILL');
    await sleep(200);
    rmSync(dbPath, { recursive: true, force: true });
  };

  return { base, api, webhook, models, mongoose, redis: getRedisClient(), makeUser, makeDriver, makeRide, setWallet, walletOf, driverWalletOf, stop, oid };
}
