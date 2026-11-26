# Plex Playlist Editor

A small web app for creating and editing music playlists on a home Plex server.
See `docs/DESIGN.md` for the design and acceptance criteria.

## Commands

- `npm run dev` — run the dev server (tsx)
- `npm run build` — compile TypeScript to `dist/`
- `npm start` — run the built server
- `npm test` — run the test suite (Vitest)
- `npm run typecheck` — typecheck without emitting

Requires Node.js >= 22. Copy `.env.example` to `.env` if you need to override `PORT` (default 3000).
