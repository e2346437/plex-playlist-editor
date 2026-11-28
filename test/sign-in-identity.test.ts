import { afterEach, describe, expect, it } from "vitest";
import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildApp, decryptToken } from "../src/server.js";
import { MockPlexServer } from "./mock-plex.js";

const SECRET = "synthetic-secret-longer-than-32-characters";
const CLIENT_ID = /^plex-playlist-editor-[0-9a-f-]{36}$/;
const dirs: string[] = [];
const mocks: MockPlexServer[] = [];
afterEach(async () => { for (const mock of mocks.splice(0)) await mock.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string { const dir = mkdtempSync(join(tmpdir(), "plex-editor-test-")); dirs.push(dir); return dir; }

type Call = { url: URL; method: string; headers: Headers; body: string };
type Jwk = { kty: string; crv: string; x: string; kid: string; alg: string; use: string };
type App = ReturnType<typeof buildApp>;

async function fixture(dataDir = tempDir()) {
  const calls: Call[] = [];
  const state = { pmsStatus: 200, homeStatus: 200, pending: false };
  let pinCounter = 100;
  const mock = await MockPlexServer.start(async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? "GET";
    calls.push({ url, method, headers: new Headers(init?.headers), body: String(init?.body ?? "") });
    if (url.pathname === "/api/v2/pins" && method === "POST") { pinCounter += 1; return Response.json({ id: pinCounter, code: `SYNTH-CODE-${pinCounter}` }); }
    const poll = /^\/api\/v2\/pins\/(\d+)$/.exec(url.pathname);
    if (poll) return Response.json(state.pending ? {} : { authToken: `synthetic-account-token-${poll[1]}` });
    if (url.pathname === "/api/v2/user") return Response.json({ id: "account" });
    if (url.pathname === "/api/v2/home/users") return state.homeStatus === 200 ? Response.json({ users: [{ id: 7, uuid: "synthetic-uuid-7", title: "Kid", protected: false }] }) : new Response("synthetic", { status: state.homeStatus });
    if (url.pathname === "/identity") return Response.json({ MediaContainer: { machineIdentifier: "synthetic-machine" } });
    if (url.pathname === "/api/v2/resources") return Response.json([{ name: "Synthetic PMS", clientIdentifier: "synthetic-machine", provides: "server", accessToken: "synthetic-server-token" }]);
    if (url.pathname === "/api/v2/home/users/synthetic-uuid-7/switch") return Response.json({ authToken: "synthetic-profile-token" }, { status: 201 });
    if (url.pathname === "/playlists") return state.pmsStatus === 200 ? new Response('<MediaContainer><Playlist ratingKey="p1" title="Mine" playlistType="audio"/></MediaContainer>') : new Response("synthetic", { status: state.pmsStatus });
    return new Response("missing", { status: 404 });
  });
  mocks.push(mock);
  const app = buildApp({ dataDir, appSecret: SECRET, clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: fetch });
  return { app, calls, state, dataDir };
}

const createCalls = (calls: Call[]) => calls.filter((c) => c.url.pathname === "/api/v2/pins" && c.method === "POST");
const createdJwk = (call: Call): Jwk => (JSON.parse(call.body) as { jwk: Jwk }).jwk;
const clientIdOf = (call: Call): string => call.headers.get("x-plex-client-identifier")!;
const cookieOf = (res: { headers: Record<string, unknown> }): string => String(res.headers["set-cookie"]).split(";")[0]!;
const stateOf = (html: string): string => /const state="([^"]+)"/.exec(html)![1]!;
const csrfOf = (html: string): string => /const csrf="([^"]+)"/.exec(html)![1]!;

async function startPin(app: App, cookie?: string) {
  const res = await app.inject({ method: "GET", url: "/auth/start", ...(cookie ? { headers: { cookie } } : {}) });
  expect(res.statusCode).toBe(200);
  return { res, cookie: cookie ?? cookieOf(res), state: stateOf(res.body), pageClientId: /clientID=([^&]+)&amp;code/.exec(res.body)![1]! };
}
async function poll(app: App, pin: { cookie: string; state: string }) {
  return app.inject({ method: "POST", url: `/auth/poll/${pin.state}`, headers: { "x-csrf-token": pin.state, cookie: pin.cookie } });
}
async function signIn(app: App, pending?: { cookie: string; state: string }) {
  const pin = pending ?? await startPin(app);
  const polled = await poll(app, pin);
  expect(polled.statusCode).toBe(200);
  const cookie = cookieOf(polled);
  const page = await app.inject({ method: "GET", url: "/profiles", headers: { cookie } });
  return { cookie, csrf: csrfOf(page.body) };
}
async function selectProfile(app: App, account: { cookie: string; csrf: string }) {
  const res = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie: account.cookie, "x-csrf-token": account.csrf, "content-type": "application/json" }, payload: { userId: "7" } });
  expect(res.statusCode).toBe(302);
  return cookieOf(res);
}
function rows<T>(dataDir: string, sql: string): T[] {
  const db = new DatabaseSync(join(dataDir, "sessions.sqlite"));
  try { return db.prepare(sql).all() as T[]; } finally { db.close(); }
}

describe("per-sign-in device identity", () => {
  it("gives each browser its own client id and key, and reuses them for the same browser's pending PIN", async () => {
    const { app, calls } = await fixture();
    const a = await startPin(app), b = await startPin(app);
    const [createA, createB] = createCalls(calls) as [Call, Call];
    expect(clientIdOf(createA)).toMatch(CLIENT_ID);
    expect(clientIdOf(createB)).toMatch(CLIENT_ID);
    expect(clientIdOf(createA)).not.toBe(clientIdOf(createB));
    expect(createdJwk(createA).x).not.toBe(createdJwk(createB).x);
    expect(createdJwk(createA).kid).not.toBe(createdJwk(createB).kid);
    expect(a.pageClientId).toBe(clientIdOf(createA));
    expect(b.pageClientId).toBe(clientIdOf(createB));

    const again = await startPin(app, a.cookie);
    expect(createCalls(calls)).toHaveLength(2);
    expect(again.pageClientId).toBe(a.pageClientId);
    expect(again.state).toBe(a.state);
    await app.close();
  });

  it("signs each poll deviceJWT with that PIN's own key and client id", async () => {
    const { app, calls } = await fixture();
    const pins = [await startPin(app), await startPin(app)];
    const creates = createCalls(calls);
    for (const [i, pin] of pins.entries()) {
      calls.length = 0;
      expect((await poll(app, pin)).statusCode).toBe(200);
      const pollCall = calls.find((c) => /^\/api\/v2\/pins\/\d+$/.test(c.url.pathname))!;
      const jwk = createdJwk(creates[i]!);
      const [h, p, s] = pollCall.url.searchParams.get("deviceJWT")!.split(".") as [string, string, string];
      const verifies = (key: Jwk) => verify(null, Buffer.from(`${h}.${p}`), createPublicKey({ key: { kty: key.kty, crv: key.crv, x: key.x }, format: "jwk" }), Buffer.from(s, "base64url"));
      expect(verifies(jwk)).toBe(true);
      expect(verifies(createdJwk(creates[1 - i]!))).toBe(false);
      expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "EdDSA", typ: "JWT", kid: jwk.kid });
      const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as { iss: string; sub: string; aud: string; exp: number; iat: number };
      expect(claims.iss).toBe(clientIdOf(creates[i]!));
      expect(claims.sub).toBe(claims.iss);
      expect(claims.iss).toBe(clientIdOf(pollCall));
      expect(claims.aud).toBe("plex.tv");
      expect(claims.exp).toBe(claims.iat + 60);
      expect(calls.find((c) => c.url.pathname === "/api/v2/user")!.headers.get("x-plex-client-identifier")).toBe(claims.iss);
    }
    await app.close();
  });

  it("uses the session's client id for every Plex call, and the profile session inherits it", async () => {
    const { app, calls, dataDir } = await fixture();
    const account = await signIn(app);
    const expected = clientIdOf(createCalls(calls)[0]!);
    const profileCookie = await selectProfile(app, account);
    expect((await app.inject({ method: "GET", url: "/", headers: { cookie: profileCookie } })).statusCode).toBe(200);
    const plexCalls = calls.filter((c) => c.url.pathname.startsWith("/api/v2/home/users") || c.url.pathname === "/api/v2/resources" || c.url.pathname === "/playlists" || c.url.pathname === "/api/v2/user");
    expect(plexCalls.map((c) => c.url.pathname)).toEqual(expect.arrayContaining(["/api/v2/user", "/api/v2/home/users", "/api/v2/home/users/synthetic-uuid-7/switch", "/api/v2/resources", "/playlists"]));
    for (const call of plexCalls) expect(clientIdOf(call), call.url.pathname).toBe(expected);
    await app.close();
    const sessions = rows<{ profile: string; client_id: string }>(dataDir, "SELECT profile, client_id FROM sessions");
    expect(sessions.map((r) => r.profile).sort()).toEqual(["", "7"]);
    for (const row of sessions) expect(row.client_id).toBe(expected);
  });

  it("never sends the private key and stores no plaintext key or token", async () => {
    const { app, calls, dataDir } = await fixture();
    const pin = await startPin(app);
    const pendingJwk = rows<{ private_jwk: string }>(dataDir, "SELECT private_jwk FROM pending_pins")[0]!.private_jwk;
    expect(() => JSON.parse(pendingJwk)).toThrow();
    const account = await signIn(app, pin);
    await selectProfile(app, account);
    await app.close();

    const sessionRows = rows<{ private_jwk: string; token: string }>(dataDir, "SELECT private_jwk, token FROM sessions");
    expect(sessionRows).toHaveLength(2);
    const privateKeys = sessionRows.map((r) => JSON.parse(decryptToken(r.private_jwk, SECRET)) as { d: string; x: string });
    const file = readFileSync(join(dataDir, "sessions.sqlite")).toString("latin1");
    for (const row of sessionRows) { expect(() => JSON.parse(row.private_jwk)).toThrow(); expect(row.token).not.toContain("synthetic"); }
    for (const { d } of privateKeys) {
      expect(d.length).toBeGreaterThan(20);
      expect(file).not.toContain(d);
      for (const call of calls) {
        expect(call.url.toString()).not.toContain(d);
        expect(JSON.stringify([...call.headers])).not.toContain(d);
        expect(call.body).not.toContain(d);
      }
    }
    for (const needle of ["Ed25519", "OKP", "synthetic-account-token", "synthetic-profile-token", "synthetic-server-token", "SYNTH-CODE"]) expect(file).not.toContain(needle);
    for (const call of calls) expect(call.body).not.toContain('"d"');
  });
});

describe("schema migration", () => {
  it("opens an old-schema database, drops legacy sessions and recreates pending_pins, leaving the old device table alone", async () => {
    const dataDir = tempDir();
    const old = new DatabaseSync(join(dataDir, "sessions.sqlite"));
    old.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, profile TEXT NOT NULL, token TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL)");
    old.exec("CREATE TABLE pending_pins(browser_id TEXT PRIMARY KEY, state TEXT NOT NULL, pin_id INTEGER NOT NULL, code TEXT NOT NULL, expires INTEGER NOT NULL)");
    old.exec("CREATE TABLE device(id INTEGER PRIMARY KEY CHECK (id = 1), client_id TEXT NOT NULL, private_jwk TEXT NOT NULL)");
    old.prepare("INSERT INTO sessions VALUES('legacy','p','synthetic-legacy-token','csrf',?)").run(Date.now() + 600_000);
    old.prepare("INSERT INTO pending_pins VALUES('b','s',1,'c',?)").run(Date.now() + 600_000);
    old.prepare("INSERT INTO device VALUES(1,'plex-playlist-editor-legacy','synthetic-legacy-key')").run();
    old.close();

    const { app } = await fixture(dataDir);
    // The legacy cookie must not authenticate anything.
    expect((await app.inject({ method: "GET", url: "/playlists", headers: { cookie: "plex_session=legacy" } })).statusCode).toBe(401);
    await app.close();

    const columns = (table: string) => rows<{ name: string }>(dataDir, `PRAGMA table_info(${table})`).map((c) => c.name);
    expect(columns("sessions")).toEqual(expect.arrayContaining(["client_id", "private_jwk"]));
    expect(columns("pending_pins")).toEqual(expect.arrayContaining(["client_id", "private_jwk"]));
    expect(rows(dataDir, "SELECT 1 FROM sessions")).toHaveLength(0);
    expect(rows(dataDir, "SELECT 1 FROM pending_pins")).toHaveLength(0);
    expect(rows(dataDir, "SELECT client_id FROM device")).toEqual([{ client_id: "plex-playlist-editor-legacy" }]);
  });

  it("keeps current-schema sessions across restarts", async () => {
    const first = await fixture();
    const account = await signIn(first.app);
    await first.app.close();
    const second = await fixture(first.dataDir);
    const res = await second.app.inject({ method: "GET", url: "/profiles", headers: { cookie: account.cookie } });
    expect(res.statusCode).toBe(200);
    expect(second.calls.find((c) => c.url.pathname === "/api/v2/home/users")!.headers.get("x-plex-client-identifier")).toBe(clientIdOf(createCalls(first.calls)[0]!));
    await second.app.close();
  });
});

describe("stale sessions", () => {
  const cleared = (res: { headers: Record<string, unknown> }) => {
    const header = String(res.headers["set-cookie"]);
    expect(header).toMatch(/^plex_session=;/);
    expect(header).toContain("Max-Age=0");
    expect(header).toContain("HttpOnly");
  };

  it("redirects GET / to /auth/start and clears the session when the PMS answers 401", async () => {
    const { app, state, dataDir } = await fixture();
    const profileCookie = await selectProfile(app, await signIn(app));
    state.pmsStatus = 401;
    const res = await app.inject({ method: "GET", url: "/", headers: { cookie: profileCookie } });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/auth/start");
    cleared(res);
    const remaining = rows<{ profile: string }>(dataDir, "SELECT profile FROM sessions");
    expect(remaining.map((r) => r.profile)).toEqual([""]);
    await app.close();
  });

  it("returns 401 JSON from GET /playlists, deletes the session and clears the cookie", async () => {
    const { app, state, dataDir } = await fixture();
    const profileCookie = await selectProfile(app, await signIn(app));
    state.pmsStatus = 401;
    const res = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: profileCookie } });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "Plex rejected the session. Sign in again." });
    cleared(res);
    expect(rows<{ profile: string }>(dataDir, "SELECT profile FROM sessions").map((r) => r.profile)).toEqual([""]);
    const next = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: profileCookie } });
    expect(next.json()).toEqual({ error: "Sign in required" });
    await app.close();
  });

  it("redirects GET /profiles to /auth/start when plex.tv rejects the account session, and clears a pending PIN under the same cookie", async () => {
    const { app, state, dataDir } = await fixture();
    const account = await signIn(app);
    // Starting sign-in with a session cookie stores the pending PIN under that same cookie value.
    await startPin(app, account.cookie);
    expect(rows(dataDir, "SELECT 1 FROM pending_pins")).toHaveLength(1);
    state.homeStatus = 401;
    const res = await app.inject({ method: "GET", url: "/profiles", headers: { cookie: account.cookie } });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/auth/start");
    cleared(res);
    expect(rows(dataDir, "SELECT 1 FROM sessions")).toHaveLength(0);
    expect(rows(dataDir, "SELECT 1 FROM pending_pins")).toHaveLength(0);
    await app.close();
  });

  it("does not drop the session for non-401 Plex errors", async () => {
    const { app, state, dataDir } = await fixture();
    const profileCookie = await selectProfile(app, await signIn(app));
    state.pmsStatus = 503;
    const res = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: profileCookie } });
    expect(res.statusCode).toBe(503);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(rows(dataDir, "SELECT 1 FROM sessions")).toHaveLength(2);
    await app.close();
  });
});
