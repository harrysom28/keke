import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot, outbound, until, sleep } from './helpers/harness.js';

let h;
before(async () => { h = await boot(); });
after(() => h?.stop());

const ok = (r) => assert.equal(r.status, 200, JSON.stringify(r.body));
const refused = (r) => assert.ok(r.status >= 400 && r.status < 500, `expected refusal, got ${r.status} ${JSON.stringify(r.body)}`);
const ride = (id) => h.models.Ride.findById(id).lean();
const pay = (as, body) => h.api('POST', '/api/payment/initialize', { as, body });

test('the server sets the price: paying ₦1 for a ₦1000 ride charges ₦1000', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  await h.setWallet(rider, 5000);
  const r = await h.makeRide(rider, driver, { paymentMethod: 'wallet' });
  ok(await pay(rider, { rideId: r._id, amount: 1, method: 'wallet' }));
  assert.equal(await h.walletOf(rider), 4000);
  refused(await pay(rider, { rideId: r._id, amount: 1, method: 'wallet' }));
  assert.equal(await h.walletOf(rider), 4000);
});

test('a ride already paid in cash cannot be charged again', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  await h.setWallet(rider, 5000);
  const r = await h.makeRide(rider, driver, { paymentStatus: 'cash_collected' });
  refused(await pay(rider, { rideId: r._id, amount: 1000, method: 'wallet' }));
  assert.equal(await h.walletOf(rider), 5000);
});

test('a driver cannot confirm payment for a wallet ride nobody paid', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  const r = await h.makeRide(rider, driver, { paymentMethod: 'wallet', paymentStatus: 'pending' });
  refused(await h.api('POST', '/api/driver/ride/confirm-payment', { as: driver, body: { rideId: r._id } }));
  assert.equal((await h.driverWalletOf(driver)).availableBalance, 0);
  assert.equal((await ride(r._id)).paymentStatus, 'pending');
});

test('a driver can confirm cash; commission is owed once and the ride is counted once', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  const r = await h.makeRide(rider, driver, { paymentStatus: 'pending' });
  const confirm = () => h.api('POST', '/api/driver/ride/confirm-payment', { as: driver, body: { rideId: r._id } });
  const statuses = (await Promise.all([confirm(), confirm()])).map((x) => x.status).sort();
  assert.deepEqual(statuses, [200, 409]);
  const w = await h.driverWalletOf(driver);
  assert.equal(w.availableBalance, 0);
  assert.ok(w.commissionOwed > 0);
  assert.equal(await h.models.Transaction.countDocuments({ rideId: r._id, type: 'commission_accrued' }), 1);
});

test('ending a wallet ride really charges the rider, whatever the driver app claims', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  await h.setWallet(rider, 5000);
  const r = await h.makeRide(rider, driver, { status: 'in-progress', paymentMethod: 'wallet', startedAt: new Date() });
  const { finalizeDriverCompletion } = await import('../src/services/rideCompletionService.js');
  const driverDoc = await h.models.Driver.findById(driver.driverId);
  await finalizeDriverCompletion(await h.models.Ride.findById(r._id), driverDoc, { paymentStatus: 'completed' });
  assert.equal(await h.walletOf(rider), 4000);
  assert.equal((await ride(r._id)).paymentStatus, 'completed');
  assert.ok((await h.driverWalletOf(driver)).availableBalance > 0);
});

test('a ride earning is credited once, also when attempted in parallel', async () => {
  const driver = await h.makeDriver();
  const { creditRideEarning } = await import('../src/services/walletService.js');
  const rideId = h.oid();
  await Promise.all(Array.from({ length: 5 }, () => creditRideEarning(driver.driverId, 920, 80, rideId)));
  await creditRideEarning(driver.driverId, 920, 80, rideId);
  assert.equal((await h.driverWalletOf(driver)).availableBalance, 920);
});

const change = (driver, body) => h.api('POST', '/api/driver/ride/change-payment', { as: driver, body });
const claimChange = (rider, id) => h.api('GET', `/api/user/ride/retrieve-change?rideId=${id}`, { as: rider });

test('change comes out of the driver wallet, exactly once', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver(700)];
  await h.setWallet(rider, 0);
  const r = await h.makeRide(rider, driver, { status: 'in-progress' });
  refused(await change(driver, { rideId: r._id, amount: 5000000 }));
  ok(await change(driver, { rideId: r._id, amount: '500' }));
  refused(await claimChange(rider, r._id));
  await h.models.Ride.updateOne({ _id: r._id }, { status: 'completed' });

  const statuses = (await Promise.all([1, 2, 3].map(() => claimChange(rider, r._id)))).map((x) => x.status);
  assert.ok(statuses.includes(200), String(statuses));
  assert.equal(await h.walletOf(rider), 500);
  assert.equal((await h.driverWalletOf(driver)).availableBalance, 200);
});

test('change the driver cannot cover is refused and stays claimable', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver(100)];
  await h.setWallet(rider, 0);
  const r = await h.makeRide(rider, driver, { changeAmount: 500 });
  refused(await claimChange(rider, r._id));
  assert.equal(await h.walletOf(rider), 0);
  assert.equal((await h.driverWalletOf(driver)).availableBalance, 100);
  assert.equal((await ride(r._id)).changeAmount, 500);
});

test('a driver can only fall back to cash, and not on a ride with money held', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  const cash = await h.makeRide(rider, driver, { status: 'in-progress' });
  refused(await change(driver, { rideId: cash._id, paymentMethod: 'wallet' }));
  const held = await h.makeRide(rider, driver, { status: 'in-progress', paymentMethod: 'wallet', paymentStatus: 'held' });
  refused(await change(driver, { rideId: held._id, paymentMethod: 'cash' }));
  const charged = await h.makeRide(rider, driver, { status: 'in-progress', paymentMethod: 'card', paymentStatus: 'charged' });
  refused(await change(driver, { rideId: charged._id, paymentMethod: 'cash' }));
  const unpaid = await h.makeRide(rider, driver, { status: 'in-progress', paymentMethod: 'wallet', paymentStatus: 'pending' });
  ok(await change(driver, { rideId: unpaid._id, paymentMethod: 'cash' }));
});

// ── Paystack ────────────────────────────────────────────────────────────────
let n = 0;
async function cardRide(extra = {}) {
  const rider = await h.makeUser({ paystackCustomerCode: `CUS_${++n}` });
  await h.setWallet(rider, 0);
  const r = await h.makeRide(rider, null, { status: 'searching', paymentMethod: 'card', paymentStatus: 'pending', isScheduled: true, ...extra });
  return { rider, r, ...(await charge(rider, r)) };
}
async function charge(rider, r) {
  const reference = `ref_${++n}`;
  await h.models.Payment.create({ user: rider.id, ride: r._id, amount: 1100, method: 'card', status: 'initialized', reference });
  const data = {
    reference,
    amount: 110000,
    channel: 'card',
    customer: { customer_code: rider.user.paystackCustomerCode },
    metadata: { type: 'ride_card', userId: String(rider.id), rideId: String(r._id) },
  };
  outbound.charges.set(reference, data);
  return { reference, event: { event: 'charge.success', data } };
}
const verify = (rider, reference) => h.api('POST', '/api/payment/verify-ride-card', { as: rider, body: { reference } });
const settled = (reference) =>
  until(async () => {
    const e = await h.models.PaystackWebhookEvent.findOne({ reference }).lean();
    return e && !['received'].includes(e.status) ? e : null;
  }, 'webhook processing');

test('webhook alone marks a card ride paid and never credits the wallet', async () => {
  const { rider, r, reference, event } = await cardRide();
  ok(await h.webhook(event));
  assert.equal((await settled(reference)).status, 'processed');
  assert.equal((await ride(r._id)).paymentStatus, 'charged');
  assert.equal(await h.walletOf(rider), 0);
  assert.equal((await h.models.Payment.findOne({ reference }).lean()).status, 'completed');
  const again = await verify(rider, reference);
  ok(again);
  assert.equal(again.body.data.already_paid, true);
});

test('webhook and app verifying at the same moment: paid once, no refund, no wallet credit', async () => {
  const before = outbound.refunds.length;
  for (let i = 0; i < 5; i++) {
    const { rider, r, reference, event } = await cardRide();
    const [a, , b] = await Promise.all([verify(rider, reference), h.webhook(event), verify(rider, reference)]);
    ok(a);
    ok(b);
    await settled(reference);
    assert.equal((await ride(r._id)).paymentStatus, 'charged');
    assert.equal(await h.walletOf(rider), 0);
    assert.equal(await h.models.Payment.countDocuments({ ride: r._id }), 1);
  }
  assert.equal(outbound.refunds.length, before);
});

test('paying for a cancelled ride, or twice for one ride, is refunded once', async () => {
  const cancelled = await cardRide({ status: 'cancelled' });
  await Promise.all([verify(cancelled.rider, cancelled.reference), h.webhook(cancelled.event)]);
  await settled(cancelled.reference);
  assert.equal(outbound.refunds.filter((x) => x.transaction === cancelled.reference).length, 1);

  const first = await cardRide();
  ok(await verify(first.rider, first.reference));
  const second = await charge(first.rider, first.r);
  refused(await verify(first.rider, second.reference));
  assert.equal(outbound.refunds.filter((x) => x.transaction === second.reference).length, 1);
  assert.equal(outbound.refunds.filter((x) => x.transaction === first.reference).length, 0);
  assert.equal(await h.walletOf(first.rider), 0);
});

test('an underpaid card charge does not pay for the ride', async () => {
  const { r, reference, event } = await cardRide();
  event.data.amount = 100;
  ok(await h.webhook(event));
  assert.equal((await settled(reference)).status, 'unmatched');
  assert.equal((await ride(r._id)).paymentStatus, 'pending');
});

test('a normal top-up still credits the wallet once', async () => {
  const rider = await h.makeUser();
  await h.setWallet(rider, 0);
  const event = { event: 'charge.success', data: { reference: 'top_1', amount: 200000, channel: 'card', metadata: { type: 'wallet_topup', userId: String(rider.id) } } };
  ok(await h.webhook(event));
  await settled('top_1');
  ok(await h.webhook(event));
  await sleep(200);
  assert.equal(await h.walletOf(rider), 2000);
});

test('webhooks with a bad signature or broken JSON are rejected cleanly', async () => {
  assert.equal((await h.webhook({ event: 'charge.success' }, 'nope')).status, 401);
  const r = await h.api('POST', '/api/payment/paystack/webhook', { raw: '{broken', headers: { 'x-paystack-signature': 'x' } });
  assert.equal(r.status, 401);
});

// ── Payouts and cancellation ────────────────────────────────────────────────
test('parallel payouts cannot take more than is withdrawable', async () => {
  const driver = await h.makeDriver(1000);
  await h.models.DriverWallet.updateOne({ driverId: driver.driverId }, { commissionOwed: 200 });
  const { debitForPayout } = await import('../src/services/walletService.js');
  const results = await Promise.allSettled([1, 2, 3].map((i) => debitForPayout(driver.driverId, 500, `p${i}`)));
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal((await h.driverWalletOf(driver)).availableBalance, 500);
  assert.equal(await h.models.Transaction.countDocuments({ driverId: driver.driverId, type: 'withdrawal' }), 1);
});

test('releasing pending credits in parallel adds them once', async () => {
  const driver = await h.makeDriver(100);
  await h.models.DriverWallet.updateOne(
    { driverId: driver.driverId },
    { pendingBalance: 300, pendingCredits: [{ amount: 200, availableAt: new Date(0) }, { amount: 100, availableAt: new Date(Date.now() + 1e8) }] }
  );
  const { releasePendingForDriver } = await import('../src/services/walletService.js');
  await Promise.all([1, 2, 3].map(() => releasePendingForDriver(driver.driverId)));
  const w = await h.driverWalletOf(driver);
  assert.equal(w.availableBalance, 300);
  assert.equal(w.pendingBalance, 100);
  assert.equal(w.pendingCredits.length, 1);
});

test('rejecting a withdrawal twice at once returns the money once', async () => {
  const [admin, driver] = [await h.makeUser({ role: 'admin' }), await h.makeDriver(1000)];
  const { debitForPayout } = await import('../src/services/walletService.js');
  await debitForPayout(driver.driverId, 1000, 'w');
  const p = await h.models.Payment.create({ user: driver.id, amount: -1000, method: 'bank_transfer', status: 'pending' });
  const { rejectWithdrawal } = await import('../src/controllers/adminController.js');
  const call = () =>
    new Promise((resolve) => {
      const res = { status() { return this; }, json: () => resolve('ok') };
      rejectWithdrawal({ params: { id: p._id }, body: {}, headers: {}, get: () => null, user: { _id: admin.id, email: 'a@b.c' } }, res, (e) => resolve(e.name));
    });
  const out = (await Promise.all([call(), call()])).sort();
  assert.equal(out.filter((x) => x === 'ok').length, 1, String(out));
  assert.equal((await h.driverWalletOf(driver)).availableBalance, 1000);
});

test('the late-cancellation fee is kept from a wallet hold; without one the full hold returns', async () => {
  const { processCancellation } = await import('../src/services/escrowWalletService.js');
  for (const [penalty, expected] of [[450, 550], [0, 1000]]) {
    const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
    await h.setWallet(rider, 0, 1000);
    const r = await h.makeRide(rider, driver, { status: 'in-progress', paymentMethod: 'wallet', paymentStatus: 'held' });
    await h.models.UserWalletTransaction.create({ userId: rider.id, rideId: r._id, type: 'hold', amount: -1000, description: 'hold', idempotencyKey: `hold:${r._id}` });
    const cancel = () => processCancellation(r._id, rider.id, driver.id, 1000, 'afterArrival', { riderPenalty: penalty });
    await cancel();
    await cancel();
    const w = await h.models.UserWallet.findOne({ userId: rider.id }).lean();
    assert.equal(w.availableBalance, expected);
    assert.equal(w.heldBalance, 0);
  }
});

test('rider force-completing while the driver ends the trip pays the driver once', async () => {
  const [rider, driver] = [await h.makeUser(), await h.makeDriver()];
  await h.setWallet(rider, 5000);
  const r = await h.makeRide(rider, driver, { status: 'in-progress', paymentMethod: 'wallet', startedAt: new Date(Date.now() - 6e5) });
  const { finalizeDriverCompletion } = await import('../src/services/rideCompletionService.js');
  const [rideDoc, driverDoc] = [await h.models.Ride.findById(r._id), await h.models.Driver.findById(driver.driverId)];
  await Promise.allSettled([
    finalizeDriverCompletion(rideDoc, driverDoc, {}),
    h.api('POST', `/api/rides/${r._id}/force-complete`, { as: rider, body: {} }),
  ]);
  await until(async () => (await ride(r._id)).paymentStatus === 'completed', 'payment');
  assert.equal(await h.walletOf(rider), 4000);
  assert.equal(await h.models.Transaction.countDocuments({ rideId: r._id, type: 'ride_earning' }), 1);
});
