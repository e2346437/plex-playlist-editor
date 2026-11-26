# Plex Playlist Editor

A small web app for creating and editing music playlists on a home Plex server.
See `docs/DESIGN.md` for the design and acceptance criteria.

## Commands

- `npm run dev` — run the dev server (tsx)
- `npm run build` — compile TypeScript to `dist/`
- `npm start` — run the built server
- `npm test` — run the test suite (Vitest)
- `npm run typecheck` — typecheck without emitting

Requires Node.js 22.23+ (the built-in SQLite module is used).

## Configuration

Set these environment variables (use a secret manager or an untracked `.env`; never commit actual values):

- `APP_SECRET` — at least 32 characters; encrypts stored Plex tokens.
- `PLEX_SERVER_URL` — base URL of the Plex Media Server.
- `PORT` — listen port (default `3000`).
- `DATA_DIR` — writable directory for SQLite (default `.`).

Run locally with `npm run dev`; build and run with `npm run build && npm start`.
The supplied Compose configuration mounts persistent storage at `/data`.
