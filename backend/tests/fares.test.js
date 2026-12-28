import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './helpers/harness.js';

let h;
let resolve;
let type;
before(async () => {
  h = await boot();
  ({ resolveVehicleFarePricing: resolve } = await import('../src/utils/pricingResolver.js'));
  const { default: VehicleType } = await import('../src/models/VehicleType.js');
  // minimumFare: null is what the schema stores when admin leaves it blank.
  type = await VehicleType.create({ name: 'keke', displayName: 'Keke', isActive: true, baseFare: 300, perKmRate: 120, perMinuteRate: 0, minimumFare: null });
});
after(() => h?.stop());

const HERE = [8.1137, 6.3249];
const minutes = (n) => new Date(Date.now() + n * 60_000);
const book = (rider, extra = {}) =>
  h.api('POST', '/api/booking/request-ride', {
    as: rider,
    body: {
      vehicleTypeId: String(type._id),
      pickupLocation: { lat: 6.3249, lng: 8.1137, address: 'Pickup' },
      dropoffLocation: { lat: 6.3252, lng: 8.1145, address: 'Next street' },
      paymentMethod: 'cash',
      ...extra,
    },
  });

test('the minimum fare is the vehicle’s, then admin’s, then ₦800; blank and 0 mean not set', () => {
  const min = (vehicle, admin) => resolve({ baseFare: 300, perKmRate: 120, minimumFare: vehicle }, { minimumFare: admin }).minimumFare;
  assert.equal(min(1000, 900), 1000);
  for (const blank of [null, undefined, '', 0]) {
    assert.equal(min(blank, 900), 900);
    assert.equal(min(blank, blank), 800);
  }
});

test('a short cash ride costs ₦800 plus the service charge, and everyone is told the same total', async () => {
  const [rider, driver] = [await h.makeUser({ onboardingStage: 'rider_complete' }), await h.makeDriver()];
  const { status, body } = await book(rider);
  assert.ok(status < 300, JSON.stringify(body));
  const saved = await h.models.Ride.findOne({ rider: rider.id }).lean();
  assert.equal(saved.fare.totalFare, 800);
  assert.equal(saved.fare.riderServiceCharge, 100);
  assert.equal(body.data.ride.cost, '900');
  assert.equal(body.data.ride.rider_total, 900);

  await h.models.Ride.updateOne({ _id: saved._id }, { $set: { driver: driver.driverId, status: 'in-progress', startedAt: new Date() } });
  const seen = await h.api('GET', '/api/booking/driver/active-ride', { as: driver });
  assert.equal(seen.body.data.ride.cost, '900', 'cash to collect');

  const done = await h.api('POST', '/api/driver/rides/complete', { as: driver, body: { rideId: String(saved._id), dropoff_flow: 2 } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body.data.fareBreakdown, { baseFare: 800, serviceCharge: 100, total: 900 });

  const ended = await h.models.Ride.findById(saved._id).lean();
  const wallet = await h.driverWalletOf(driver);
  assert.equal(wallet.commissionOwed, ended.fare.commissionAmount + 100, 'the driver was handed the charge, so owes it');
  assert.equal((await h.models.Payment.findOne({ ride: saved._id }).lean()).amount, 900);
});

test('a cash ride booked before the charge was recorded is not charged it', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  const r = await h.makeRide(rider, driver, { status: 'in-progress', paymentStatus: 'pending', startedAt: new Date() });
  const done = await h.api('POST', '/api/driver/rides/complete', { as: driver, body: { rideId: String(r._id), dropoff_flow: 2 } });
  assert.equal(done.body.data.fareBreakdown.total, 1000);
  const ended = await h.models.Ride.findById(r._id).lean();
  assert.equal((await h.driverWalletOf(driver)).commissionOwed, ended.fare.commissionAmount);
});

test('demand on the driver’s map counts the riders really waiting nearby', async () => {
  const driver = await h.makeDriver();
  const demand = async () => (await h.api('GET', '/api/driver/demand', { as: driver })).body.data;
  assert.equal((await demand()).level, 'unknown', 'no position yet');
  // Far from the rides the tests above booked.
  const [lng, lat] = [3.38, 6.52];
  await h.models.Driver.collection.updateOne({ _id: driver.driverId }, {
    $set: { currentLocation: { type: 'Point', coordinates: [lng, lat], lastUpdated: new Date(), lastRealFixAt: new Date() }, 'vehicleDetails.vehicleType': type._id, isOnline: true, isAvailable: true, documentsVerified: true },
  });
  assert.equal((await demand()).level, 'none');

  const waiting = async (extra = {}) => h.makeRide(await h.makeUser(), null, {
    status: 'searching', vehicleType: type._id, pickupLocation: { type: 'Point', coordinates: [lng, lat], address: 'Near' }, ...extra,
  });
  await waiting();
  await waiting({ pickupLocation: { type: 'Point', coordinates: HERE, address: 'Far away' } });
  await waiting({ paymentMethod: 'card', paymentStatus: 'pending' });
  await waiting({ status: 'cancelled' });
  assert.deepEqual((({ level, riders_waiting, drivers_available }) => ({ level, riders_waiting, drivers_available }))(await demand()),
    { level: 'some', riders_waiting: 1, drivers_available: 1 });
  await waiting(); await waiting();
  assert.equal((await demand()).level, 'high');
});

test('a driver waiting at the pickup is not cancelled as a no-show', async () => {
  const { default: stale } = await import('../src/services/staleTripService.js');
  const arrived = async (arrivedMinutesAgo, lastSeenMinutesAgo) => {
    const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
    const r = await h.makeRide(rider, driver, { status: 'arrived', paymentStatus: 'pending', arrivedAt: minutes(-arrivedMinutesAgo) });
    await h.models.Ride.collection.updateOne({ _id: r._id }, { $set: { updatedAt: minutes(-arrivedMinutesAgo) } });
    await h.models.Driver.collection.updateOne({ _id: driver.driverId }, { $set: { currentLocation: { type: 'Point', coordinates: HERE, lastUpdated: minutes(-lastSeenMinutesAgo) } } });
    return async () => (await h.models.Ride.findById(r._id).lean()).status;
  };
  const waiting = await arrived(20, 1);
  const vanished = await arrived(20, 15);
  const tooLong = await arrived(31, 1);
  await stale.tick();
  assert.equal(await waiting(), 'arrived');
  assert.equal(await vanished(), 'cancelled');
  assert.equal(await tooLong(), 'cancelled');
});
