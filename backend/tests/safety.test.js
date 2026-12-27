import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { io as connect } from 'socket.io-client';
import { boot, outbound, sleep } from './helpers/harness.js';

let h;
const sockets = [];
before(async () => { h = await boot(); });
after(() => { sockets.forEach((s) => s.close()); return h?.stop(); });
beforeEach(() => { outbound.sms.length = 0; outbound.smsFails = false; });

const emitTo = async (room, event) => (await import('../src/services/socketService.js')).getSocketService().io.to(room).emit(event, {});
async function listener(person, ...joins) {
  const s = connect(h.base, { transports: ['websocket'], forceNew: true });
  sockets.push(s);
  const got = new Set();
  s.onAny((e) => got.add(e));
  await new Promise((r) => s.on('connect', r));
  if (person) s.emit('authenticate', { token: person.token });
  for (const [event, arg] of joins) s.emit(event, arg); // straight after authenticate, like an app would
  await sleep(500);
  return got;
}

test('sockets only receive their own rooms and chats of their own rides', async () => {
  const [rider, driver, stranger] = [await h.makeUser(), await h.makeDriver(), await h.makeUser()];
  const ride = await h.makeRide(rider, driver, { status: 'in-progress' });
  const all = [['join', String(rider.id)], ['join-driver', String(driver.driverId)], ['join-ride-chat', String(ride._id)]];
  const [anon, outsider, riderSock, driverSock] = await Promise.all([null, stranger, rider, driver].map((p) => listener(p, ...all)));
  await emitTo(`user:${rider.id}`, 'private');
  await emitTo(`driver:${driver.driverId}`, 'offer');
  await emitTo(`ride:${ride._id}`, 'chat');
  await sleep(300);
  const seen = (got) => ['private', 'offer', 'chat'].filter((e) => got.has(e));
  assert.deepEqual(seen(anon), []);
  assert.deepEqual(seen(outsider), []);
  assert.deepEqual(seen(riderSock), ['private', 'chat']);
  assert.deepEqual(seen(driverSock), ['offer', 'chat']);
});

test('only people on the ride can see the rider location and phone', async () => {
  const [rider, driver, stranger] = [await h.makeUser(), await h.makeDriver(), await h.makeUser()];
  await h.models.User.collection.updateOne({ _id: rider.id }, { $set: { currentLocation: { type: 'Point', coordinates: [7.5, 6.4], address: 'Here' } } });
  const ride = await h.makeRide(rider, driver, { status: 'in-progress' });
  const get = (as) => h.api('GET', `/api/locations/drivers-passengers?type=passengers&rideId=${ride._id}`, { as });
  assert.equal((await get(stranger)).status, 403);
  const seen = await get(driver);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.equal(seen.body.data.locations[0].phone, rider.user.phone);
  assert.equal((await h.api('GET', '/api/locations/drivers-passengers', { as: stranger })).status, 200);
});

const sos = (as, body = {}) => h.api('POST', '/api/emergency/contact/send-message', { as, body: { message: 'Help', ...body } });
const withContacts = () =>
  h.makeUser({ policeEmergencyContact: '08030000001', emergencyContacts: [{ name: 'Mum', phone: '+2348030000002', relationship: 'mother' }] });

test('SOS texts the police contact and the emergency contacts, and reports real numbers', async () => {
  const r = await sos(await withContacts(), { live_location: 'Ogui Road' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data, { sent_to: 1, police_notified: true });
  assert.deepEqual(outbound.sms.map((s) => s.to).sort(), ['2348030000001', '2348030000002']);
  assert.match(outbound.sms[0].text, /Ogui Road/);
});

test('SOS says so when nobody was reached', async () => {
  outbound.smsFails = true;
  const r = await sos(await withContacts());
  assert.equal(r.status, 500);
  assert.match(r.body.message, /112/);
});

test('SOS never includes a stranger’s ride', async () => {
  const driver = await h.makeDriver();
  const ride = await h.makeRide(await h.makeUser(), driver, { status: 'in-progress' });
  assert.equal((await sos(await withContacts(), { rideId: String(ride._id) })).status, 200);
  assert.ok(outbound.sms.every((s) => !s.text.includes(driver.user.phone.slice(-8)) && !s.text.includes('Pickup Street')));
});

test('uploaded files get their extension from the checked type', async () => {
  const { safeExtension, safeFolder } = await import('../src/services/fileUploadService.js');
  assert.equal(safeExtension({ mimetype: 'image/png', originalname: 'x.html' }), '.png');
  assert.equal(safeExtension({ mimetype: 'text/html', originalname: 'x.html' }), '.bin');
  assert.equal(safeFolder('../../secrets'), 'secrets');
  assert.equal(safeFolder({ $ne: 1 }), 'general');
});
