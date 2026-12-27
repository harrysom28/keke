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
