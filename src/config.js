'use strict';

const path = require('node:path');

function bool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function integer(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(parsed)));
}

function cleanUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function parseRegistryCredentials(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('must be an object');
    return parsed;
  } catch (error) {
    throw new Error(`REGISTRY_CREDENTIALS_JSON is invalid: ${error.message}`);
  }
}

function loadConfig(env = process.env) {
  const authServiceUrl = cleanUrl(env.AUTH_SERVICE_URL || 'http://auth-service:3100');
  return {
    port: integer(env.PORT, 3000, 1, 65535),
    nodeEnv: env.NODE_ENV || 'development',
    dataDir: env.DATA_DIR || (env.NODE_ENV === 'production' ? '/data' : path.join(process.cwd(), 'data')),
    dockerSocketPath: env.DOCKER_SOCKET_PATH || '/var/run/docker.sock',
    refreshIntervalMinutes: integer(env.REFRESH_INTERVAL_MINUTES, 60, 0, 10080),
    refreshOnStart: bool(env.REFRESH_ON_START, true),
    registryTimeoutMs: integer(env.REGISTRY_TIMEOUT_MS, 15000, 1000, 120000),
    registryConcurrency: integer(env.REGISTRY_CONCURRENCY, 5, 1, 20),
    registryCredentials: parseRegistryCredentials(env.REGISTRY_CREDENTIALS_JSON),
    insecureRegistryHosts: new Set(String(env.INSECURE_REGISTRY_HOSTS || '')
      .split(',').map((item) => item.trim()).filter(Boolean)),
    refetchApiKey: String(env.REFETCH_API_KEY || ''),
    authDisabled: bool(env.AUTH_DISABLED, false),
    authAppName: env.AUTH_APP_NAME || env.APP_NAME || 'wud',
    authAppLabel: env.AUTH_APP_LABEL || env.APP_LABEL || 'Docker Updates',
    authCookieName: env.AUTH_COOKIE_NAME || `${env.AUTH_APP_NAME || env.APP_NAME || 'wud'}_auth_token`,
    authServiceUrl,
    authServicePublicUrl: cleanUrl(env.AUTH_SERVICE_PUBLIC_URL || 'https://auth.chempner.ch'),
    jwtSecret: String(env.JWT_SECRET || ''),
    secureCookies: env.SECURE_COOKIES === undefined || env.SECURE_COOKIES === ''
      ? null
      : bool(env.SECURE_COOKIES),
    sessionMaxAgeSeconds: integer(env.SESSION_MAX_AGE_DAYS, 30, 1, 365) * 86400,
    authStatusCacheSeconds: integer(env.AUTH_STATUS_CACHE_SECONDS, 30, 0, 300),
  };
}

module.exports = { bool, cleanUrl, integer, loadConfig, parseRegistryCredentials };
