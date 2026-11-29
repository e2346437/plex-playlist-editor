import { afterEach, describe, expect, it, vi } from "vitest";
import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import { buildApp, decryptToken, encryptToken } from "../src/server.js";
import { MockPlexServer } from "./mock-plex.js";

const SECRET = "synthetic-secret-longer-than-32-characters";
const DAY_MS = 24 * 3600 * 1000;
const dirs: string[] = [];
const mocks: MockPlexServer[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const mock of mocks.splice(0)) await mock.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const b64 = (value: unknown): string => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
// A JWT-shaped synthetic token; only the exp claim matters to the app. `label` keeps tokens distinguishable.
const jwt = (expSeconds: number, label: string): string => `${b64({ alg: "EdDSA", typ: "JWT" })}.${b64({ exp: expSeconds, label })}.${b64("synthetic-signature")}`;
const inSeconds = (seconds: number): number => Math.floor(Date.now() / 1000) + seconds;

type Call = { url: URL; method: string; headers: Headers; body: string };
type App = ReturnType<typeof buildApp>;
type Jwk = { kty: string; crv: string; x: string; kid: string };
type Options = { signInExp?: () => number; dataDir?: string; protectedProfile?: boolean; omitProtected?: boolean };

async function fixture(options: Options = {}) {
  const calls: Call[] = [], logs: string[] = [], issued: string[] = [], playlistTokens: string[] = [];
  const state = {
    nonceDelayMs: 0, nonceStatus: 200, tokenStatus: 200,
    homeStatusFor: (_token: string): number => 200,
    badServerTokens: new Set<string>(),
    switchStatus: 201, homeRedirect: false, homeDelayMs: (_n: number): number => 0,
    signInToken: "",
  };
  let nonces = 0, refreshes = 0, switches = 0, resources = 0, homeCalls = 0;
  const mock = await MockPlexServer.start(async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? "GET", headers = new Headers(init?.headers);
    calls.push({ url, method, headers, body: String(init?.body ?? "") });
    const token = headers.get("x-plex-token") ?? "";
    if (url.pathname === "/api/v2/pins" && method === "POST") return Response.json({ id: 9, code: "SYNTH-CODE" });
    if (url.pathname === "/api/v2/pins/9") { state.signInToken = jwt((options.signInExp ?? (() => inSeconds(3 * 24 * 3600)))(), "sign-in"); return Response.json({ authToken: state.signInToken }); }
    if (url.pathname === "/api/v2/user") return Response.json({ id: "account" });
    if (url.pathname === "/api/v2/auth/nonce") {
      if (state.nonceDelayMs) await new Promise((resolve) => setTimeout(resolve, state.nonceDelayMs));
      return state.nonceStatus === 200 ? Response.json({ nonce: `SYNTHETIC-NONCE-${++nonces}` }) : new Response("synthetic", { status: state.nonceStatus });
    }
    if (url.pathname === "/api/v2/auth/token") {
      if (state.tokenStatus !== 200) return new Response("synthetic", { status: state.tokenStatus });
      const fresh = jwt(inSeconds(7 * 24 * 3600), `refreshed-${++refreshes}`);
      issued.push(fresh);
      return Response.json({ auth_token: fresh });
    }
    if (url.pathname === "/elsewhere") return new Response("redirect target");
    if (url.pathname === "/api/v2/home/users") {
      const delay = state.homeDelayMs(++homeCalls);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (state.homeRedirect) return new Response(null, { status: 307, headers: { location: `${mock.url}/elsewhere` } });
      const status = state.homeStatusFor(token);
      const user = { id: 7, uuid: "synthetic-uuid-7", title: "Kid", ...(options.omitProtected ? {} : { protected: options.protectedProfile === true }) };
      return status === 200 ? Response.json({ users: [user] }) : new Response("synthetic", { status });
    }
    if (url.pathname === "/api/v2/home/users/synthetic-uuid-7/switch") return state.switchStatus === 201 ? Response.json({ authToken: `SWITCHED-${++switches}` }, { status: 201 }) : new Response("synthetic", { status: state.switchStatus });
    if (url.pathname === "/identity") return Response.json({ MediaContainer: { machineIdentifier: "synthetic-machine" } });
    if (url.pathname === "/api/v2/resources") return Response.json([{ name: "PMS", clientIdentifier: "synthetic-machine", provides: "server", accessToken: `SERVER-TOKEN-${++resources}` }]);
    if (url.pathname === "/playlists") {
      playlistTokens.push(token);
      return state.badServerTokens.has(token) ? new Response("synthetic", { status: 401 }) : new Response('<MediaContainer><Playlist ratingKey="p1" title="Mine" playlistType="audio"/></MediaContainer>');
    }
    return new Response("missing", { status: 404 });
  });
  mocks.push(mock);
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "plex-editor-test-"));
  if (!options.dataDir) dirs.push(dataDir);
  const logStream = new Writable({ write(chunk, _enc, callback) { logs.push(chunk.toString()); callback(); } });
  const app = buildApp({ dataDir, appSecret: SECRET, clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: fetch, logStream });
  const events = (name: string) => logs.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === name);
  const count = (path: string) => calls.filter((c) => c.url.pathname === path).length;
  return { app, calls, logs, issued, playlistTokens, state, dataDir, events, count, mock };
}

const cookieOf = (res: { headers: Record<string, unknown> }): string => String(res.headers["set-cookie"]).split(";")[0]!;
// Signs in without touching any plex.tv endpoint afterwards, so refresh calls can be counted from a clean slate.
async function signIn(app: App): Promise<string> {
  const started = await app.inject({ method: "GET", url: "/auth/start" });
  const state = /const state="([^"]+)"/.exec(started.body)![1]!;
  const polled = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state, cookie: cookieOf(started) } });
  expect(polled.statusCode).toBe(200);
  return cookieOf(polled);
}
const profilesJson = (app: App, cookie: string) => app.inject({ method: "GET", url: "/profiles?format=json", headers: { cookie } });
async function selectProfile(app: App, cookie: string, pin?: string) {
  const page = await app.inject({ method: "GET", url: "/profiles", headers: { cookie } });
  const csrf = /const csrf="([^"]+)"/.exec(page.body)![1]!;
  const res = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, payload: { userId: "7", ...(pin ? { pin } : {}) } });
  expect(res.statusCode).toBe(302);
  return cookieOf(res);
}
function rows<T>(dataDir: string, sql: string): T[] {
  const db = new DatabaseSync(join(dataDir, "sessions.sqlite"));
  try { return db.prepare(sql).all() as T[]; } finally { db.close(); }
}

describe("refreshing the account token", () => {
  it("refreshes a token that expires within 24h before the call, with the session's identity and key", async () => {
    const { app, calls, issued, dataDir, events } = await fixture({ signInExp: () => inSeconds(3600) });
    const cookie = await signIn(app);
    const pin = calls.find((c) => c.url.pathname === "/api/v2/pins" && c.method === "POST")!;
    const clientId = pin.headers.get("x-plex-client-identifier")!, jwk = (JSON.parse(pin.body) as { jwk: Jwk }).jwk;
    calls.length = 0;

    expect((await profilesJson(app, cookie)).statusCode).toBe(200);
    expect(calls.map((c) => c.url.pathname)).toEqual(["/api/v2/auth/nonce", "/api/v2/auth/token", "/api/v2/home/users"]);
    const [nonceCall, tokenCall, homeCall] = calls as [Call, Call, Call];
    expect(nonceCall.method).toBe("GET");
    expect(nonceCall.headers.get("x-plex-client-identifier")).toBe(clientId);
    expect(nonceCall.headers.get("x-plex-token")).toBeNull();
    expect(tokenCall.method).toBe("POST");
    expect(tokenCall.headers.get("x-plex-client-identifier")).toBe(clientId);
    expect(tokenCall.headers.get("content-type")).toBe("application/json");

    const sent = (JSON.parse(tokenCall.body) as { jwt: string }).jwt;
    const [h, p, s] = sent.split(".") as [string, string, string];
    const publicKey = createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: "jwk" });
    expect(verify(null, Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "EdDSA", typ: "JWT", kid: jwk.kid });
    const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as Record<string, unknown>;
    expect(claims).toMatchObject({ nonce: "SYNTHETIC-NONCE-1", scope: "username,email,friendly_name", aud: "plex.tv", iss: clientId });
    expect((claims.exp as number) - (claims.iat as number)).toBe(60);

    expect(issued).toHaveLength(1);
    expect(homeCall.headers.get("x-plex-token")).toBe(issued[0]);
    const [row] = rows<{ token: string; plex_token: string; account_token: string }>(dataDir, "SELECT token, plex_token, account_token FROM sessions");
    for (const column of [row!.token, row!.plex_token, row!.account_token]) {
      expect(column).not.toContain(issued[0]!);
      expect(decryptToken(column, SECRET)).toBe(issued[0]);
    }
    expect(events("token_refresh")).toEqual([expect.objectContaining({ event: "token_refresh", result: "ok" })]);
    await app.close();
  });

  it("does not refresh a token that is valid for more than 24h", async () => {
    const { app, calls, count } = await fixture({ signInExp: () => inSeconds(3 * 24 * 3600) });
    const cookie = await signIn(app);
    expect((await profilesJson(app, cookie)).statusCode).toBe(200);
    expect(count("/api/v2/auth/nonce")).toBe(0);
    expect(count("/api/v2/auth/token")).toBe(0);
    expect(calls.some((c) => c.url.pathname === "/api/v2/home/users")).toBe(true);
    await app.close();
  });

  it("uses the refreshed account JWT for the server too, on account sessions", async () => {
    const { app, issued, playlistTokens } = await fixture({ signInExp: () => inSeconds(60) });
    const cookie = await signIn(app);
    expect((await app.inject({ method: "GET", url: "/playlists", headers: { cookie } })).statusCode).toBe(200);
    expect(issued).toHaveLength(1);
    expect(playlistTokens).toEqual([issued[0]]);
    await app.close();
  });

  it("refreshes an already expired token (refresh is allowed after expiry)", async () => {
    const { app, issued, count } = await fixture({ signInExp: () => inSeconds(-3600) });
    const cookie = await signIn(app);
    expect((await profilesJson(app, cookie)).statusCode).toBe(200);
    expect(issued).toHaveLength(1);
    expect(count("/api/v2/home/users")).toBe(1);
    await app.close();
  });

  it.each([498, 401])("refreshes once and retries once when plex.tv answers %i", async (status) => {
    const { app, state, issued, count, calls } = await fixture();
    const cookie = await signIn(app);
    state.homeStatusFor = (token) => token === state.signInToken ? status : 200;
    expect((await profilesJson(app, cookie)).statusCode).toBe(200);
    expect(count("/api/v2/auth/nonce")).toBe(1);
    expect(count("/api/v2/auth/token")).toBe(1);
    expect(calls.filter((c) => c.url.pathname === "/api/v2/home/users").map((c) => c.headers.get("x-plex-token"))).toEqual([state.signInToken, issued[0]]);
    await app.close();
  });

  it("deletes the session when the retry fails too", async () => {
    const { app, state, count, dataDir } = await fixture();
    const cookie = await signIn(app);
    state.homeStatusFor = () => 401;
    const res = await profilesJson(app, cookie);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "Plex rejected the session. Sign in again." });
    expect(count("/api/v2/home/users")).toBe(2);
    expect(count("/api/v2/auth/nonce")).toBe(1);
    expect(rows(dataDir, "SELECT 1 FROM sessions")).toHaveLength(0);
    await app.close();
  });

  it("does only one refresh for concurrent requests", async () => {
    const { app, state, issued, count, calls } = await fixture({ signInExp: () => inSeconds(3600) });
    const cookie = await signIn(app);
    state.nonceDelayMs = 80;
    const results = await Promise.all(Array.from({ length: 5 }, () => profilesJson(app, cookie)));
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect(count("/api/v2/auth/nonce")).toBe(1);
    expect(count("/api/v2/auth/token")).toBe(1);
    const homeTokens = calls.filter((c) => c.url.pathname === "/api/v2/home/users").map((c) => c.headers.get("x-plex-token"));
    expect(homeTokens).toEqual(Array(5).fill(issued[0]));
    await app.close();
  });

  it("deletes the session when Plex refuses the refresh (422), and redirects pages to sign in", async () => {
    const { app, state, dataDir, events } = await fixture({ signInExp: () => inSeconds(3600) });
    const cookie = await signIn(app);
    state.tokenStatus = 422;
    const page = await app.inject({ method: "GET", url: "/profiles", headers: { cookie } });
    expect(page.statusCode).toBe(302);
    expect(page.headers.location).toBe("/auth/start");
    expect(String(page.headers["set-cookie"])).toContain("Max-Age=0");
    expect(rows(dataDir, "SELECT 1 FROM sessions")).toHaveLength(0);
    expect(events("token_refresh")).toEqual([expect.objectContaining({ result: "failed", status: 422 })]);
    await app.close();
  });

  it("keeps the session and answers 429 when an expired token cannot be refreshed because of rate limiting", async () => {
    const { app, state, count, dataDir } = await fixture({ signInExp: () => inSeconds(-60) });
    const cookie = await signIn(app);
    state.nonceStatus = 429;
    const res = await profilesJson(app, cookie);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: "Plex is rate limiting sign-in. Wait a minute, then reload." });
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(rows(dataDir, "SELECT 1 FROM sessions")).toHaveLength(1);
    // The backoff stops further requests from hammering the nonce endpoint.
    expect((await profilesJson(app, cookie)).statusCode).toBe(429);
    expect(count("/api/v2/auth/nonce")).toBe(1);
    await app.close();
  });

  it("carries on with a still-valid token when its early refresh is rate limited", async () => {
    const { app, state, count, dataDir } = await fixture({ signInExp: () => inSeconds(3600) });
    const cookie = await signIn(app);
    state.nonceStatus = 429;
    expect((await profilesJson(app, cookie)).statusCode).toBe(200);
    expect((await profilesJson(app, cookie)).statusCode).toBe(200);
    expect(count("/api/v2/auth/nonce")).toBe(1);
    expect(rows(dataDir, "SELECT 1 FROM sessions")).toHaveLength(1);
    await app.close();
  });
});

describe("profile sessions", () => {
  it("shares a refreshed account token with the account's other sessions", async () => {
    const { app, issued, dataDir, state } = await fixture();
    const account = await signIn(app);
    const profile = await selectProfile(app, account);
    state.homeStatusFor = (token) => token === state.signInToken ? 498 : 200;
    expect((await profilesJson(app, profile)).statusCode).toBe(200);
    const sessions = rows<{ profile: string; token: string; account_token: string }>(dataDir, "SELECT profile, token, account_token FROM sessions ORDER BY profile");
    expect(sessions.map((r) => r.profile)).toEqual(["", "7"]);
    for (const row of sessions) expect(decryptToken(row.account_token, SECRET)).toBe(issued[0]);
    // The account session also uses the account token for the server; the profile session keeps its own server token.
    expect(decryptToken(sessions[0]!.token, SECRET)).toBe(issued[0]);
    expect(decryptToken(sessions[1]!.token, SECRET)).toBe("SERVER-TOKEN-1");
    await app.close();
  });

  it("re-switches an unprotected profile when the server rejects its token, then retries", async () => {
    const { app, state, calls, playlistTokens, dataDir, events } = await fixture();
    const profile = await selectProfile(app, await signIn(app));
    expect(rows<{ protected: number }>(dataDir, "SELECT protected FROM sessions WHERE profile='7'")).toEqual([{ protected: 0 }]);
    state.badServerTokens.add("SERVER-TOKEN-1");
    calls.length = 0; playlistTokens.length = 0;

    const res = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: profile } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([{ id: "p1", title: "Mine", smart: false }]);
    expect(playlistTokens).toEqual(["SERVER-TOKEN-1", "SERVER-TOKEN-2"]);
    expect(calls.map((c) => c.url.pathname)).toEqual(["/playlists", "/api/v2/home/users", "/api/v2/home/users/synthetic-uuid-7/switch", "/api/v2/resources", "/playlists"]);
    const swtch = calls.find((c) => c.url.pathname.endsWith("/switch"))!;
    expect(swtch.body).toBe("");
    expect(swtch.headers.get("x-plex-token")).toBe(state.signInToken);
    expect(calls.find((c) => c.url.pathname === "/api/v2/resources")!.headers.get("x-plex-token")).toBe("SWITCHED-2");
    const [row] = rows<{ token: string; plex_token: string }>(dataDir, "SELECT token, plex_token FROM sessions WHERE profile='7'");
    expect(decryptToken(row!.token, SECRET)).toBe("SERVER-TOKEN-2");
    expect(decryptToken(row!.plex_token, SECRET)).toBe("SWITCHED-2");
    expect(events("profile_recovery")).toEqual([expect.objectContaining({ result: "ok" })]);

    // The recovered token is used from now on, without another switch.
    calls.length = 0;
    expect((await app.inject({ method: "GET", url: "/playlists", headers: { cookie: profile } })).statusCode).toBe(200);
    expect(calls.map((c) => c.url.pathname)).toEqual(["/playlists"]);
    await app.close();
  });

  it("deletes the session instead of re-switching a PIN-protected profile", async () => {
    const { app, state, calls, dataDir } = await fixture({ protectedProfile: true });
    const profile = await selectProfile(app, await signIn(app), "SYNTHETIC-PIN-1234");
    expect(rows<{ protected: number }>(dataDir, "SELECT protected FROM sessions WHERE profile='7'")).toEqual([{ protected: 1 }]);
    state.badServerTokens.add("SERVER-TOKEN-1");
    calls.length = 0;
    const res = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: profile } });
    expect(res.statusCode).toBe(401);
    expect(String(res.headers["set-cookie"])).toContain("Max-Age=0");
    expect(calls.map((c) => c.url.pathname)).toEqual(["/playlists"]);
    expect(rows(dataDir, "SELECT 1 FROM sessions WHERE profile='7'")).toHaveLength(0);
    await app.close();
  });

  it("deletes the session when Plex refuses the re-switch", async () => {
    const { app, state, dataDir, events } = await fixture();
    const profile = await selectProfile(app, await signIn(app));
    state.badServerTokens.add("SERVER-TOKEN-1");
    state.homeStatusFor = () => 403;
    const res = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: profile } });
    expect(res.statusCode).toBe(401);
    expect(rows(dataDir, "SELECT 1 FROM sessions WHERE profile='7'")).toHaveLength(0);
    expect(events("profile_recovery")).toEqual([expect.objectContaining({ result: "failed", status: 403 })]);
    await app.close();
  });

  it.each([[500, 503], [429, 429]])("keeps the session when the re-switch fails for a transient reason (%i)", async (plexStatus, expected) => {
    const { app, state, dataDir } = await fixture();
    const profile = await selectProfile(app, await signIn(app));
    state.badServerTokens.add("SERVER-TOKEN-1");
    state.homeStatusFor = () => plexStatus;
    const res = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: profile } });
    expect(res.statusCode).toBe(expected);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(rows(dataDir, "SELECT 1 FROM sessions WHERE profile='7'")).toHaveLength(1);
    await app.close();
  });

  it("never re-switches a profile whose protection Plex did not state", async () => {
    const { app, state, calls, dataDir } = await fixture({ omitProtected: true });
    const profile = await selectProfile(app, await signIn(app));
    expect(rows<{ protected: number }>(dataDir, "SELECT protected FROM sessions WHERE profile='7'")).toEqual([{ protected: 1 }]);
    state.badServerTokens.add("SERVER-TOKEN-1");
    calls.length = 0;
    expect((await app.inject({ method: "GET", url: "/playlists", headers: { cookie: profile } })).statusCode).toBe(401);
    expect(calls.map((c) => c.url.pathname)).toEqual(["/playlists"]);
    await app.close();
  });
});

describe("credential safety", () => {
  it.each([498, 401])("never resends a PIN-bearing switch that answers %i, and does not refresh for it", async (status) => {
    const { app, state, count, calls } = await fixture({ protectedProfile: true });
    const cookie = await signIn(app);
    const page = await app.inject({ method: "GET", url: "/profiles", headers: { cookie } });
    const csrf = /const csrf="([^"]+)"/.exec(page.body)![1]!;
    state.switchStatus = status;
    const res = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, payload: { userId: "7", pin: "SYNTHETIC-PIN-1234" } });
    expect(res.statusCode).toBe(status === 401 ? 403 : 401);
    expect(count("/api/v2/home/users/synthetic-uuid-7/switch")).toBe(1);
    expect(count("/api/v2/auth/nonce")).toBe(0);
    expect(calls.filter((c) => c.body.includes("SYNTHETIC-PIN-1234"))).toHaveLength(1);
    await app.close();
  });

  it("does not follow redirects on plex.tv calls", async () => {
    const { app, state, count } = await fixture();
    const cookie = await signIn(app);
    state.homeRedirect = true;
    const res = await profilesJson(app, cookie);
    expect(res.statusCode).toBe(502);
    expect(count("/elsewhere")).toBe(0);
    expect(count("/api/v2/auth/nonce")).toBe(0);
    await app.close();
  });
});

describe("refresh races", () => {
  it("shares one refresh between concurrent requests that were all rejected", async () => {
    const { app, state, count } = await fixture();
    const cookie = await signIn(app);
    state.homeStatusFor = (token) => token === state.signInToken ? 498 : 200;
    state.nonceDelayMs = 60;
    const results = await Promise.all(Array.from({ length: 3 }, () => profilesJson(app, cookie)));
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(count("/api/v2/auth/nonce")).toBe(1);
    await app.close();
  });

  it("retries without refreshing again when another request already refreshed the token", async () => {
    const { app, state, count, calls, issued } = await fixture();
    const cookie = await signIn(app);
    state.homeStatusFor = (token) => token === state.signInToken ? 498 : 200;
    state.nonceDelayMs = 20;
    // The second request's rejection arrives long after the first request has finished refreshing.
    state.homeDelayMs = (n) => n === 2 ? 250 : 0;
    const results = await Promise.all([profilesJson(app, cookie), profilesJson(app, cookie)]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(count("/api/v2/auth/nonce")).toBe(1);
    expect(calls.filter((c) => c.url.pathname === "/api/v2/home/users").map((c) => c.headers.get("x-plex-token")))
      .toEqual([state.signInToken, state.signInToken, issued[0], issued[0]]);
    await app.close();
  });

  it("respects the rate-limit backoff on the reactive refresh path too", async () => {
    const { app, state, count, dataDir } = await fixture();
    const cookie = await signIn(app);
    state.homeStatusFor = (token) => token === state.signInToken ? 498 : 200;
    state.nonceStatus = 429;
    for (let i = 0; i < 2; i++) {
      const res = await profilesJson(app, cookie);
      expect(res.statusCode).toBe(429);
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
    expect(count("/api/v2/auth/nonce")).toBe(1);
    expect(rows(dataDir, "SELECT 1 FROM sessions")).toHaveLength(1);
    await app.close();
  });
});

describe("sliding session lifetime", () => {
  it("extends the session and re-sends the cookie at most once per day", async () => {
    const T0 = Date.UTC(2030, 0, 1, 12, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const { app, dataDir } = await fixture({ signInExp: () => inSeconds(7 * 24 * 3600) });
    const cookie = await signIn(app);
    const id = cookie.split("=")[1]!;
    const expires = () => rows<{ expires: number }>(dataDir, "SELECT expires FROM sessions")[0]!.expires;
    const ping = () => app.inject({ method: "GET", url: "/playlists", headers: { cookie } });
    expect(expires()).toBe(T0 + 30 * DAY_MS);

    vi.setSystemTime(T0 + 12 * 3600 * 1000);
    const early = await ping();
    expect(early.statusCode).toBe(200);
    expect(early.headers["set-cookie"]).toBeUndefined();
    expect(expires()).toBe(T0 + 30 * DAY_MS);

    vi.setSystemTime(T0 + 25 * 3600 * 1000);
    const extended = await ping();
    expect(extended.statusCode).toBe(200);
    expect(String(extended.headers["set-cookie"])).toBe(`plex_session=${id}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}`);
    expect(expires()).toBe(T0 + 25 * 3600 * 1000 + 30 * DAY_MS);

    expect((await ping()).headers["set-cookie"]).toBeUndefined();
    vi.setSystemTime(T0 + 48 * 3600 * 1000);
    expect((await ping()).headers["set-cookie"]).toBeUndefined();
    vi.setSystemTime(T0 + 51 * 3600 * 1000);
    expect(String((await ping()).headers["set-cookie"])).toContain(`plex_session=${id}`);
    expect(expires()).toBe(T0 + 51 * 3600 * 1000 + 30 * DAY_MS);
    await app.close();
  });

  it("sends a single session cookie when sign-in is started while the session is due for extension", async () => {
    const T0 = Date.UTC(2030, 0, 1, 12, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const { app } = await fixture({ signInExp: () => inSeconds(7 * 24 * 3600) });
    const cookie = await signIn(app);
    vi.setSystemTime(T0 + 25 * 3600 * 1000);
    const res = await app.inject({ method: "GET", url: "/auth/start", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.headers["set-cookie"])).toBe(false);
    await app.close();
  });

  it("keeps the sessionTtlMs option", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "plex-editor-test-")); dirs.push(dataDir);
    const { mock } = await fixture({ dataDir });
    const app = buildApp({ dataDir, appSecret: SECRET, clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: fetch, sessionTtlMs: 3600_000 });
    const started = await app.inject({ method: "GET", url: "/auth/start" });
    const state = /const state="([^"]+)"/.exec(started.body)![1]!;
    const polled = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state, cookie: cookieOf(started) } });
    expect(String(polled.headers["set-cookie"])).toContain("Max-Age=3600");
    await app.close();
  });
});

describe("schema migration for the protected column", () => {
  it("adds it to an old database, keeps existing rows, and treats an unknown profile as protected", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "plex-editor-test-")); dirs.push(dataDir);
    const old = new DatabaseSync(join(dataDir, "sessions.sqlite"));
    old.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, profile TEXT NOT NULL, token TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL, client_id TEXT, private_jwk TEXT, plex_token TEXT, account_token TEXT)");
    const enc = (v: string) => encryptToken(v, SECRET);
    const insert = old.prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?)");
    const later = Date.now() + 3600_000;
    insert.run("old-account", "", enc("synthetic-legacy-account"), "csrf", later, "plex-playlist-editor-old", enc('{"synthetic":"key"}'), enc("synthetic-legacy-account"), enc("synthetic-legacy-account"));
    insert.run("old-profile", "7", enc("SERVER-TOKEN-OLD"), "csrf", later, "plex-playlist-editor-old", enc('{"synthetic":"key"}'), enc("synthetic-old-plex"), enc("synthetic-legacy-account"));
    old.close();

    const { app, state, calls } = await fixture({ dataDir });
    expect(rows<{ name: string }>(dataDir, "PRAGMA table_info(sessions)").map((c) => c.name)).toContain("protected");
    expect((await app.inject({ method: "GET", url: "/playlists", headers: { cookie: "plex_session=old-account" } })).statusCode).toBe(200);
    state.badServerTokens.add("SERVER-TOKEN-OLD");
    calls.length = 0;
    const res = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: "plex_session=old-profile" } });
    expect(res.statusCode).toBe(401);
    expect(calls.map((c) => c.url.pathname)).toEqual(["/playlists"]);
    expect(rows(dataDir, "SELECT 1 FROM sessions WHERE id='old-profile'")).toHaveLength(0);
    await app.close();
  });
});

describe("secrets", () => {
  it("keeps tokens, nonces and keys out of the logs and the sqlite file", async () => {
    const { app, state, issued, logs, dataDir, calls } = await fixture({ signInExp: () => inSeconds(3600) });
    const account = await signIn(app);
    const profile = await selectProfile(app, account);
    state.badServerTokens.add("SERVER-TOKEN-1");
    await app.inject({ method: "GET", url: "/playlists", headers: { cookie: profile } });
    await app.close();

    const [{ private_jwk }] = rows<{ private_jwk: string }>(dataDir, "SELECT private_jwk FROM sessions LIMIT 1") as [{ private_jwk: string }];
    const d = (JSON.parse(decryptToken(private_jwk, SECRET)) as { d: string }).d;
    const nonces = calls.filter((c) => c.url.pathname === "/api/v2/auth/token").map((c) => (JSON.parse(c.body) as { jwt: string }).jwt);
    const secrets = [state.signInToken, ...issued, ...nonces, "SYNTHETIC-NONCE-1", d, "SERVER-TOKEN-1", "SERVER-TOKEN-2", "SWITCHED-1", "SWITCHED-2"];
    const output = logs.join(""), file = readFileSync(join(dataDir, "sessions.sqlite")).toString("latin1");
    expect(issued.length).toBeGreaterThan(0);
    for (const secret of secrets) { expect(output).not.toContain(secret); expect(file).not.toContain(secret); }
    expect(output).toContain('"event":"token_refresh"');
    expect(JSON.stringify(calls.map((c) => c.url.toString()))).not.toContain(d);
  });
});
