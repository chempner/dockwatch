'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  findLocalDigest,
  findNewerTag,
  parseBearerChallenge,
  parseImageReference,
} = require('../src/registry');

test('parses Docker Hub shorthand and explicit registries', () => {
  assert.equal(parseImageReference('nginx:1.27').canonicalRepository, 'docker.io/library/nginx');
  assert.equal(parseImageReference('linuxserver/sonarr:latest').repository, 'linuxserver/sonarr');
  const ghcr = parseImageReference('ghcr.io/example/app:v2.4.1');
  assert.equal(ghcr.registry, 'ghcr.io');
  assert.equal(ghcr.repository, 'example/app');
  assert.equal(ghcr.tag, 'v2.4.1');
});

test('recognizes digest-pinned images', () => {
  const reference = parseImageReference('alpine@sha256:abcdef');
  assert.equal(reference.pinned, true);
  assert.equal(reference.digest, 'sha256:abcdef');
});

test('finds only a digest belonging to the same repository', () => {
  const reference = parseImageReference('nginx:latest');
  assert.equal(findLocalDigest(reference, ['nginx@sha256:abc']), 'sha256:abc');
  assert.equal(findLocalDigest(reference, ['redis@sha256:def']), null);
});

test('finds the newest tag with the same shape', () => {
  assert.equal(findNewerTag('v1.2.3', ['latest', 'v1.2.4', 'v2.0.0', '1.9.0']), 'v2.0.0');
  assert.equal(findNewerTag('1.2.3-alpine', ['1.2.4', '1.2.5-alpine', '1.3.0-bookworm']), '1.2.5-alpine');
  assert.equal(findNewerTag('latest', ['1.0.0']), null);
});

test('honors WUD include and exclude patterns', () => {
  const tags = ['1.2.4-alpine', '1.3.0-alpine', '2.0.0-alpine'];
  assert.equal(findNewerTag('1.2.3-alpine', tags, '^1\\.', '1\\.3\\.'), '1.2.4-alpine');
});

test('parses bearer registry challenges', () => {
  assert.deepEqual(
    parseBearerChallenge('Bearer realm="https://auth.example/token",service="registry.example",scope="repository:team/app:pull"'),
    { realm: 'https://auth.example/token', service: 'registry.example', scope: 'repository:team/app:pull' },
  );
});
