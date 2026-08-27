# Dockwatch

[![Test and publish container](https://github.com/chempner/dockwatch/actions/workflows/container.yml/badge.svg)](https://github.com/chempner/dockwatch/actions/workflows/container.yml)

Dockwatch is a compact, read-only replacement for the update-checking part of What's Up Docker. It discovers running containers through the Docker socket, compares their locally pulled image digest with the registry, finds newer compatible semantic-version tags, and presents the result in an authenticated dashboard.

Published images are available from `ghcr.io/chempner/dockwatch:latest` for both `linux/amd64` and `linux/arm64`.

It is built for the Authservice running at `auth.chempner.ch` and includes a separate API key that can trigger a refetch from CI, a webhook, cron, or another service.

## What it does

- Discovers running containers and groups Compose services by project.
- Checks Docker Hub, GHCR, and other OCI/Docker Registry v2 servers.
- Detects changes to mutable tags such as `latest` by digest.
- Finds newer numeric tags such as `1.4.2`, `v1.4.2`, or `1.4.2-alpine`.
- Understands the WUD labels `wud.watch`, `wud.display.name`, `wud.tag.include`, and `wud.tag.exclude`.
- Authenticates people with the chempner.ch Authservice and the `wud` app permission.
- Triggers checks automatically, from the dashboard, or with `POST /api/refetch`.
- Never pulls an image or restarts a container.

## Deploy

1. Register an Authservice app named `wud` (label: **Docker Updates**) and grant the intended users access. Authservice administrators are accepted too.
2. Copy the environment template and fill in both secrets:

   ```bash
   cp .env.example .env
   openssl rand -hex 32
   ```

   `JWT_SECRET` must be exactly the same HS256 secret used by Authservice. Use the generated value for `REFETCH_API_KEY`.

3. Build and start the service:

   ```bash
   docker compose up -d --build
   ```

4. Open `http://docker-host:3000`, or place it behind the existing HTTPS reverse proxy. The proxy must preserve `Host`, `X-Forwarded-Host`, and `X-Forwarded-Proto` so forced-password-change redirects return to the correct public URL.

The default internal Authservice URL is `http://10.13.37.11:3100`; override `AUTH_SERVICE_URL` if this Docker host reaches Authservice elsewhere.

### TrueNAS SCALE Custom App

For TrueNAS SCALE 24.10 or newer, use [compose.truenas.yaml](compose.truenas.yaml). Publish the container as `ghcr.io/chempner/dockwatch:latest`, create `/mnt/SSD/Apps/Dockwatch/data`, replace the two `CHANGE_ME` secrets, and paste the complete YAML into **Apps → Discover → ⋮ → Install via YAML**.

The TrueNAS file uses a host-path dataset for state and mounts the host Docker socket so Dockwatch can discover the containers running on the NAS. Session-cookie security is detected from HTTP/HTTPS automatically, so direct access at `http://TRUENAS-IP:5023` works. An HTTPS reverse proxy must send `X-Forwarded-Proto: https`.

During migration, the container is opted into the existing WUD `docker.tripplanner` trigger. WUD therefore watches the `latest` digest and automatically replaces Dockwatch when a new GHCR image is published. Remove the `wud.*` labels after the old WUD deployment is retired.

## Authservice contract

Dockwatch follows the same integration used by the other chempner.ch apps:

- `POST /api/auth/login` is proxied to Authservice with `{ username, password, app: "wud" }`.
- HS256 tokens must contain `apps: ["wud"]` or `is_admin: true`.
- Active access is rechecked through `POST /api/auth/session-status`.
- Forced password changes redirect through `https://auth.chempner.ch/change-password` and return via `/api/auth/token-login`.
- The browser token is stored in an HTTP-only, `SameSite=Lax` cookie. Its `Secure` flag follows the request protocol unless `SECURE_COOKIES` is explicitly set.

If Authservice is temporarily unreachable, a correctly signed, unexpired token is accepted, matching the availability behavior of the neighboring apps.

For a local UI preview only, set `AUTH_DISABLED=true` outside production. This is intentionally absent from `compose.yaml`.

## Refetch API

The machine key can only start a registry scan; it cannot pull images, restart containers, or modify Docker state.

```bash
curl -X POST https://updates.example.com/api/refetch \
  -H "Authorization: Bearer $REFETCH_API_KEY"
```

The `X-API-Key` and `X-Refetch-Key` headers are also supported:

```bash
curl -X POST https://updates.example.com/api/refetch \
  -H "X-API-Key: $REFETCH_API_KEY"
```

A successful trigger returns `202 Accepted`. Repeated calls while a scan is already running are coalesced into the active scan. An authenticated dashboard user can call the same endpoint without the machine key.

## Scheduling

`REFRESH_INTERVAL_MINUTES` defaults to `60`. Use `0` to disable scheduled checks. `REFRESH_ON_START=true` runs the first check as soon as the server starts. The latest completed result is stored in `/data/state.json` and survives restarts.

## Container labels

Existing WUD labels can be kept:

```yaml
services:
  app:
    image: example/app:1.4.2-alpine
    labels:
      wud.watch: "true"
      wud.display.name: "Example App"
      wud.tag.include: '^1\.\d+\.\d+-alpine$'
      wud.tag.exclude: '-beta'
```

Set `wud.watch=false` to display a container as ignored. `dockwatch.*` aliases are accepted for the same four labels.

Without an include expression, Dockwatch keeps the current tag shape. For example, `1.4.2-alpine` is compared with other three-part `-alpine` tags, and `v1.4.2` with other `v`-prefixed tags. A non-version tag such as `latest` is checked by digest only.

## Private and local registries

Pass registry credentials as one JSON object. The key is the hostname as written in the image reference:

```dotenv
REGISTRY_CREDENTIALS_JSON={"ghcr.io":{"username":"noe","token":"ghp_example"},"registry.example.com":{"username":"robot","password":"secret"}}
```

For a plain-HTTP registry on a trusted LAN:

```dotenv
INSECURE_REGISTRY_HOSTS=registry.internal:5000
```

Credentials are used only to request pull-scoped registry tokens and are never persisted in the state file or sent to the browser.

## Security notes

The container mounts `/var/run/docker.sock`, which is inherently a high-trust capability even when the volume is marked read-only. Dockwatch's Docker client only implements `GET` requests, and the HTTP API exposes no pull, restart, exec, or update action. Keep the service authenticated and do not expose its container port directly to an untrusted network.

The Compose definition also uses a read-only root filesystem, drops Linux capabilities, and enables `no-new-privileges`.

## Development

```bash
npm install
AUTH_DISABLED=true REFRESH_ON_START=false npm start
npm test
```

The dashboard will load without Authservice in local preview mode. A real Docker socket is still needed for an actual check.
