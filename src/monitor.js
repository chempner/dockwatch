'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseImageReference } = require('./registry');

class UpdateMonitor {
  constructor({ docker, registry, dataDir, intervalMinutes = 60, concurrency = 5 }) {
    this.docker = docker;
    this.registry = registry;
    this.dataDir = dataDir;
    this.intervalMinutes = intervalMinutes;
    this.concurrency = concurrency;
    this.stateFile = path.join(dataDir, 'state.json');
    this.timer = null;
    this.inFlight = null;
    this.state = this.loadState();
  }

  emptyState() {
    return {
      status: 'idle',
      trigger: null,
      lastStartedAt: null,
      lastCompletedAt: null,
      nextScheduledAt: null,
      error: null,
      summary: { total: 0, updates: 0, current: 0, pinned: 0, ignored: 0, unknown: 0, errors: 0 },
      containers: [],
    };
  }

  loadState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return { ...this.emptyState(), ...parsed, status: 'idle', nextScheduledAt: null };
    } catch {
      return this.emptyState();
    }
  }

  saveState() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tempFile = `${this.stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tempFile, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tempFile, this.stateFile);
  }

  publicState() {
    return JSON.parse(JSON.stringify(this.state));
  }

  schedule() {
    if (this.timer) clearTimeout(this.timer);
    if (this.intervalMinutes <= 0) {
      this.state.nextScheduledAt = null;
      return;
    }
    const delay = this.intervalMinutes * 60 * 1000;
    this.state.nextScheduledAt = new Date(Date.now() + delay).toISOString();
    this.timer = setTimeout(() => {
      this.refresh('schedule').catch((error) => console.error('[monitor] Scheduled refresh failed:', error));
    }, delay);
    this.timer.unref?.();
  }

  start({ refreshOnStart = true } = {}) {
    this.schedule();
    if (refreshOnStart) {
      this.refresh('startup').catch((error) => console.error('[monitor] Initial refresh failed:', error));
    }
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  refresh(trigger = 'manual') {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runRefresh(trigger).finally(() => {
      this.inFlight = null;
      this.schedule();
    });
    return this.inFlight;
  }

  async runRefresh(trigger) {
    const startedAt = new Date().toISOString();
    this.state = {
      ...this.state,
      status: 'refreshing',
      trigger,
      lastStartedAt: startedAt,
      error: null,
    };

    try {
      const containers = await this.docker.listContainers();
      const referenceChecks = new Map();
      const tasks = containers.map((container) => async () => {
        if (!container.watched) return presentContainer(container, { status: 'ignored', message: 'Disabled by container label' });
        if (container.inspectError) return presentContainer(container, { status: 'error', message: container.inspectError });

        let reference;
        try {
          reference = parseImageReference(container.imageRef);
        } catch (error) {
          return presentContainer(container, { status: 'error', message: error.message });
        }

        const checkKey = [
          reference.original,
          ...container.localRepoDigests,
          container.os || '',
          container.architecture || '',
          container.variant || '',
          container.labels['wud.tag.include'] || '',
          container.labels['wud.tag.exclude'] || '',
        ].join('|');
        let checkPromise = referenceChecks.get(checkKey);
        if (!checkPromise) {
          checkPromise = this.registry.check(reference, {
            ...container.labels,
            __repoDigests: container.localRepoDigests,
            __architecture: container.architecture,
            __os: container.os,
            __variant: container.variant,
          });
          referenceChecks.set(checkKey, checkPromise);
        }

        try {
          const result = await checkPromise;
          return presentContainer(container, result, reference);
        } catch (error) {
          return presentContainer(container, { status: 'error', message: friendlyRegistryError(error) }, reference);
        }
      });

      const results = await runLimited(tasks, this.concurrency);
      results.sort((left, right) => {
        const priority = { update: 0, error: 1, unknown: 2, current: 3, pinned: 4, ignored: 5 };
        return (priority[left.status] - priority[right.status]) || left.project.localeCompare(right.project) || left.name.localeCompare(right.name);
      });
      this.state = {
        ...this.state,
        status: 'idle',
        lastCompletedAt: new Date().toISOString(),
        error: null,
        summary: summarize(results),
        containers: results,
      };
      this.saveState();
      return this.publicState();
    } catch (error) {
      this.state = {
        ...this.state,
        status: 'error',
        lastCompletedAt: new Date().toISOString(),
        error: error.message,
      };
      try { this.saveState(); } catch (saveError) { console.error('[monitor] Could not save failed state:', saveError); }
      return this.publicState();
    }
  }
}

function presentContainer(container, result, reference = null) {
  return {
    id: container.id,
    shortId: container.shortId,
    name: container.name,
    displayName: container.displayName || container.name,
    project: container.project,
    service: container.service,
    image: container.imageRef,
    repository: reference?.canonicalRepository || null,
    architecture: container.architecture,
    os: container.os,
    variant: container.variant,
    runtimeStatus: container.runtimeStatus,
    health: container.health,
    status: result.status,
    updateKind: result.updateKind || null,
    localTag: result.localTag || reference?.tag || null,
    remoteTag: result.remoteTag || null,
    localDigest: shortenDigest(result.localDigest),
    remoteDigest: shortenDigest(result.remoteDigest),
    message: result.message || null,
  };
}

function shortenDigest(value) {
  if (!value) return null;
  const [algorithm, digest] = String(value).split(':');
  return digest ? `${algorithm}:${digest.slice(0, 12)}` : String(value).slice(0, 20);
}

function summarize(containers) {
  const summary = { total: containers.length, updates: 0, current: 0, pinned: 0, ignored: 0, unknown: 0, errors: 0 };
  for (const container of containers) {
    if (container.status === 'update') summary.updates += 1;
    else if (container.status === 'error') summary.errors += 1;
    else if (Object.hasOwn(summary, container.status)) summary[container.status] += 1;
  }
  return summary;
}

async function runLimited(tasks, limit) {
  const results = new Array(tasks.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= tasks.length) return;
      results[index] = await tasks[index]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, Math.max(1, tasks.length)) }, worker));
  return results;
}

function friendlyRegistryError(error) {
  if (error?.name === 'TimeoutError') return 'Registry request timed out';
  if (error?.name === 'AbortError') return 'Registry request timed out';
  return error?.message || 'Registry check failed';
}

module.exports = { UpdateMonitor, friendlyRegistryError, presentContainer, runLimited, shortenDigest, summarize };
