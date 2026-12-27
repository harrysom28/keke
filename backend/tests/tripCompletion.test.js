import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './helpers/harness.js';

let h;
before(async () => { h = await boot(); });
after(() => h?.stop());

const ok = (r) => assert.equal(r.status, 200, JSON.stringify(r.body));
const end = (driver, r, extra = {}) =>
  h.api('POST', '/api/driver/rides/complete', { as: driver, body: { rideId: String(r._id), dropoff_flow: 2, ...extra } });
const trip = (rider, driver, extra = {}) =>
  h.makeRide(rider, driver, { status: 'in-progress', paymentStatus: 'pending', startedAt: new Date(), ...extra });
const commissions = (r) => h.models.Transaction.countDocuments({ rideId: r._id, type: 'commission_accrued' });

test('a driver with no saved position can end the trip', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  const r = await trip(rider, driver);
  ok(await end(driver, r));
  const saved = await h.models.Ride.findById(r._id).lean();
  assert.equal(saved.status, 'completed');
  assert.equal(saved.flag, 'dropoff_unverified');
  assert.equal(await commissions(r), 1);
});

test('old app builds can end it too', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  const r = await trip(rider, driver);
  ok(await h.api('POST', '/api/driver/rides/complete', { as: driver, body: { rideId: String(r._id) } }));
});

test('ending a trip again (lost reply, double tap) succeeds and charges nothing twice', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  await h.setWallet(rider, 5000);
  const r = await trip(rider, driver, { paymentMethod: 'wallet' });
  (await Promise.all([end(driver, r), end(driver, r)])).forEach(ok);
  ok(await end(driver, r));
  assert.equal(await h.walletOf(rider), 4000);
  assert.equal(await h.models.Transaction.countDocuments({ rideId: r._id, type: 'ride_earning' }), 1);
});

test('a cancelled trip, or another driver’s trip, still cannot be ended', async () => {
  const [rider, driver, other] = [await h.makeUser(), await h.makeDriver(), await h.makeDriver()];
  const cancelled = await trip(rider, driver, { status: 'cancelled' });
  assert.equal((await end(driver, cancelled)).status, 400);
  const done = await trip(rider, driver, { status: 'completed' });
  assert.equal((await end(other, done)).status, 400);
});

test('an incomplete driver profile does not leave the trip unpaid', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  await h.models.Driver.collection.updateOne({ _id: driver.driverId }, { $unset: { licenseExpiry: '', 'vehicleDetails.color': '' }, $set: { isAvailable: false } });
  const r = await trip(rider, driver);
  ok(await end(driver, r));
  assert.equal(await commissions(r), 1);
  assert.equal((await h.models.Driver.findById(driver.driverId).lean()).isAvailable, true);
});

test('arrive, start and end all work without a saved position, and the server stays up', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  const r = await trip(rider, driver, { status: 'accepted', startedAt: null });
  const step = (name) => h.api('POST', `/api/driver/rides/${name}`, { as: driver, body: { rideId: String(r._id) } });
  const arrived = await step('arrived');
  const started = await step('start');
  assert.ok(arrived.status < 500, JSON.stringify(arrived.body));
  assert.ok(started.status < 500, JSON.stringify(started.body));
  ok(await end(driver, r));
});

test('driver and rider can each rate the other, in either order', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  const r = await trip(rider, driver);
  ok(await end(driver, r));
  const rate = (as, rating) =>
    h.api('POST', '/api/user/review/create', { as, body: { rideId: String(r._id), rating, review: 'Fine' } });
  assert.equal((await rate(driver, 2)).status, 201);
  assert.equal((await rate(rider, 5)).status, 201);
  // Each side carries the score it received, not the one it gave.
  const savedDriver = await h.models.Driver.findById(driver.driverId).lean();
  assert.deepEqual([savedDriver.rating.average, savedDriver.rating.count], [5, 1]);
  assert.equal((await h.models.User.findById(rider.id).lean()).rating, 2);
});

test('installed rider apps, which do not say which trip they rate, rate their latest one', async () => {
  const [rider, driver, stranger] = [await h.makeUser(), await h.makeDriver(), await h.makeUser()];
  const r = await trip(rider, driver);
  ok(await end(driver, r));
  const rate = (as) => h.api('POST', '/api/user/review/create', { as, body: { rating: 4, review: 'Great', tip: '0' } });
  const done = await rate(rider);
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(done.body.data.review.ride_id, String(r._id));
  assert.equal((await rate(stranger)).status, 400);
});
