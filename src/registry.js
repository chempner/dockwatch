'use strict';

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

function parseImageReference(input) {
  const original = String(input || '').trim();
  if (!original) throw new Error('Image reference is empty');

  const at = original.lastIndexOf('@');
  const digest = at >= 0 ? original.slice(at + 1) : null;
  const withoutDigest = at >= 0 ? original.slice(0, at) : original;
  const lastSlash = withoutDigest.lastIndexOf('/');
  const lastColon = withoutDigest.lastIndexOf(':');
  const hasTag = lastColon > lastSlash;
  const tag = hasTag ? withoutDigest.slice(lastColon + 1) : 'latest';
  const name = hasTag ? withoutDigest.slice(0, lastColon) : withoutDigest;
  const parts = name.split('/');
  const first = parts[0];
  const explicitRegistry = parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost');
  const registry = explicitRegistry ? parts.shift() : 'docker.io';
  let repository = parts.join('/');
  if (!explicitRegistry) repository = name;
  if (registry === 'docker.io' && !repository.includes('/')) repository = `library/${repository}`;

  return {
    original,
    registry,
    apiHost: registry === 'docker.io' ? 'registry-1.docker.io' : registry,
    repository,
    tag,
    digest,
    pinned: Boolean(digest),
    canonicalRepository: `${registry}/${repository}`,
  };
}

function repoDigestValue(repoDigest) {
  const index = String(repoDigest || '').lastIndexOf('@');
  return index >= 0 ? repoDigest.slice(index + 1) : null;
}

function normalizeRepository(value) {
  try {
    return parseImageReference(String(value).split('@')[0]).canonicalRepository;
  } catch {
    return '';
  }
}

function findLocalDigest(reference, repoDigests) {
  const exact = repoDigests.find((entry) => normalizeRepository(entry) === reference.canonicalRepository);
  return repoDigestValue(exact);
}

function versionShape(tag) {
  const match = String(tag || '').match(/^(.*?)(\d+)\.(\d+)(?:\.(\d+))?(.*)$/);
  if (!match) return null;
  return {
    prefix: match[1],
    values: [Number(match[2]), Number(match[3]), Number(match[4] || 0)],
    segments: match[4] === undefined ? 2 : 3,
    suffix: match[5],
  };
}

function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

function findNewerTag(currentTag, tags, includePattern, excludePattern) {
  const current = versionShape(currentTag);
  if (!current) return null;
  let include = null;
  let exclude = null;
  try {
    if (includePattern) include = new RegExp(includePattern);
    if (excludePattern) exclude = new RegExp(excludePattern);
  } catch (error) {
    throw new Error(`Invalid WUD tag regular expression: ${error.message}`);
  }

  const candidates = [];
  for (const tag of tags) {
    include?.lastIndex && (include.lastIndex = 0);
    exclude?.lastIndex && (exclude.lastIndex = 0);
    if (include && !include.test(tag)) continue;
    if (exclude && exclude.test(tag)) continue;
    const parsed = versionShape(tag);
    if (!parsed || parsed.segments !== current.segments) continue;
    if (!include && (parsed.prefix !== current.prefix || parsed.suffix !== current.suffix)) continue;
    if (compareVersions(parsed.values, current.values) > 0) candidates.push({ tag, values: parsed.values });
  }
  candidates.sort((a, b) => compareVersions(b.values, a.values));
  return candidates[0]?.tag || null;
}

class RegistryClient {
  constructor({ credentials = {}, insecureHosts = new Set(), timeoutMs = 15000 } = {}) {
    this.credentials = credentials;
    this.insecureHosts = insecureHosts;
    this.timeoutMs = timeoutMs;
    this.tokens = new Map();
  }

  baseUrl(reference) {
    const scheme = this.insecureHosts.has(reference.registry) || this.insecureHosts.has(reference.apiHost) ? 'http' : 'https';
    return `${scheme}://${reference.apiHost}`;
  }

  credential(reference) {
    return this.credentials[reference.registry] || this.credentials[reference.apiHost] || null;
  }

  async fetchWithTimeout(url, options = {}) {
    const signal = AbortSignal.timeout(this.timeoutMs);
    return fetch(url, { redirect: 'follow', ...options, signal });
  }

  async request(reference, pathname, options = {}) {
    const url = `${this.baseUrl(reference)}${pathname}`;
    const scope = `repository:${reference.repository}:pull`;
    const cacheKey = `${reference.registry}|${scope}`;
    const headers = { ...(options.headers || {}) };
    const cachedToken = this.tokens.get(cacheKey);
    if (cachedToken) headers.authorization = `Bearer ${cachedToken}`;

    let response = await this.fetchWithTimeout(url, { ...options, headers });
    if (response.status !== 401) return response;

    const challenge = response.headers.get('www-authenticate') || '';
    await response.body?.cancel();
    if (/^basic\s/i.test(challenge)) {
      const credential = this.credential(reference);
      if (!credential) return response;
      headers.authorization = `Basic ${Buffer.from(`${credential.username || credential.login || ''}:${credential.password || credential.token || ''}`).toString('base64')}`;
      return this.fetchWithTimeout(url, { ...options, headers });
    }

    const bearer = parseBearerChallenge(challenge);
    if (!bearer.realm) return response;
    const tokenUrl = new URL(bearer.realm);
    if (bearer.service) tokenUrl.searchParams.set('service', bearer.service);
    tokenUrl.searchParams.set('scope', bearer.scope || scope);
    const tokenHeaders = {};
    const credential = this.credential(reference);
    if (credential) {
      tokenHeaders.authorization = `Basic ${Buffer.from(`${credential.username || credential.login || ''}:${credential.password || credential.token || ''}`).toString('base64')}`;
    }
    const tokenResponse = await this.fetchWithTimeout(tokenUrl, { headers: tokenHeaders });
    if (!tokenResponse.ok) throw new Error(`Registry token service returned ${tokenResponse.status}`);
    const tokenBody = await tokenResponse.json();
    const token = tokenBody.token || tokenBody.access_token;
    if (!token) throw new Error('Registry token service returned no token');
    this.tokens.set(cacheKey, token);
    headers.authorization = `Bearer ${token}`;
    return this.fetchWithTimeout(url, { ...options, headers });
  }

  async manifestDigest(reference, tag = reference.tag) {
    const pathname = `/v2/${reference.repository}/manifests/${encodeURIComponent(tag)}`;
    let response = await this.request(reference, pathname, {
      method: 'HEAD',
      headers: { accept: MANIFEST_ACCEPT },
    });
    if (response.status === 405 || (response.ok && !response.headers.get('docker-content-digest'))) {
      response = await this.request(reference, pathname, {
        method: 'GET',
        headers: { accept: MANIFEST_ACCEPT },
      });
    }
    if (!response.ok) throw new Error(`Registry returned ${response.status} for ${reference.repository}:${tag}`);
    const digest = response.headers.get('docker-content-digest');
    if (!digest) throw new Error('Registry response did not include Docker-Content-Digest');
    return digest;
  }

  async listTags(reference) {
    const response = await this.request(reference, `/v2/${reference.repository}/tags/list?n=1000`, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`Registry returned ${response.status} while listing tags`);
    const data = await response.json();
    return Array.isArray(data.tags) ? data.tags : [];
  }

  async check(reference, labels = {}) {
    if (reference.pinned) {
      return { status: 'pinned', localTag: reference.digest, remoteTag: reference.digest, remoteDigest: reference.digest };
    }

    const localDigest = findLocalDigest(reference, labels.__repoDigests || []);
    let remoteDigest = await this.manifestDigest(reference);
    let remoteTag = reference.tag;
    let updateKind = null;
    const includePattern = labels['wud.tag.include'] || labels['dockwatch.tag.include'];
    const excludePattern = labels['wud.tag.exclude'] || labels['dockwatch.tag.exclude'];
    if (versionShape(reference.tag) || includePattern) {
      const tags = await this.listTags(reference);
      const newer = findNewerTag(reference.tag, tags, includePattern, excludePattern);
      if (newer) {
        remoteTag = newer;
        updateKind = 'tag';
        remoteDigest = await this.manifestDigest(reference, newer);
      }
    }

    if (updateKind === 'tag') {
      return { status: 'update', updateKind, localDigest, remoteDigest, localTag: reference.tag, remoteTag };
    }
    if (!localDigest) {
      return { status: 'unknown', localDigest: null, remoteDigest, localTag: reference.tag, remoteTag, message: 'The local image has no repository digest' };
    }
    if (localDigest !== remoteDigest) {
      return { status: 'update', updateKind: 'digest', localDigest, remoteDigest, localTag: reference.tag, remoteTag };
    }
    return { status: 'current', localDigest, remoteDigest, localTag: reference.tag, remoteTag };
  }
}

function parseBearerChallenge(value) {
  if (!/^bearer\s/i.test(value)) return {};
  const result = {};
  const body = value.replace(/^bearer\s+/i, '');
  for (const match of body.matchAll(/([a-z]+)="([^"]*)"/gi)) result[match[1].toLowerCase()] = match[2];
  return result;
}

module.exports = {
  RegistryClient,
  compareVersions,
  findLocalDigest,
  findNewerTag,
  normalizeRepository,
  parseBearerChallenge,
  parseImageReference,
  repoDigestValue,
  versionShape,
};
