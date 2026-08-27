'use strict';

const http = require('node:http');

class DockerClient {
  constructor(socketPath) {
    this.socketPath = socketPath;
  }

  request(pathname) {
    return new Promise((resolve, reject) => {
      const request = http.request({ socketPath: this.socketPath, path: pathname, method: 'GET' }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (response.statusCode < 200 || response.statusCode >= 300) {
            return reject(new Error(`Docker API returned ${response.statusCode}: ${raw.slice(0, 240)}`));
          }
          if (!raw) return resolve(null);
          if (pathname === '/_ping') return resolve(raw);
          try {
            return resolve(JSON.parse(raw));
          } catch (error) {
            return reject(new Error(`Docker API returned invalid JSON: ${error.message}`));
          }
        });
      });
      request.setTimeout(10000, () => request.destroy(new Error('Docker API request timed out')));
      request.on('error', (error) => reject(new Error(`Cannot reach Docker at ${this.socketPath}: ${error.message}`)));
      request.end();
    });
  }

  async ping() {
    await this.request('/_ping');
    return true;
  }

  async listContainers() {
    const containers = await this.request('/containers/json?all=0');
    return Promise.all(containers.map(async (container) => {
      let image = null;
      try {
        image = await this.request(`/images/${encodeURIComponent(container.ImageID)}/json`);
      } catch (error) {
        image = { inspectError: error.message };
      }
      const labels = container.Labels || {};
      const explicitlyIgnored = String(labels['wud.watch'] ?? labels['dockwatch.watch'] ?? '').toLowerCase() === 'false';
      return {
        id: container.Id,
        shortId: container.Id.slice(0, 12),
        name: String(container.Names?.[0] || container.Id.slice(0, 12)).replace(/^\//, ''),
        displayName: labels['wud.display.name'] || labels['dockwatch.display.name'] || String(container.Names?.[0] || '').replace(/^\//, ''),
        imageRef: container.Image,
        imageId: container.ImageID,
        createdAt: image?.Created || new Date(container.Created * 1000).toISOString(),
        state: container.State,
        runtimeStatus: container.Status,
        health: healthFromStatus(container.Status),
        project: labels['com.docker.compose.project'] || 'Standalone',
        service: labels['com.docker.compose.service'] || null,
        labels,
        watched: !explicitlyIgnored,
        localRepoDigests: Array.isArray(image?.RepoDigests) ? image.RepoDigests : [],
        localRepoTags: Array.isArray(image?.RepoTags) ? image.RepoTags : [],
        architecture: image?.Architecture || null,
        os: image?.Os || null,
        variant: image?.Variant || null,
        inspectError: image?.inspectError || null,
      };
    }));
  }
}

function healthFromStatus(status) {
  const match = String(status || '').match(/\((healthy|unhealthy|health: starting)\)/i);
  if (!match) return null;
  if (match[1].toLowerCase() === 'health: starting') return 'starting';
  return match[1].toLowerCase();
}

module.exports = { DockerClient, healthFromStatus };
