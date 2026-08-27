'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UpdateMonitor, runLimited, shortenDigest, summarize } = require('../src/monitor');

test('limits concurrent work and preserves result order', async () => {
  let active = 0;
  let peak = 0;
  const tasks = Array.from({ length: 8 }, (_, index) => async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return index;
  });
  assert.deepEqual(await runLimited(tasks, 3), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(peak, 3);
});

test('summarizes monitor states', () => {
  const result = summarize([
    { status: 'update' }, { status: 'current' }, { status: 'error' },
    { status: 'unknown' }, { status: 'pinned' }, { status: 'ignored' },
  ]);
  assert.deepEqual(result, { total: 6, updates: 1, current: 1, pinned: 1, ignored: 1, unknown: 1, errors: 1 });
  assert.equal(shortenDigest('sha256:1234567890abcdef'), 'sha256:1234567890ab');
});

test('passes the running image platform into registry checks', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dockwatch-monitor-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let receivedLabels = null;
  const monitor = new UpdateMonitor({
    dataDir,
    concurrency: 1,
    docker: {
      listContainers: async () => [{
        id: 'container-id', shortId: 'container-id', name: 'app', displayName: 'App', project: 'test', service: 'app',
        imageRef: 'example/app:latest', localRepoDigests: ['example/app@sha256:platform'], labels: {}, watched: true,
        architecture: 'amd64', os: 'linux', variant: null, runtimeStatus: 'Up', health: null,
      }],
    },
    registry: {
      check: async (_reference, labels) => {
        receivedLabels = labels;
        return { status: 'current', localTag: 'latest', remoteTag: 'latest', localDigest: 'sha256:platform', remoteDigest: 'sha256:index' };
      },
    },
  });

  await monitor.runRefresh('test');
  assert.equal(receivedLabels.__architecture, 'amd64');
  assert.equal(receivedLabels.__os, 'linux');
  assert.equal(receivedLabels.__variant, null);
});
