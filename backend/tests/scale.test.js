import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { boot, sleep, until } from './helpers/harness.js';

let h;
before(async () => { h = await boot(); });
after(async () => { await h.stop(); });

const PING = '/api/update/locations/drivers-passengers';
const minutesAgo = (n) => new Date(Date.now() - n * 60_000);
/** Dates on a ride that Mongoose would otherwise manage itself. */
const age = (ride, fields) => h.models.Ride.collection.updateOne({ _id: ride._id }, { $set: fields });
const statusOf = async (ride) => (await h.models.Ride.findById(ride._id).lean()).status;

test('a waiting driver GPS update is saved on the driver and the account', async () => {
  const driver = await h.makeDriver();
  const sent = { latitude: 6.41, longitude: 7.51, address: 'Main Street', accuracy: 10, ageMs: 500 };
  assert.equal((await h.api('PATCH', PING, { as: driver, body: sent })).status, 200);
  const d = await h.models.Driver.findById(driver.driverId).lean();
  const u = await h.models.User.findById(driver.id).lean();
  assert.deepEqual(d.currentLocation.coordinates, [7.51, 6.41]);
  assert.ok(d.currentLocation.lastRealFixAt && Date.now() - d.lastActiveAt < 5000);
  assert.deepEqual(u.currentLocation.coordinates, [7.51, 6.41]);
  assert.equal(u.currentLocation.address, 'Main Street');

  // No address this time: the last one stays.
  await h.api('PATCH', PING, { as: driver, body: { latitude: 6.42, longitude: 7.52 } });
  const again = await h.models.User.findById(driver.id).lean();
  assert.deepEqual([again.currentLocation.coordinates, again.currentLocation.address], [[7.52, 6.42], 'Main Street']);
});

test('a GPS update during a trip still keeps the trip alive', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  const moving = await h.makeRide(rider, driver, { status: 'in-progress' });
  await h.api('PATCH', PING, { as: driver, body: { latitude: 6.45, longitude: 7.55 } });
  const { lastDriverLocationAt } = await h.models.Ride.findById(moving._id).lean();
  assert.ok(lastDriverLocationAt && Date.now() - lastDriverLocationAt < 5000);

  await h.models.Ride.updateOne({ _id: moving._id }, { status: 'accepted', acceptedAt: new Date() });
  await h.api('PATCH', PING, { as: driver, body: { latitude: 6.45, longitude: 7.55 } });
  assert.equal(await statusOf(moving), 'driver_en_route');
});

test('a deactivated account and a signed-out token are still refused', async () => {
  const [off, out] = [await h.makeUser(), await h.makeUser()];
  await h.models.User.updateOne({ _id: off.id }, { isActive: false });
  assert.equal((await h.api('GET', '/api/booking/active-ride', { as: off })).status, 401);
  assert.equal((await h.api('GET', '/api/booking/active-ride', { as: out })).status, 200);
  await h.api('POST', '/api/auth/user/signout', { as: out, body: {} });
  assert.equal((await h.api('GET', '/api/booking/active-ride', { as: out })).status, 401);
});

test('a later dispatch round reaches drivers beyond the 20 nearest already asked', async () => {
  const { default: matching } = await import('../src/services/rideMatchingService.js');
  await h.models.Driver.init();
  const { default: VehicleType } = await import('../src/models/VehicleType.js');
  const vehicleType = (await VehicleType.create({ name: 'keke', displayName: 'Keke' }))._id;
  const drivers = [];
  for (let i = 0; i < 25; i += 1) {
    const d = await h.makeDriver();
    await h.models.Driver.updateOne({ _id: d.driverId }, {
      isOnline: true, isAvailable: true, documentsVerified: true, 'vehicleDetails.vehicleType': vehicleType,
      currentLocation: { type: 'Point', coordinates: [8 + i / 10000, 6], lastUpdated: new Date(), lastRealFixAt: new Date() },
    });
    drivers.push(String(d.driverId));
  }
  const ride = await h.makeRide(await h.makeUser(), null, {
    status: 'searching', vehicleType, pickupLocation: { type: 'Point', coordinates: [8, 6], address: 'x' },
  });
  const found = await matching.findAndMatchDrivers(ride, 10, 10, drivers.slice(0, 20));
  assert.deepEqual(found.map((m) => String(m.driver._id)).sort(), drivers.slice(20).sort());
});

test('the stuck-ride sweep leaves a ride that is being rematched, and closes a dead one', async () => {
  const { recoverOrphanedRides } = await import('../src/startup/recoverOrphanedRides.js');
  const make = async (updatedAt) => {
    const ride = await h.makeRide(await h.makeUser(), null, { status: 'searching' });
    await age(ride, { createdAt: minutesAgo(9), updatedAt });
    return ride;
  };
  const [rematching, dead] = [await make(new Date()), await make(minutesAgo(5))];
  await recoverOrphanedRides();
  assert.equal(await statusOf(rematching), 'searching');
  assert.equal(await statusOf(dead), 'no-driver-found');
});

test('the stale sweep cannot undo a trip that moved on after it was read', async () => {
  const { default: sweep, flagRideAsStaleTimeout } = await import('../src/services/staleTripService.js');
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  const ended = await h.makeRide(rider, driver, { status: 'in-progress' });
  await h.models.Ride.updateOne({ _id: ended._id }, { status: 'completed' });
  assert.equal(await flagRideAsStaleTimeout(ended), false);
  assert.equal(await statusOf(ended), 'completed');

  // Start the trip in the gap between the sweep reading the ride and acting on it.
  const starting = await h.makeRide(rider, driver, { status: 'accepted' });
  const abandoned = await h.makeRide(rider, driver, { status: 'accepted' });
  for (const r of [starting, abandoned]) await age(r, { updatedAt: minutesAgo(30) });
  const { Ride } = h.models;
  const find = Ride.find;
  Ride.find = (filter, ...rest) => {
    const query = find.call(Ride, filter, ...rest);
    if (!filter?.status?.$in?.includes('arrived')) return query;
    return { select: async (fields) => {
      const rows = await query.select(fields);
      await Ride.updateOne({ _id: starting._id }, { status: 'in-progress' });
      return rows;
    } };
  };
  try {
    await sweep.tick();
  } finally {
    Ride.find = find;
  }
  assert.equal(await statusOf(starting), 'in-progress');
  assert.equal(await statusOf(abandoned), 'cancelled');
});

test('a background job runs on one server copy per round', async () => {
  const { runExclusive } = await import('../src/services/jobLease.js');
  let runs = 0;
  const round = () => Promise.all(Array.from({ length: 6 }, () => runExclusive('test-job', 300, async () => { runs += 1; })));
  await round();
  assert.equal(runs, 1);
  await sleep(350);
  await round();
  assert.equal(runs, 2);
});

test('rate limiting keeps counting when Redis fails, hangs or is offline', async () => {
  const { ResilientRateLimitStore } = await import('../src/middleware/rateLimiter.js');
  const broken = {
    fails: { isReady: true, sendCommand: async () => { throw new Error('down'); } },
    hangs: { isReady: true, sendCommand: () => new Promise(() => {}) },
    offline: { isReady: false, sendCommand: () => { throw new Error('must not be called'); } },
  };
  await Promise.all(Object.entries(broken).map(async ([name, client]) => {
    const store = new ResilientRateLimitStore('t:', () => client);
    store.init({ windowMs: 60_000 });
    const started = Date.now();
    assert.equal((await store.increment('a')).totalHits, 1, name);
    assert.equal((await store.increment('a')).totalHits, 2, name);
    assert.ok(Date.now() - started < 9000, `${name} took too long`);
    store.memory.shutdown?.();
  }));
});

test('with SOCKET_CLUSTER, a rider on one server copy hears a message sent by another', async () => {
  const { Server } = await import('socket.io');
  const { io: connect } = await import('socket.io-client');
  const { createClient } = await import('redis');
  const { useSocketCluster } = await import('../src/config/socketCluster.js');
  const copies = await Promise.all([0, 1].map(async () => {
    const http = createServer();
    const io = new Server(http);
    const redis = createClient({ url: process.env.REDIS_URL });
    await redis.connect();
    const stop = await useSocketCluster(io, redis);
    io.on('connection', (s) => s.join('user:1'));
    await new Promise((r) => { http.listen(0, '127.0.0.1', r); });
    return { io, redis, stop, port: http.address().port };
  }));
  const clients = copies.map(({ port }) => connect(`http://127.0.0.1:${port}`, { transports: ['websocket'] }));
  const got = [[], []];
  clients.forEach((c, i) => c.on('hello', (m) => got[i].push(m)));
  await until(() => copies.every((c) => c.io.sockets.adapter.rooms.has('user:1')), 'both riders connected');
  copies[0].io.to('user:1').emit('hello', { n: 1 });
  await until(() => got[0].length && got[1].length, 'message on both copies');
  await sleep(100);
  assert.deepEqual(got, [[{ n: 1 }], [{ n: 1 }]]);
  clients.forEach((c) => c.disconnect());
  for (const c of copies) {
    c.io.close();
    await c.stop();
    await c.redis.disconnect();
  }
});
