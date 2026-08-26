'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createApp } = require('../src/server');

function fixture() {
  let refreshes = 0;
  const monitor = {
    state: { status: 'idle' },
    inFlight: null,
    publicState: () => ({ status: 'idle', summary: { total: 0 }, containers: [] }),
    refresh: async () => { refreshes += 1; },
  };
  const auth = {
    login: async () => ({ status: 401, body: { error: 'no' } }),
    setCookie: () => {}, clearCookie: () => {}, claimsFromToken: () => null, hasAppAccess: () => false,
    middleware: (_req, res) => res.status(401).json({ error: 'Authentication required' }),
  };
  const config = {
    nodeEnv: 'test', authAppLabel: 'Docker Updates', authAppName: 'wud', authDisabled: false,
    authServicePublicUrl: 'https://auth.example', refreshIntervalMinutes: 60, refetchApiKey: 'machine-secret',
  };
  const built = createApp({ config, monitor, auth, docker: {}, registry: {} });
  return { ...built, refreshCount: () => refreshes };
}

async function withServer(run) {
  const built = fixture();
  const server = built.app.listen(0);
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${server.address().port}`, built);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

test('health is public and status is protected', async () => withServer(async (baseUrl) => {
  assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/status`)).status, 401);
}));

test('the machine key can trigger but a wrong key cannot', async () => withServer(async (baseUrl, built) => {
  const accepted = await fetch(`${baseUrl}/api/refetch`, { method: 'POST', headers: { 'x-api-key': 'machine-secret' } });
  assert.equal(accepted.status, 202);
  assert.equal(built.refreshCount(), 1);

  const rejected = await fetch(`${baseUrl}/api/refetch`, { method: 'POST', headers: { 'x-api-key': 'wrong' } });
  assert.equal(rejected.status, 401);
  assert.equal(built.refreshCount(), 1);
}));
