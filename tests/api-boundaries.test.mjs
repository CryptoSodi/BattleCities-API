import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { dispatch } = require('../dist/src/app');
const { withCors } = require('../dist/src/middleware/cors');
const rate = require('../dist/src/services/rateLimiter');
const request = (route, headers, input) => new Request('https://api.example.test/api/' + route, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(input),
});

test('production browser writes enforce exact HTTPS origins before invoking handlers', async () => {
  const old = process.env.NODE_ENV;
  const web = process.env.BATTLECITY_WEB_ORIGINS;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.BATTLECITY_WEB_ORIGINS;
    const ok = () => new Response(null, { status: 204 });
    for (const origin of ['https://play.battlecities.com','https://cherry.battlecities.com','https://admin.battlecities.com','https://www.battlecities.com']) {
      const response = await withCors(request('session', { origin }, {}), ok);
      assert.equal(response.status, 204);
      assert.equal(response.headers.get('access-control-allow-origin'), origin);
    }
    for (const headers of [{ origin: 'http://play.battlecities.com' }, { origin: 'https://preview.battlecities.com' },
      { origin: 'http://admin.battlecities.com' }, { origin: 'https://admin.battlecities.com.example' },
      { origin: 'http://localhost:1234' }, { cookie: 'fixture=1', 'content-type': 'text/plain' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }]) {
      const response = await withCors(request('session', headers, {}), () => assert.fail('write was dispatched'));
      assert.equal(response.status, 403);
      assert.equal(response.headers.has('access-control-allow-origin'), false);
    }
    assert.equal((await withCors(request('session', {}, {}), ok)).status, 204);
  } finally {
    if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old;
    if (web !== undefined) process.env.BATTLECITY_WEB_ORIGINS = web;
  }
});

test('production Command Center can read the signed-out session and preflight wallet login', async () => {
  const old = process.env.NODE_ENV;
  const web = process.env.BATTLECITY_WEB_ORIGINS;
  const origin = 'https://admin.battlecities.com';
  const api = 'https://api.battlecities.com/api/';
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.BATTLECITY_WEB_ORIGINS;
    for (const [route, method] of [['admin/session', 'GET'], ['session', 'PUT'], ['session', 'POST']]) {
      const preflight = await dispatch(new Request(api + route, { method: 'OPTIONS', headers: {
        origin, 'access-control-request-method': method, 'access-control-request-headers': 'content-type',
      } }));
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
      assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
      assert.ok(preflight.headers.get('access-control-allow-methods').split(',').includes(method));
      assert.match(preflight.headers.get('access-control-allow-headers'), /\bcontent-type\b/i);
    }
    const session = await dispatch(new Request(api + 'admin/session', {
      headers: { origin, 'content-type': 'application/json' },
    }));
    assert.equal(session.status, 401);
    assert.equal(session.headers.get('access-control-allow-origin'), origin);
    assert.equal(session.headers.get('access-control-allow-credentials'), 'true');
    assert.equal((await session.json()).authenticated, false);

    // An explicit list replaces the defaults, even for the official dashboard.
    process.env.BATTLECITY_WEB_ORIGINS = 'https://play.battlecities.com';
    const denied = await withCors(request('session', { origin }, {}), () => assert.fail('write was dispatched'));
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.has('access-control-allow-origin'), false);
  } finally {
    if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old;
    if (web === undefined) delete process.env.BATTLECITY_WEB_ORIGINS; else process.env.BATTLECITY_WEB_ORIGINS = web;
  }
});

test('Web, Android/Seeker and PSG1 cookie transports can start and retry unranked play', async () => {
  process.env.NODE_ENV = 'test';
  process.env.BATTLECITY_STORAGE_MODE = 'local';
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-transports-'));
  for (const key of ['PLAYER','SESSION','ECONOMY','LEDGER','MATCH','SEASON']) process.env['BATTLECITY_' + key + '_DIR'] = path.join(dir,key);
  process.env.BATTLECITY_REFERRALS_FILE = path.join(dir,'referrals.json');
  try {
    for (const headers of [{ origin: 'https://play.battlecities.com' }, { 'user-agent': 'Android Seeker' }, { 'user-agent': 'PSG1' }]) {
      const session = await dispatch(request('session', headers, { provider: 'guest' }));
      assert.equal(session.status, 201);
      const auth = { ...headers, cookie: session.headers.get('set-cookie').split(';')[0] };
      const input = { expectedPlayerId: (await session.json()).playerId, tankTier: 0, requestId: randomUUID() };
      for (const retry of [false, true]) {
        const fuel = await dispatch(request('economy/fuel/consume', auth, input));
        assert.equal(fuel.status, 200);
        assert.equal((await fuel.json()).idempotent, retry);
      }
      const response = await dispatch(request('matches/submit', auth, { mode: 'single', levelNumber: 1, score: 100, won: false }));
      assert.equal((await response.json()).result.validationStatus, 'unranked');
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('local limits preserve active windows at capacity and reject unknown buckets', async t => {
  process.env.BATTLECITY_STORAGE_MODE = 'local';
  process.env.NODE_ENV = 'test';
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.equal(await rate.allow('unknown', 'key'), false);
  for (let i = 0; i < 30; i++) assert.equal(await rate.allow('shop-purchase-track','owner'), true);
  for (let i = 0; i < 10001; i++) await rate.allow('presence-heartbeat', 'visitor-' + i);
  assert.equal(await rate.allow('shop-purchase-track','owner'), false);
  now += 60001;
  assert.equal(await rate.allow('shop-purchase-track','owner'), true);
});
