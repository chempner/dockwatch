'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');

test('empty cookie setting keeps protocol auto-detection enabled', () => {
  assert.equal(loadConfig({ SECURE_COOKIES: '' }).secureCookies, null);
  assert.equal(loadConfig({ SECURE_COOKIES: 'true' }).secureCookies, true);
  assert.equal(loadConfig({ SECURE_COOKIES: 'false' }).secureCookies, false);
});
