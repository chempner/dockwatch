'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { createAuth, presentedApiKey, safeEqual } = require('../src/auth');

test('compares API keys without accepting blanks', () => {
  assert.equal(safeEqual('secret', 'secret'), true);
  assert.equal(safeEqual('secret', 'other'), false);
  assert.equal(safeEqual('', ''), false);
});

test('reads API keys from supported headers', () => {
  assert.equal(presentedApiKey({ get: (name) => name === 'x-api-key' ? 'one' : '' }), 'one');
  assert.equal(presentedApiKey({ get: (name) => name === 'authorization' ? 'Bearer two' : '' }), 'two');
});

test('session cookie security follows the public request protocol', () => {
  const auth = createAuth({ secureCookies: null, sessionMaxAgeSeconds: 86400 });
  const options = [];
  const res = { cookie: (_name, _token, cookieOptions) => options.push(cookieOptions) };

  auth.setCookie({ get: () => '', protocol: 'http' }, res, 'token');
  auth.setCookie({
    get: (name) => name === 'x-forwarded-proto' ? 'https' : '',
    protocol: 'http',
  }, res, 'token');

  assert.equal(options[0].secure, false);
  assert.equal(options[1].secure, true);
  assert.equal(options[0].httpOnly, true);
  assert.equal(options[0].sameSite, 'lax');
});

test('accepts Authservice public session users without repeated app claims', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({
    valid: true,
    user: { sub: '42', username: 'noe', display_name: 'Noe' },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const auth = createAuth({
      jwtSecret: 'shared-secret', authAppName: 'wud', authServiceUrl: 'https://auth.example',
      authStatusCacheSeconds: 30,
    });
    const token = jwt.sign({ sub: '42', username: 'noe', apps: ['wud'] }, 'shared-secret', { algorithm: 'HS256' });
    assert.deepEqual(await auth.verifySession(token), {
      id: '42', username: 'noe', displayName: 'Noe', isAdmin: false,
    });
  } finally {
    global.fetch = originalFetch;
  }
});
