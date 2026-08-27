'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RegistryClient,
  findLocalDigest,
  findNewerTag,
  parseBearerChallenge,
  parseImageReference,
  platformDigestFromIndex,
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

test('selects the host platform digest from a multi-platform index', () => {
  const index = {
    manifests: [
      { digest: 'sha256:attestation', platform: { os: 'unknown', architecture: 'unknown' } },
      { digest: 'sha256:amd64', platform: { os: 'linux', architecture: 'amd64' } },
      { digest: 'sha256:arm64', platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
    ],
  };
  assert.equal(platformDigestFromIndex(index, { os: 'linux', architecture: 'x86_64' }), 'sha256:amd64');
  assert.equal(platformDigestFromIndex(index, { os: 'linux', architecture: 'aarch64' }), 'sha256:arm64');
  assert.equal(platformDigestFromIndex(index, { os: 'windows', architecture: 'amd64' }), null);
});

test('accepts a matching platform manifest when the registry reports an index digest', async () => {
  const client = new RegistryClient();
  client.manifestDigest = async () => 'sha256:index';
  client.manifestPlatformDigest = async (_reference, _tag, platform) => {
    assert.deepEqual(platform, { architecture: 'amd64', os: 'linux', variant: undefined });
    return 'sha256:amd64';
  };
  const result = await client.check(parseImageReference('example/app:latest'), {
    __repoDigests: ['example/app@sha256:amd64'],
    __architecture: 'amd64',
    __os: 'linux',
  });
  assert.equal(result.status, 'current');
  assert.equal(result.remoteDigest, 'sha256:index');
});

test('still reports a changed platform manifest as a new image', async () => {
  const client = new RegistryClient();
  client.manifestDigest = async () => 'sha256:new-index';
  client.manifestPlatformDigest = async () => 'sha256:new-amd64';
  const result = await client.check(parseImageReference('example/app:latest'), {
    __repoDigests: ['example/app@sha256:old-amd64'],
    __architecture: 'amd64',
    __os: 'linux',
  });
  assert.equal(result.status, 'update');
  assert.equal(result.updateKind, 'digest');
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
