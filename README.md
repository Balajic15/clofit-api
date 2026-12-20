# CloFit API

Backend of CloFit, the photo try-on app: Node 22, Express, MongoDB Atlas, a Gemini Flash agent, and
background AI try-on jobs. The web app is in the separate `clofit-web` repository.
Architecture, known issues and the plan: [docs/AUDIT-2026-12-20.md](docs/AUDIT-2026-12-20.md).

- No live video, ever. A shopper's full-body photo comes to this server only, for a try-on job
  (`/v1/tryon`, see `src/jobs/routes.ts`); it is deleted when the job ends, and every job and picture
  is deleted within 30 minutes (90 s after a shop tablet last asked).
- All AI calls happen here, through `src/ai/gateway.ts` (circuit breaker, time and concurrency
  limits, output checks). Try-on: Photoroom only, no fallback and no free demos. No 3D provider is
  in use, so the 3D preview is switched off. The browser never calls an AI service.
- Keys (Gemini, Photoroom) and the database stay on the server.
- Agent tools: `read_garment`, `search_rack`, `wear`, `save_look` (`save_look` needs the user's yes). At most 6 tool calls per turn.

## Run it on your computer

```
npm install
npm run demo        # no keys needed: in-memory database, a sample shop, an offline helper
```

Or with your own database and key: copy `.env.example` to `.env`, fill it in, then `npm run dev`.

| Setting | What it is | Where to get it |
|---|---|---|
| `MONGODB_URI` | Database address | MongoDB Atlas → free M0 cluster → Database Access (add a user) → Network Access (allow your IP) → Connect → Drivers |
| `JWT_SECRET` | 32+ random characters | `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` |
| `GEMINI_API_KEY` | Gemini key | https://aistudio.google.com → Get API key |
| `WEB_ORIGINS` | The web app's address(es), comma separated | `http://localhost:4200` locally; `https://` addresses only in production |
| `CONSENT_VERSION` | Version of the consent text | Must match the web app; change it when the consent text changes |
| `TRUST_PROXY` | `true` behind a proxy (Render, Caddy) | |
| `PHOTOROOM_API_KEY` | Try-on (Plus API plan) | https://app.photoroom.com/api-dashboard |
| `PHOTOROOM_SANDBOX_KEY` | Free watermarked key, used instead outside production | same page |
| `AI_DRESS_PROVIDERS`, `AI_MODEL_PROVIDERS` | `photoroom`, or `fake` for offline demos | see `.env.example` |
| `AI_DAILY_LIMIT` | Pictures (and 3D models) per day, all servers together | default 60 |

`AI_DRESS_PROVIDERS=fake AI_MODEL_PROVIDERS=fake npm run demo` tries the whole try-on flow offline.

## Checks

```
npm run typecheck
npm test            # 58 tests: ownership, DELETE /me, fake images, QR codes, orders, agent rules, AI failover, jobs, retention
npm run build
npm run eval        # after adding eval/labels.json and eval/photos/: 60 labelled clothing photos, needs 54/60
```

GitHub Actions runs the first three plus `npm audit` on every push.

## Servers: AWS first, Render as backup

The web app calls AWS and switches to Render when AWS can't be reached. Both use the same Atlas database.
`JWT_SECRET` must be the same on both, or logins stop working when the app switches.

### AWS (main): https://clofit.duckdns.org

Lightsail, Ubuntu 24.04, Sydney, 3.24.191.192. Service `clofit-api` on port 3100 behind Caddy (HTTPS from Let's Encrypt).
Settings live in `/etc/clofit/api.env` on the server (root only).

- First-time setup of a new server: copy `deploy/aws/*` to it and run `bash setup.sh <domain>` (see the top of `deploy/aws/setup.sh`).
- Deploy after a change, from this folder:
  ```
  powershell -ExecutionPolicy Bypass -File deploy\aws\deploy.ps1 -Server 3.24.191.192
  ```
  It type-checks, tests and builds here, sends only `dist` and the package files, installs, restarts and checks `/health`.
  If the check fails, the server goes back to the previous version.
- Logs: `ssh ubuntu@3.24.191.192` then `journalctl -u clofit-api -f`.

### Render (backup): https://clofit-api.onrender.com

Render → New → Blueprint → this repository. It reads `render.yaml`. Enter `MONGODB_URI`, `JWT_SECRET` and `GEMINI_API_KEY`
(the same values as on AWS). The free plan sleeps after 15 idle minutes, so the first request after AWS fails can take about a minute.

## Production behaviour

- Refuses to start without `JWT_SECRET` (32+ characters), `MONGODB_URI` and `GEMINI_API_KEY`, and in production refuses non-`https://` `WEB_ORIGINS`.
- `/health` checks the database.
- One JSON log line per request, with ids and tokens masked, and no bodies or query strings.
- Order requests (with the customer's name and phone) are deleted 90 days after they are sent; chats after 30 days.
- Every query includes the owner's id; uploads are checked by their bytes, not their name.
