import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot, outbound, until } from './helpers/harness.js';

let h;
before(async () => { h = await boot(); });
after(() => h?.stop());

const signup = (body) => h.api('POST', '/api/auth/user/complete-signup', { body: { name: 'Mallory', device_id: 'evil', ...body } });
const confirm = (phone, otp) => h.api('POST', '/api/auth/user/confirm-otp', { body: { email_phone_number: phone, otp } });
const sendCode = async (phone) => {
  const { storeOTP } = await import('../src/utils/otp.js');
  await storeOTP(phone, '123456', 'verification');
};

test('complete-signup does not hand out tokens for an existing account without its code', async () => {
  for (const role of ['passenger', 'admin']) {
    const { user } = await h.makeUser({ role });
    const r = await signup({ email_phone_number: user.phone, otp: '000000' });
    assert.equal(r.status, 400);
    assert.equal(r.body.authorisation, undefined);
    const after = await h.models.User.findById(user._id).lean();
    assert.equal(after.name, user.name);
    assert.notEqual(after.deviceId, 'evil');
  }
});

test('the app flow still works: signup, SMS code, confirm-otp, complete-signup with the same code', async () => {
  const phone = '08031234567';
  const reg = await h.api('POST', '/api/auth/user/signup', { body: { email_phone_number: phone, role: 'passenger' } });
  assert.ok(reg.status < 300, JSON.stringify(reg.body));
  const sms = await until(() => outbound.sms.find((s) => s.to.endsWith('8031234567')), 'signup SMS');
  const otp = sms.text.match(/\d{6}/)[0];

  assert.equal((await confirm(phone, otp)).status, 200);
  const wrong = await signup({ email_phone_number: phone, otp: otp === '111111' ? '222222' : '111111' });
  assert.equal(wrong.status, 400);

  // An email that is already taken must not burn the code.
  const taken = await h.makeUser({ email: 'taken@example.com' });
  const dup = await signup({ email_phone_number: phone, otp, name: 'Ada Obi', email: taken.user.email });
  assert.equal(dup.status, 409);

  const ok = await signup({ email_phone_number: phone, otp, name: 'Ada Obi', email: 'ada@example.com' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(ok.body.authorisation.token);

  const replay = await signup({ email_phone_number: phone, otp });
  assert.equal(replay.status, 400, 'a used code cannot be replayed');
});

test('complete-signup accepts a code that was not sent to confirm-otp first', async () => {
  const { user } = await h.makeUser({ isVerified: false, isRegCompleted: false });
  await sendCode(user.phone);
  assert.equal((await signup({ email_phone_number: user.phone, otp: '123456' })).status, 200);
});

test('a deactivated account cannot complete signup', async () => {
  const { user } = await h.makeUser({ isActive: false });
  await sendCode(user.phone);
  assert.equal((await signup({ email_phone_number: user.phone, otp: '123456' })).status, 401);
});

test('parallel guesses share one limit of five', async () => {
  const { user } = await h.makeUser();
  await sendCode(user.phone);
  const guesses = await Promise.all(Array.from({ length: 30 }, (_, i) => confirm(user.phone, String(200000 + i))));
  const compared = guesses.filter((g) => g.body.message === 'Invalid OTP').length;
  assert.ok(compared <= 5, `${compared} guesses were compared`);
  assert.equal((await confirm(user.phone, '123456')).status, 400, 'the code is dead after too many guesses');
});

test('a new code works after the old one was locked', async () => {
  const { user } = await h.makeUser();
  await sendCode(user.phone);
  for (let i = 0; i < 6; i++) await confirm(user.phone, '999999');
  await sendCode(user.phone);
  assert.equal((await confirm(user.phone, '123456')).status, 200);
});

test('one correct code submitted twice at once logs in once', async () => {
  const { user } = await h.makeUser();
  await sendCode(user.phone);
  const login = () => h.api('POST', '/api/auth/user/login-with-otp', { body: { email_phone_number: user.phone, otp: '123456', device_id: 'd1' } });
  const statuses = (await Promise.all([login(), login()])).map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 400]);
});

test('password reset signs out every session', async () => {
  const { user, id } = await h.makeUser({ password: 'old-password' });
  await h.models.UserSession.create({ userId: id, deviceId: 'thief', refreshTokenHash: 'x', expiresAt: new Date(Date.now() + 1e7) });
  const { cache } = await import('../src/config/redis.js');
  await cache.set('reset_token:tok', user.phone, 600);
  const r = await h.api('POST', '/api/forgot/password/reset', { body: { reset_token: 'tok', password: 'new-password', password_confirmation: 'new-password' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await h.models.UserSession.countDocuments({ userId: id, revoked: false }), 0);
});

test('changing the password keeps this device signed in and signs out the others', async () => {
  const me = await h.makeUser({ password: 'old-password', deviceId: 'mine' });
  for (const deviceId of ['mine', 'other']) {
    await h.models.UserSession.create({ userId: me.id, deviceId, refreshTokenHash: deviceId, expiresAt: new Date(Date.now() + 1e7) });
  }
  const r = await h.api('PATCH', '/api/user/profile/password-change', { as: me, body: { currentPassword: 'old-password', newPassword: 'new-password', confirmPassword: 'new-password' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const live = await h.models.UserSession.find({ userId: me.id, revoked: false }).lean();
  assert.deepEqual(live.map((s) => s.deviceId), ['mine']);
});

test('Mongo operators in a JSON body are removed', async () => {
  const { sanitizeBody } = await import('../src/middleware/security.js');
  const req = { body: { email: { $ne: null }, 'a.b': 1, password: 'p$a.ss<b>' } };
  sanitizeBody(req, {}, () => {});
  assert.deepEqual(req.body, { email: {}, 'a.b': 1, password: 'p$a.ss<b>' });
});

test('rate limit buckets cannot be escaped with extra fields or phone formats', async () => {
  const { otpRateLimitKey, refreshRateLimitKey } = await import('../src/middleware/rateLimiter.js');
  const key = (originalUrl, body) => otpRateLimitKey({ originalUrl, body, ip: '1.1.1.1' });
  const url = '/api/auth/user/login-with-otp';
  const base = key(url, { email_phone_number: '08031234567' });
  assert.equal(key(url, { email_phone_number: '+234 803 123 4567', phone: 'random' }), base);
  const login = '/api/auth/email/login';
  assert.equal(key(login, { email: 'A@b.com', email_phone_number: 'random' }), key(login, { email: 'a@b.com' }));
  assert.notEqual(refreshRateLimitKey({ body: { refresh_token: 'a' }, ip: '1' }), refreshRateLimitKey({ body: { refresh_token: 'b' }, ip: '1' }));
});

test('a rider cannot delete their account in the middle of a trip', async () => {
  const rider = await h.makeUser();
  await h.makeRide(rider, await h.makeDriver(), { status: 'in-progress' });
  const r = await h.api('DELETE', '/api/auth/user/delete/account', { as: rider, body: {} });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.ok(await h.models.User.exists({ _id: rider.id }));
});
