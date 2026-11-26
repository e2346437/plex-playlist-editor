# Plex Playlist Editor: Design (v1 target)

## Goal
A small web app, run as a Docker container on the Unraid server beside Plex, that lets a
few trusted family users create and edit **music** playlists on the home Plex server.
Users reach it over Tailscale only.

## Scope
**v1 (phase 1):** Plex sign-in, list own playlists, create playlist, add/remove/reorder tracks.
**v2 (phase 2):** bulk operations, smart rules mapped to Plex's native smart-playlist filters.
**Out of scope:** video libraries, public internet exposure, shared editing, admin UI, payments.

## Interface and acceptance criteria (v1)
1. User signs in with their Plex.tv account (or, for a Home managed profile, selects the profile and enters its PIN when one is set). The app never stores PINs.
2. Signed-in user sees only playlists owned by their Plex profile on the configured server.
3. Create a playlist with a title; it appears in Plex.
4. Add a track to a playlist, remove a track, reorder tracks; changes are visible in Plex.
5. Requests without a valid app session are rejected. State-changing requests require a CSRF token.
6. Plex tokens are encrypted at rest; no secret appears in the image, source, logs, or responses.
7. Plex errors surface to the user as readable messages, not silent failures.
8. Tests: unit tests for ownership and session logic; integration tests against a mock Plex server; all pass before v1 is called done.

## Architecture
- **Runtime:** Node.js LTS, TypeScript with `strict`.
- **HTTP:** Fastify (small, typed, mature). Server-rendered HTML with a small amount of vanilla JS; no SPA framework in v1.
- **Storage:** one SQLite file on a mounted Docker volume for app sessions and encrypted Plex tokens. Use `node:sqlite` if available on the chosen Node LTS; otherwise `better-sqlite3`. Each new dependency is justified in the PR.
- **Plex integration:** a thin client module over the Plex Media Server HTTP API (playlist endpoints documented at developer.plex.tv/pms). Headers: `X-Plex-Client-Identifier`, `X-Plex-Token`, `X-Plex-Product`.
- **Plex sign-in:** plex.tv PIN flow for normal accounts. Home managed profiles: switch to the profile via plex.tv, supplying the PIN only where the profile has one.
- **Secrets:** `APP_SECRET` (session/crypto key) and `PLEX_SERVER_ID`/URL come from environment or Docker secrets.
- **Container:** multi-stage Dockerfile, non-root user, healthcheck, volume for `/data`. Compose file for Unraid; Unraid template later.

## Security decisions
- Tailscale-only access, plus app login (tailnet membership alone is not authorization).
- Session cookie: httpOnly, secure, SameSite=Lax; CSRF token on mutating routes.
- Ownership enforced twice: Plex enforces it through each profile's token, and the app checks it before every write.
- Logs redact tokens and PINs; no full response bodies logged.
- Anyone with an app login can reach a Home profile that has no PIN. Accepted for a family setup; revisit if that changes.

## Auth findings and open items
1. Plex Media Server docs (developer.plex.tv/pms, section "Authenticating with Plex"), current recommended flow: PIN with JWT. Steps: (a) POST https://clients.plex.tv/api/v2/pins with X-Plex-Client-Identifier and a JWK body (Ed25519, strong: true); (b) user authenticates at https://app.plex.tv/auth#?clientID=...&code=... (4-digit PINs use https://plex.tv/link/?pin=...); (c) GET https://clients.plex.tv/api/v2/pins/<pinID> with a signed deviceJWT (aud "plex.tv", iss = client identifier, kid and alg in header) to receive authToken. JWT tokens expire after 7 days and must be refreshed via nonce -> device JWT -> POST https://clients.plex.tv/api/v2/auth/token. Legacy apps register a public key via POST https://clients.plex.tv/api/v2/auth/jwk using an existing token.
2. Home managed users: the PMS docs do NOT cover this. python-plexapi source (plexapi/myplex.py, switchHomeUser) shows: POST https://plex.tv/api/home/users/{userId}/switch with an optional `pin` query parameter (sent only when the profile has a PIN); the response XML attribute `authenticationToken` is the profile's token. User list: https://plex.tv/api/home/users. Status: partly confirmed by a live probe on a no-PIN test profile (item 5); PIN-protected profile path still unverified.
3. Decision: use the JWT PIN flow for normal accounts (it is the documented recommended path). Shape check (item 6) indicates the profile token is legacy; confirm before implementing.
4. The app never stores PINs; they are passed once to the switch call and discarded.
5. Live probe, Dino1 (no-PIN managed test profile): POST https://plex.tv/api/home/users/{userId}/switch with no pin returned HTTP 201. The response is an XML user object with tags including user, subscription, entitlements, profile_settings, services, service, authentication-token. Attributes include authenticationToken and authToken (the profile token), restricted, home, guest, hasPassword, homeSize, and maxHomeSize. Implications: (a) the app must never log or persist the raw response body, since it contains personal account data; store only the profile token, encrypted; (b) the token type (legacy vs JWT) and whether the 7-day refresh applies are still unverified; (c) the PIN-protected path is still unverified and needs a PIN-protected profile test with synthetic data.
6. Token-type shape check (scripts/check-token-type.mjs, run against the Dino1 no-PIN profile): the profile token from the switch endpoint is NOT JWT-shaped (not three dot-separated segments), so it appears to be a legacy token. Implication: the 7-day JWT refresh in item 1 applies to the app's own sign-in token, not necessarily to profile tokens. Status: shape-based inference only; confirm against official Plex documentation or a live test before relying on it. Token lifetime and revocation behavior are still unverified.

## Process
- Requirements and acceptance criteria (this doc) come before code.
- Verify library and API details against current docs before using them.
- Run the project's own format, lint, test, and build commands once they exist.
- No deploy to Unraid and no changes to remote resources without Eric's explicit approval.
