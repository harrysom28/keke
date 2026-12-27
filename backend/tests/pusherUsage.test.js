import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

// A stand-in for Pusher's HTTP API. Every POST to /events is one message on the daily quota.
const messages = [];
let connected = [];
let lookupStatus = 200;
let fake;
let service;

const settle = () => new Promise((r) => setTimeout(r, 300));
const tick = async () => {
  messages.length = 0;
  service.startOnlineTimeBroadcast();
  await settle();
  clearInterval(service._onlineTimeInterval);
  clearInterval(service._onlineTimePusherInterval);
  return messages.map((m) => m.channels?.[0] ?? m.channel);
};

before(async () => {
  fake = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.method === 'POST') {
        messages.push(JSON.parse(raw));
        return res.end('{}');
      }
      res.statusCode = lookupStatus;
      res.end(JSON.stringify({ channels: Object.fromEntries(connected.map((c) => [c, {}])) }));
    });
  });
  await new Promise((r) => { fake.listen(0, '127.0.0.1', r); });
  Object.assign(process.env, {
    NODE_ENV: 'test', PUSHER_APP_ID: '1', PUSHER_KEY: 'k', PUSHER_APP_KEY: 'k', PUSHER_SECRET: 's', PUSHER_APP_SECRET: 's',
    PUSHER_SCHEME: 'http', PUSHER_HOST: '127.0.0.1', PUSHER_PORT: String(fake.address().port),
  });
  const { default: logger } = await import('../src/utils/logger.js');
  logger.silent = true;
  const { default: Driver } = await import('../src/models/Driver.js');
  const online = Array.from({ length: 100 }, (_, i) => ({ _id: `d${i}`, todayOnlineMs: 60000 }));
  const query = { select: () => query, populate: () => query, lean: async () => online };
  Driver.find = () => query;
  const mod = await import('../src/services/socketService.js');
  const io = { to: () => ({ emit() {} }), on() {}, emit() {} };
  service = mod.initializeSocketService(io) || mod.getSocketService();
});
after(() => fake.close());

test('nobody has the app open: no Pusher messages, however many drivers are marked online', async () => {
  connected = [];
  assert.equal((await tick()).length, 0);
});

test('only drivers with the app open get the online-time update', async () => {
  connected = ['private-driver-d3', 'private-driver-d7', 'private-driver-offline'];
  assert.deepEqual((await tick()).sort(), ['private-driver-d3', 'private-driver-d7']);
});

test('when the lookup fails nothing is sent and nothing crashes', async () => {
  lookupStatus = 403;
  assert.equal((await tick()).length, 0);
});

test('trip, payment and cancellation events reach only the people on that trip', async () => {
  const { getPusherService } = await import('../src/services/pusherService.js');
  const pusher = getPusherService();
  const payment = { _id: 'p1', amount: 1000, method: 'wallet', status: 'completed' };
  const driver = { _id: 'driver1', user: { _id: 'driverUser1' } };
  // The rider is a plain id in some callers and a populated document in others.
  for (const rider of ['rider1', { _id: 'rider1', name: 'Ada' }]) {
    const ride = { _id: 'ride1', rider, status: 'cancelled', fare: { totalFare: 1000 }, paymentStatus: 'completed' };
    messages.length = 0;
    pusher.emitRideAccepted(ride, driver);
    pusher.emitRideStarted(ride, driver);
    pusher.emitRideStatusUpdate(ride, 'completed', driver);
    pusher.emitRideCompleted(ride);
    pusher.emitPaymentReceipt(ride, payment);
    pusher.emitRideCancelled(ride, 'driver', 'test');
    await settle();
    const sent = messages.map((m) => `${m.channels?.[0] ?? m.channel} ${m.name}`);
    const own = /^(private-user-rider1|private\.user\.rider1|private\.ride\.ride1) /;
    assert.deepEqual(sent.filter((s) => !own.test(s)), []);
    for (const expected of [
      'private-user-rider1 payment',
      'private-user-rider1 driver_cancelled',
      'private-user-rider1 ride_cancelled',
      'private-user-rider1 ride.status',
      'private.ride.ride1 ride.started',
      'private.ride.ride1 ride.completed',
    ]) {
      assert.ok(sent.includes(expected), `missing ${expected}`);
    }
  }
});

test('no code publishes to a channel shared by everyone', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const src = new URL('../src/', import.meta.url);
  const shared = [];
  for (const file of readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.js'))) {
    const code = readFileSync(new URL(file, src), 'utf8');
    for (const [, channel] of code.matchAll(/safeTrigger\(\s*['"`]([^'"`]+)['"`]/g)) {
      if (!channel.includes('${') && channel !== 'test-channel') shared.push(`${file}: ${channel}`);
    }
  }
  assert.deepEqual(shared, []);
});
