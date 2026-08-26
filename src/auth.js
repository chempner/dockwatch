'use strict';

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

function createAuth(config) {
  const statusCache = new Map();

  function getToken(req) {
    const authorization = String(req.get('authorization') || '');
    if (authorization.toLowerCase().startsWith('bearer ')) return authorization.slice(7).trim();
    return req.cookies?.[config.authCookieName] || req.cookies?.auth_token || null;
  }

  function claimsFromToken(token) {
    if (!token || !config.jwtSecret) return null;
    try {
      return jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    } catch {
      return null;
    }
  }

  function hasAppAccess(claims) {
    return Boolean(claims?.is_admin || (Array.isArray(claims?.apps) && claims.apps.includes(config.authAppName)));
  }

  function userFromClaims(claims) {
    return {
      id: String(claims.sub || ''),
      username: String(claims.username || claims.sub || ''),
      displayName: String(claims.display_name || claims.username || claims.sub || 'User'),
      isAdmin: Boolean(claims.is_admin),
    };
  }

  async function verifySession(token) {
    const claims = claimsFromToken(token);
    if (!claims || !hasAppAccess(claims)) return null;
    const key = crypto.createHash('sha256').update(token).digest('base64url');
    const cached = statusCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.user;

    try {
      const response = await fetch(`${config.authServiceUrl}/api/auth/session-status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ app: config.authAppName }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return null;
      const data = await response.json();
      // Authservice enforces the requested app when it evaluates session-status;
      // its returned public user does not have to repeat the apps claim.
      if (!data.valid || !data.user) return null;
      const user = userFromClaims(data.user);
      if (statusCache.size >= 500) statusCache.delete(statusCache.keys().next().value);
      statusCache.set(key, { user, expiresAt: Date.now() + config.authStatusCacheSeconds * 1000 });
      return user;
    } catch (error) {
      // Match the other chempner.ch apps: a valid signed token keeps working during a short Authservice outage.
      console.warn(`[auth] Authservice unavailable; accepting valid local token: ${error.message}`);
      return userFromClaims(claims);
    }
  }

  async function middleware(req, res, next) {
    if (config.authDisabled) {
      req.user = { id: 'local', username: 'local', displayName: 'Local administrator', isAdmin: true };
      return next();
    }
    const user = await verifySession(getToken(req));
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    req.user = user;
    return next();
  }

  async function login(req) {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    if (!username || !password) return { status: 400, body: { error: 'Username and password are required' } };

    try {
      const response = await fetch(`${config.authServiceUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...forwardHeaders(req) },
        body: JSON.stringify({ username, password, app: config.authAppName }),
        signal: AbortSignal.timeout(10000),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) return { status: response.status, body };
      if (body.must_change_password && body.change_token) {
        const returnUrl = `${publicBaseUrl(req)}/api/auth/token-login`;
        return {
          status: 200,
          body: {
            must_change_password: true,
            redirect: `${config.authServicePublicUrl}/change-password?t=${encodeURIComponent(body.change_token)}&return=${encodeURIComponent(returnUrl)}`,
          },
        };
      }
      const token = String(body.token || '');
      const claims = claimsFromToken(token);
      if (!token || !claims || !hasAppAccess(claims)) {
        return { status: 403, body: { error: `You do not have access to ${config.authAppLabel}` } };
      }
      return { status: 200, token, body: { ok: true, user: userFromClaims(claims) } };
    } catch (error) {
      return { status: 503, body: { error: `Authentication service unavailable: ${error.message}` } };
    }
  }

  function cookieOptions(req) {
    const secure = config.secureCookies === null
      ? String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim() === 'https'
      : config.secureCookies;
    return { httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: config.sessionMaxAgeSeconds * 1000 };
  }

  function setCookie(req, res, token) {
    res.cookie(config.authCookieName, token, cookieOptions(req));
  }

  function clearCookie(req, res) {
    const options = cookieOptions(req);
    delete options.maxAge;
    res.clearCookie(config.authCookieName, options);
    res.clearCookie('auth_token', options);
  }

  return { clearCookie, claimsFromToken, getToken, hasAppAccess, login, middleware, setCookie, userFromClaims, verifySession };
}

function forwardHeaders(req) {
  return {
    'x-forwarded-proto': String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim(),
    'x-forwarded-host': String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim(),
  };
}

function publicBaseUrl(req) {
  return `${String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim()}://${String(req.get('x-forwarded-host') || req.get('host')).split(',')[0].trim()}`;
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function presentedApiKey(req) {
  const direct = req.get('x-api-key') || req.get('x-refetch-key');
  if (direct) return direct;
  const authorization = String(req.get('authorization') || '');
  return authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : '';
}

module.exports = { createAuth, forwardHeaders, presentedApiKey, publicBaseUrl, safeEqual };
