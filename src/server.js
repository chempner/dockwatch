'use strict';

const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { loadConfig } = require('./config');
const { DockerClient } = require('./docker');
const { RegistryClient } = require('./registry');
const { UpdateMonitor } = require('./monitor');
const { createAuth, presentedApiKey, safeEqual } = require('./auth');

function createApp(overrides = {}) {
  const config = overrides.config || loadConfig();
  const docker = overrides.docker || new DockerClient(config.dockerSocketPath);
  const registry = overrides.registry || new RegistryClient({
    credentials: config.registryCredentials,
    insecureHosts: config.insecureRegistryHosts,
    timeoutMs: config.registryTimeoutMs,
  });
  const monitor = overrides.monitor || new UpdateMonitor({
    docker,
    registry,
    dataDir: config.dataDir,
    intervalMinutes: config.refreshIntervalMinutes,
    concurrency: config.registryConcurrency,
  });
  const auth = overrides.auth || createAuth(config);
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    next();
  });
  app.use(express.json({ limit: '64kb' }));
  app.use(cookieParser());

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'dockwatch', monitor: monitor.state.status });
  });

  app.get('/api/config', (_req, res) => {
    res.json({
      appName: config.authAppLabel,
      authDisabled: config.authDisabled,
      authServicePublicUrl: config.authServicePublicUrl,
      intervalMinutes: config.refreshIntervalMinutes,
      apiKeyConfigured: Boolean(config.refetchApiKey),
    });
  });

  app.post('/api/auth/login', async (req, res) => {
    const result = await auth.login(req);
    if (result.token) auth.setCookie(req, res, result.token);
    res.status(result.status).json(result.body);
  });

  app.post('/api/auth/logout', (req, res) => {
    auth.clearCookie(req, res);
    res.json({ ok: true });
  });

  app.get('/api/auth/token-login', (req, res) => {
    const token = String(req.query.t || req.query.token || '');
    const claims = auth.claimsFromToken(token);
    if (!claims || !auth.hasAppAccess(claims)) return res.redirect('/?login=failed');
    auth.setCookie(req, res, token);
    return res.redirect('/');
  });

  app.get('/api/auth/me', auth.middleware, (req, res) => {
    res.json({ user: req.user, app: { name: config.authAppName, label: config.authAppLabel } });
  });

  app.get('/api/status', auth.middleware, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(monitor.publicState());
  });

  app.post('/api/refetch', (req, res, next) => {
    const key = presentedApiKey(req);
    if (config.refetchApiKey && safeEqual(key, config.refetchApiKey)) {
      req.machineCredential = true;
      return next();
    }
    return auth.middleware(req, res, next);
  }, (req, res) => {
    if (monitor.inFlight) {
      return res.status(202).json({ ok: true, accepted: false, status: 'already_refreshing', statusUrl: '/api/status' });
    }
    const trigger = req.machineCredential ? 'api-key' : `user:${req.user?.username || 'unknown'}`;
    monitor.refresh(trigger).catch((error) => console.error('[monitor] Manual refresh failed:', error));
    return res.status(202).json({ ok: true, accepted: true, status: 'refreshing', statusUrl: '/api/status' });
  });

  app.use(express.static(path.join(__dirname, '..', 'public'), {
    etag: true,
    maxAge: config.nodeEnv === 'production' ? '5m' : 0,
    index: 'index.html',
  }));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'API endpoint not found' }));
  app.get('*splat', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

  app.use((error, _req, res, _next) => {
    console.error('[server]', error);
    res.status(500).json({ error: 'Internal server error' });
  });

  return { app, auth, config, monitor };
}

if (require.main === module) {
  const { app, config, monitor } = createApp();
  if (!config.authDisabled && !config.jwtSecret) {
    console.warn('[auth] JWT_SECRET is missing; Authservice tokens cannot be verified.');
  }
  if (!config.refetchApiKey) {
    console.warn('[api] REFETCH_API_KEY is missing; machine-triggered refreshes are disabled.');
  }
  const server = app.listen(config.port, () => {
    console.log(`[server] Dockwatch listening on port ${config.port}`);
    monitor.start({ refreshOnStart: config.refreshOnStart });
  });
  const shutdown = () => {
    monitor.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp };
