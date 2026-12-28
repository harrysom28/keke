import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './helpers/harness.js';

let h;
before(async () => { h = await boot(); });
after(async () => { await h.stop(); });

const PING = '/api/update/locations/drivers-passengers';
const HERE = { latitude: 6.45, longitude: 7.55 };
const minutes = (n) => new Date(Date.now() + n * 60_000);
const age = (ride, fields) => h.models.Ride.collection.updateOne({ _id: ride._id }, { $set: fields });
const load = (ride) => h.models.Ride.findById(ride._id).lean();
const statusOf = async (ride) => (await load(ride)).status;
const sweep = async () => (await import('../src/services/staleTripService.js')).default.tick();
const riderTrip = async (rider) => (await h.api('GET', '/api/booking/active-ride', { as: rider })).body.data?.ride?.ride_id ?? null;
const driverTrip = async (driver) =>
  (await h.api('GET', '/api/booking/driver/active-ride', { as: driver })).body.data?.ride?.ride_id ?? null;
const booking = (rider, driver, scheduledAt, extra = {}) =>
  h.makeRide(rider, driver, { status: 'accepted', isScheduled: true, scheduledAt, acceptedAt: new Date(), ...extra });
const people = async () => [await h.makeUser(), await h.makeDriver()];

test('a booking a driver accepted for tomorrow survives the no-show sweep', async () => {
  const [rider, driver] = await people();
  const tomorrow = await booking(rider, driver, minutes(24 * 60));
  const justDue = await booking(rider, driver, minutes(-3));
  const missed = await booking(rider, driver, minutes(-20));
  for (const r of [tomorrow, justDue, missed]) await age(r, { updatedAt: minutes(-30) });
  await sweep();
  assert.equal(await statusOf(tomorrow), 'accepted');
  assert.equal(await statusOf(justDue), 'accepted');
  assert.equal(await statusOf(missed), 'cancelled');
});

test('GPS from a driver does not put a future booking "en route" or hide the current trip', async () => {
  const [rider, driver] = await people();
  const tomorrow = await booking(rider, driver, minutes(24 * 60));
  const now = await h.makeRide(await h.makeUser(), driver, { status: 'in-progress' });
  await h.api('PATCH', PING, { as: driver, body: HERE });
  assert.equal(await statusOf(tomorrow), 'accepted');
  assert.ok((await load(now)).lastDriverLocationAt, 'the running trip got the GPS update');
});

test('a booking only becomes the active trip when its pickup is near', async () => {
  const [rider, driver] = await people();
  const later = await booking(rider, driver, minutes(24 * 60));
  assert.equal(await riderTrip(rider), null);
  assert.equal(await driverTrip(driver), null);
  await age(later, { scheduledAt: minutes(4) });
  assert.equal(await riderTrip(rider), String(later._id));
  assert.equal(await driverTrip(driver), String(later._id));
  // Started early: it is a real trip whatever the clock says.
  await age(later, { scheduledAt: minutes(60), status: 'in-progress' });
  assert.equal(await riderTrip(rider), String(later._id));
  assert.equal(await driverTrip(driver), String(later._id));
});

test('cancelling a future booking does not change whether the driver is online or on a trip', async () => {
  const [rider, driver] = await people();
  const set = { isOnline: false, isAvailable: false };
  await h.models.Driver.updateOne({ _id: driver.driverId }, set);
  const later = await booking(rider, driver, minutes(24 * 60));
  const res = await h.api('POST', '/api/schedule/cancel/booking', { as: rider, body: { booking_id: String(later._id), reason: 'x' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = await h.models.Driver.findById(driver.driverId).lean();
  assert.deepEqual([d.isOnline, d.isAvailable], [false, false]);
});

test('a trip closed because the driver lost signal comes back when the driver does', async () => {
  const [rider, driver] = await people();
  const ride = await h.makeRide(rider, driver, { status: 'in-progress', startedAt: minutes(-40) });
  await age(ride, { lastDriverLocationAt: minutes(-20) });
  await sweep();
  assert.equal(await statusOf(ride), 'issue_flagged');
  assert.equal(await riderTrip(rider), null);

  const back = await Promise.all([driverTrip(driver), driverTrip(driver)]);
  assert.ok(back.includes(String(ride._id)), JSON.stringify(back));
  assert.equal(await riderTrip(rider), String(ride._id));
  assert.equal((await h.models.Driver.findById(driver.driverId).lean()).isAvailable, false);
  await sweep();
  assert.equal(await statusOf(ride), 'in-progress');
});

test('a closed trip stays closed when it is old, reviewed, or someone has moved on', async () => {
  const flagged = { status: 'issue_flagged', completed_by: 'system', completion_reason: 'timeout' };
  const [r1, d1] = await people();
  const old = await h.makeRide(r1, d1, flagged);
  await age(old, { updatedAt: minutes(-60 * 5) });
  assert.equal(await driverTrip(d1), null);

  const [r2, d2] = await people();
  await h.makeRide(r2, d2, { ...flagged, completed_by: 'admin', completion_reason: 'issue_flagged' });
  assert.equal(await driverTrip(d2), null);

  const [r3, d3] = await people();
  const left = await h.makeRide(r3, d3, flagged);
  const next = await h.makeRide(r3, await h.makeDriver(), { status: 'driver_en_route' });
  assert.equal(await driverTrip(d3), null);
  assert.equal(await statusOf(left), 'issue_flagged');
  assert.equal(await riderTrip(r3), String(next._id));
});

test("the rider is told how long ago the driver's phone was last heard from", async () => {
  const [rider, driver] = await people();
  const ride = await h.makeRide(rider, driver, { status: 'in-progress' });
  await h.api('PATCH', PING, { as: driver, body: HERE });
  const seen = async () => (await h.api('GET', '/api/booking/active-ride', { as: rider })).body.data.ride.driver;
  const fresh = await seen();
  assert.ok(fresh.signal_age_seconds <= 5);
  assert.deepEqual(fresh.last_location, { lat: HERE.latitude, lng: HERE.longitude });

  await h.models.Driver.collection.updateOne(
    { _id: ride.driver }, { $set: { 'currentLocation.lastUpdated': minutes(-10) } });
  assert.ok(Math.abs((await seen()).signal_age_seconds - 600) <= 5);

  // Not shared before the pickup is close, or for anyone else's ride.
  const [rider2, driver2] = await people();
  const later = await booking(rider2, driver2, minutes(24 * 60));
  assert.equal(await riderTrip(rider2), null);
  assert.ok(later);
});

test('the fare preview shows the fare the rider will be charged', async () => {
  const [rider] = await people();
  // Vehicle types saved before minimumFare existed do not have the field at all.
  const { default: VehicleType } = await import('../src/models/VehicleType.js');
  const type = { name: 'Keke', displayName: 'Keke', isActive: true, order: 1, baseFare: 300, perKmRate: 120 };
  await VehicleType.collection.insertOne(type);
  const { body: preview } = await h.api(
    'GET', '/api/rides/fare-estimate?originLat=6.3242&originLng=8.1136&destLat=6.312&destLng=8.118', { as: rider });
  const at = (lat, lng) => encodeURIComponent(JSON.stringify({ lat, lng }));
  const { body: quote } = await h.api(
    'GET', `/api/booking/destination-details?pickupLocation=${at(6.3242, 8.1136)}&dropoffLocation=${at(6.312, 8.118)}&vehicleTypeId=${type._id}`,
    { as: rider });
  assert.equal(preview.data.fareAmount, quote.data.fare.totalFare);
});

test('the booking card gets its addresses, and never the driver\'s papers or bank details', async () => {
  const [rider, driver] = await people();
  const ride = await booking(rider, driver, minutes(24 * 60));
  await h.models.Ride.collection.updateOne(
    { _id: ride._id },
    { $set: { 'dropoffLocation.address': 'Teaching Hospital', 'fare.totalFare': 677, 'fare.riderChargeTotal': 677, 'fare.riderServiceCharge': 100 } }
  );
  const { body } = await h.api('GET', '/api/schedule/latest/booking', { as: rider });
  const [card] = body.data;
  assert.equal(card.ride_id, String(ride._id));
  assert.equal(card.dropoff.address, 'Teaching Hospital');
  assert.equal(card.dropoffLocation.address, 'Teaching Hospital', 'what installed apps already read stays');
  assert.ok(card.scheduled_at);
  assert.equal(card.rider_total, 777, 'the total quoted at booking');
  assert.ok(card.driver.user.name, 'the rider still sees who is coming');
  for (const key of ['bankAccount', 'licenseNumber', 'insurance', 'earnings']) {
    assert.ok(!(key in card.driver), `${key} is private`);
  }
});

test('a driver is reminded once, 30 minutes before a booking accepted earlier', async () => {
  const { default: service } = await import('../src/services/scheduledRideService.js');
  const { default: Notification } = await import('../src/models/Notification.js');
  const [rider, driver] = await people();
  const early = { acceptedAt: minutes(-60) };
  const soon = await booking(rider, driver, minutes(25), early);
  const tomorrow = await booking(rider, driver, minutes(24 * 60), early);
  const justAccepted = await booking(rider, driver, minutes(20));
  const cancelled = await booking(rider, driver, minutes(20), { ...early, status: 'cancelled' });
  const count = (r) => Notification.countDocuments({ event_key: 'pickup_reminder', ride_id: r._id });

  await Promise.all([service.remindDrivers(), service.remindDrivers()]);
  await service.remindDrivers();
  assert.equal(await count(soon), 1);
  for (const r of [tomorrow, justAccepted, cancelled]) assert.equal(await count(r), 0);
});
