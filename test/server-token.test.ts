import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { buildApp, encryptToken } from "../src/server.js";
import { MockPlexServer } from "./mock-plex.js";

const dirs: string[] = [];
const mocks: MockPlexServer[] = [];
afterEach(async () => { for (const mock of mocks.splice(0)) await mock.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const SWITCHED = "SWITCHED-TOKEN-SYNTHETIC";
const SERVER_TOKEN = "SERVER-ACCESS-TOKEN-SYNTHETIC";
const MACHINE = "synthetic-machine-id";
type Call = { url: URL; method: string; headers: Headers };
type App = ReturnType<typeof buildApp>;
type Options = { resources?: () => Response; identity?: () => Response; accountToken?: string };

const goodResources = () => Response.json([
  { name: "Other", clientIdentifier: "someone-elses-server", provides: "server", accessToken: "OTHER-SERVER-TOKEN-SYNTHETIC" },
  { name: "Same box, player role", clientIdentifier: MACHINE, provides: "player", accessToken: "PLAYER-TOKEN-SYNTHETIC" },
  { name: "Synthetic PMS", clientIdentifier: MACHINE, provides: "server,client", accessToken: SERVER_TOKEN },
]);

async function fixture(options: Options = {}) {
  const calls: Call[] = [], playlistTokens: string[] = [], logs: string[] = [];
  const state = { pmsStatus: 200, homeStatus: 200 };
  const accountToken = options.accountToken ?? "SYNTHETIC-ACCOUNT-TOKEN";
  const mock = await MockPlexServer.start(async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? "GET", headers = new Headers(init?.headers);
    calls.push({ url, method, headers });
    if (url.pathname === "/api/v2/pins" && method === "POST") return Response.json({ id: 9, code: "SYNTH-CODE" });
    if (url.pathname === "/api/v2/pins/9") return Response.json({ authToken: accountToken });
    if (url.pathname === "/api/v2/user") return Response.json({ id: "account" });
    // Like plex.tv, reject any token but the account's on the Home endpoints (notably the server-scoped accessToken).
    const accountOnly = headers.get("x-plex-token") === accountToken;
    if (url.pathname === "/api/v2/home/users") return state.homeStatus !== 200 || !accountOnly ? new Response("synthetic", { status: state.homeStatus !== 200 ? state.homeStatus : 401 }) : Response.json({ users: [{ id: 7, uuid: "synthetic-uuid-7", title: "Kid", protected: false }] });
    if (url.pathname === "/api/v2/home/users/synthetic-uuid-7/switch") return accountOnly ? Response.json({ authToken: SWITCHED }, { status: 201 }) : new Response("synthetic", { status: 401 });
    if (url.pathname === "/identity") return options.identity?.() ?? Response.json({ MediaContainer: { machineIdentifier: MACHINE } });
    if (url.pathname === "/api/v2/resources") return options.resources?.() ?? goodResources();
    if (url.pathname === "/playlists") {
      playlistTokens.push(headers.get("x-plex-token") ?? "");
      return state.pmsStatus === 200 ? new Response('<MediaContainer><Playlist ratingKey="p1" title="Mine" playlistType="audio"/></MediaContainer>') : new Response("synthetic", { status: state.pmsStatus });
    }
    return new Response("missing", { status: 404 });
  });
  mocks.push(mock);
  const dataDir = mkdtempSync(join(tmpdir(), "plex-editor-test-")); dirs.push(dataDir);
  const logStream = new Writable({ write(chunk, _enc, callback) { logs.push(chunk.toString()); callback(); } });
  const app = buildApp({ dataDir, appSecret: "synthetic-secret-longer-than-32-characters", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: fetch, logStream });
  const events = (name: string) => logs.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === name);
  return { app, calls, playlistTokens, state, logs, events, dataDir, host: new URL(mock.url).host };
}

const cookieOf = (res: { headers: Record<string, unknown> }): string => String(res.headers["set-cookie"]).split(";")[0]!;
async function signIn(app: App) {
  const started = await app.inject({ method: "GET", url: "/auth/start" });
  const state = /const state="([^"]+)"/.exec(started.body)![1]!;
  const polled = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state, cookie: cookieOf(started) } });
  expect(polled.statusCode).toBe(200);
  const cookie = cookieOf(polled);
  const page = await app.inject({ method: "GET", url: "/profiles", headers: { cookie } });
  return { cookie, csrf: /const csrf="([^"]+)"/.exec(page.body)![1]! };
}
async function profileSession(app: App) {
  const account = await signIn(app);
  const res = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie: account.cookie, "x-csrf-token": account.csrf, "content-type": "application/json" }, payload: { userId: "7" } });
  expect(res.statusCode).toBe(302);
  return cookieOf(res);
}

describe("profile session server token", () => {
  it("stores the matching server's accessToken and queries resources with the switched token and session client id", async () => {
    const { app, calls, playlistTokens, events } = await fixture();
    const cookie = await profileSession(app);
    const clientId = calls.find((c) => c.url.pathname === "/api/v2/pins")!.headers.get("x-plex-client-identifier")!;

    const identity = calls.find((c) => c.url.pathname === "/identity")!;
    expect(identity.headers.get("x-plex-token")).toBeNull();
    expect(identity.headers.get("accept")).toBe("application/json");
    const resources = calls.find((c) => c.url.pathname === "/api/v2/resources")!;
    expect(resources.url.search).toBe("?includeHttps=1&includeRelay=1");
    expect(resources.headers.get("x-plex-token")).toBe(SWITCHED);
    expect(resources.headers.get("x-plex-client-identifier")).toBe(clientId);
    expect(resources.headers.get("x-plex-product")).toBe("Plex Playlist Editor");
    expect(resources.headers.get("accept")).toBe("application/json");

    expect((await app.inject({ method: "GET", url: "/playlists", headers: { cookie } })).statusCode).toBe(200);
    expect(playlistTokens).toEqual([SERVER_TOKEN]);
    expect(events("profile_server_token")).toHaveLength(0);
    await app.close();
  });

  it("accepts the XML identity form and caches the machine identifier after the first success", async () => {
    const { app, calls, playlistTokens } = await fixture({ identity: () => new Response(`<MediaContainer machineIdentifier="${MACHINE}"/>`) });
    const cookie = await profileSession(app);
    // Select a profile a second time from the account session's page flow.
    const account = await signIn(app);
    await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie: account.cookie, "x-csrf-token": account.csrf, "content-type": "application/json" }, payload: { userId: "7" } });
    await app.inject({ method: "GET", url: "/playlists", headers: { cookie } });
    expect(playlistTokens).toEqual([SERVER_TOKEN]);
    expect(calls.filter((c) => c.url.pathname === "/identity")).toHaveLength(1);
    expect(calls.filter((c) => c.url.pathname === "/api/v2/resources")).toHaveLength(2);
    await app.close();
  });

  it.each([
    { name: "no resource matches the machine id", reason: "no_matching_resource", options: { resources: () => Response.json([{ name: "x", clientIdentifier: "elsewhere", provides: "server", accessToken: "OTHER-TOKEN-SYNTHETIC" }]) } },
    { name: "the matching resource is not a server", reason: "no_matching_resource", options: { resources: () => Response.json([{ name: "x", clientIdentifier: MACHINE, provides: "player", accessToken: "PLAYER-TOKEN-SYNTHETIC" }]) } },
    { name: "the matching resource has no accessToken", reason: "no_access_token", options: { resources: () => Response.json([{ name: "x", clientIdentifier: MACHINE, provides: "server" }]) } },
    { name: "resources is unavailable", reason: "resources_unavailable", options: { resources: () => new Response("synthetic", { status: 500 }) } },
    { name: "the server identity is unavailable", reason: "identity_unavailable", options: { identity: () => new Response("synthetic", { status: 500 }) } },
  ])("falls back to the switched token and logs a token-free warning when $name", async ({ reason, options }) => {
    const { app, playlistTokens, events, logs } = await fixture(options);
    const cookie = await profileSession(app);
    await app.inject({ method: "GET", url: "/playlists", headers: { cookie } });
    expect(playlistTokens).toEqual([SWITCHED]);
    const [line, ...rest] = events("profile_server_token");
    expect(rest).toHaveLength(0);
    expect(line).toMatchObject({ level: 40, event: "profile_server_token", result: "fallback", reason });
    const output = logs.join("");
    for (const secret of [SWITCHED, SERVER_TOKEN, "SYNTHETIC-ACCOUNT-TOKEN", "OTHER-TOKEN-SYNTHETIC", "PLAYER-TOKEN-SYNTHETIC"]) expect(output).not.toContain(secret);
    await app.close();
  });

  it("never looks up resources or the server identity for the account session", async () => {
    const { app, calls, playlistTokens } = await fixture();
    const account = await signIn(app);
    expect((await app.inject({ method: "GET", url: "/playlists", headers: { cookie: account.cookie } })).statusCode).toBe(200);
    expect(playlistTokens).toEqual(["SYNTHETIC-ACCOUNT-TOKEN"]);
    expect(calls.some((c) => c.url.pathname === "/api/v2/resources" || c.url.pathname === "/identity")).toBe(false);
    await app.close();
  });
});

describe("plex_401 diagnostics", () => {
  it("logs host, path, session kind and token shape for a PMS 401, without the token or query string", async () => {
    const { app, state, events, logs, host } = await fixture();
    const cookie = await profileSession(app);
    state.pmsStatus = 401;
    const res = await app.inject({ method: "GET", url: "/playlists", headers: { cookie } });
    expect(res.statusCode).toBe(401);
    const lines = events("plex_401");
    // An unprotected profile is silently re-switched once, so the rejected request is made (and logged) twice.
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatchObject({ level: 40, event: "plex_401", host, path: "/playlists", session: "profile", tokenShape: `legacy:${SERVER_TOKEN.length}` });
    expect(Object.keys(lines[0]!).sort()).toEqual(["event", "host", "level", "msg", "path", "pid", "hostname", "session", "time", "tokenShape"].sort());
    const output = logs.join("");
    expect(output).not.toContain(SERVER_TOKEN);
    expect(output).not.toContain(SWITCHED);
    await app.close();
  });

  it("reports a JWT account token as 'jwt' without logging any part of it, and never logs query strings", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "synthetic-kid-secret" })).toString("base64url");
    const jwt = `${header}.${Buffer.from('{"synthetic":"payload-secret"}').toString("base64url")}.${Buffer.from("synthetic-signature").toString("base64url")}`;
    const { app, state, events, logs } = await fixture({ accountToken: jwt });
    const account = await signIn(app);
    state.homeStatus = 401;
    const res = await app.inject({ method: "GET", url: "/profiles", headers: { cookie: account.cookie } });
    expect(res.statusCode).toBe(302);
    const [line] = events("plex_401");
    expect(line).toMatchObject({ path: "/api/v2/home/users", session: "account", tokenShape: "jwt" });
    const output = logs.join("");
    for (const part of [jwt, ...jwt.split("."), "synthetic-kid-secret", "payload-secret", "EdDSA"]) expect(output).not.toContain(part);
    expect(output).not.toContain("deviceJWT");
    await app.close();
  });
});

const csrfOf = (html: string): string => /const csrf="([^"]+)"/.exec(html)![1]!;
const ACCOUNT = "SYNTHETIC-ACCOUNT-TOKEN";
const tokenOf = (c: Call): string | null => c.headers.get("x-plex-token");
const isPms = (c: Call): boolean => ["/playlists", "/library/sections"].includes(c.url.pathname) || c.url.pathname === "/identity";

describe("separate PMS and plex.tv tokens", () => {
  it("lists profiles as JSON for a profile session with the account token and keeps the session alive", async () => {
    const { app, calls, playlistTokens } = await fixture();
    const cookie = await profileSession(app);
    calls.length = 0;
    const list = await app.inject({ method: "GET", url: "/profiles?format=json", headers: { cookie } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([{ id: "7", title: "Kid", hasPin: false }]);
    expect(list.body).not.toContain("synthetic-uuid-7");
    expect(list.body).not.toContain(SERVER_TOKEN);
    expect(tokenOf(calls.find((c) => c.url.pathname === "/api/v2/home/users")!)).toBe(ACCOUNT);

    const home = await app.inject({ method: "GET", url: "/", headers: { cookie } });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('fetch("/profiles?format=json")');
    expect(home.body).not.toMatch(/fetch\(["']\/profiles["']\)/);
    expect(playlistTokens.at(-1)).toBe(SERVER_TOKEN);
    await app.close();
  });

  it("sends the resource accessToken only to the Plex Media Server and never to plex.tv", async () => {
    const { app, calls } = await fixture();
    const cookie = await profileSession(app);
    await app.inject({ method: "GET", url: "/profiles?format=json", headers: { cookie } });
    await app.inject({ method: "GET", url: "/", headers: { cookie } });
    const pms = calls.filter(isPms), plexTv = calls.filter((c) => !isPms(c));
    expect(pms.length).toBeGreaterThan(0);
    for (const c of pms.filter((c) => c.url.pathname === "/playlists")) expect(tokenOf(c)).toBe(SERVER_TOKEN);
    for (const c of plexTv) expect(tokenOf(c), c.url.pathname).not.toBe(SERVER_TOKEN);
    await app.close();
  });

  it("switches profile from a profile session using the account token for list and switch", async () => {
    const { app, calls, playlistTokens } = await fixture();
    const cookie = await profileSession(app);
    const page = await app.inject({ method: "GET", url: "/", headers: { cookie } });
    calls.length = 0;
    const res = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie, "x-csrf-token": csrfOf(page.body), "content-type": "application/json" }, payload: { userId: "7" } });
    expect(res.statusCode).toBe(302);
    const home = calls.find((c) => c.url.pathname === "/api/v2/home/users")!;
    const swtch = calls.find((c) => c.url.pathname.endsWith("/switch"))!;
    const resources = calls.find((c) => c.url.pathname === "/api/v2/resources")!;
    expect(tokenOf(home)).toBe(ACCOUNT);
    expect(tokenOf(swtch)).toBe(ACCOUNT);
    expect(tokenOf(resources)).toBe(SWITCHED);
    // The new session still works against both services.
    const next = cookieOf(res);
    expect((await app.inject({ method: "GET", url: "/", headers: { cookie: next } })).statusCode).toBe(200);
    expect(playlistTokens.at(-1)).toBe(SERVER_TOKEN);
    calls.length = 0;
    expect((await app.inject({ method: "GET", url: "/profiles?format=json", headers: { cookie: next } })).statusCode).toBe(200);
    expect(tokenOf(calls.find((c) => c.url.pathname === "/api/v2/home/users")!)).toBe(ACCOUNT);
    await app.close();
  });

  it("only drops the session for a plex.tv 401 on the session's own token, and answers the JSON list with 401 JSON", async () => {
    const { app, state, events } = await fixture({ resources: () => new Response("synthetic", { status: 401 }) });
    const account = await signIn(app);
    // A 401 from the resources lookup uses the freshly switched token, not the session's: it must not sign anyone out.
    const res = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie: account.cookie, "x-csrf-token": account.csrf, "content-type": "application/json" }, payload: { userId: "7" } });
    expect(res.statusCode).toBe(302);
    expect((await app.inject({ method: "GET", url: "/profiles?format=json", headers: { cookie: account.cookie } })).statusCode).toBe(200);
    expect(events("profile_server_token")[0]).toMatchObject({ reason: "resources_unavailable" });

    state.homeStatus = 401;
    const stale = await app.inject({ method: "GET", url: "/profiles?format=json", headers: { cookie: account.cookie } });
    expect(stale.statusCode).toBe(401);
    expect(stale.json()).toEqual({ error: "Plex rejected the session. Sign in again." });
    expect(String(stale.headers["set-cookie"])).toContain("Max-Age=0");
    await app.close();
  });

  it("opens a sessions table without plex_token/account_token and falls back to the stored token", async () => {
    const SECRET = "synthetic-secret-longer-than-32-characters";
    const first = await fixture();
    await first.app.close();
    const old = new DatabaseSync(join(first.dataDir, "sessions.sqlite"));
    old.exec("DROP TABLE sessions");
    old.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, profile TEXT NOT NULL, token TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL, client_id TEXT, private_jwk TEXT)");
    old.prepare("INSERT INTO sessions VALUES('old-session','',?,'csrf',?,'plex-playlist-editor-old',?)")
      .run(encryptToken(ACCOUNT, SECRET), Date.now() + 600_000, encryptToken('{"synthetic":"key"}', SECRET));
    old.close();

    const mock = mocks.at(-1)!; // the first fixture's mock is still running
    const calls: Call[] = [];
    const reopened = buildApp({ dataDir: first.dataDir, appSecret: SECRET, clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: (input, init) => { calls.push({ url: new URL(String(input)), method: init?.method ?? "GET", headers: new Headers(init?.headers) }); return fetch(input, init); } });
    const res = await reopened.inject({ method: "GET", url: "/profiles?format=json", headers: { cookie: "plex_session=old-session" } });
    expect(res.statusCode).toBe(200);
    expect(tokenOf(calls.find((c) => c.url.pathname === "/api/v2/home/users")!)).toBe(ACCOUNT);
    await reopened.close();
    const db = new DatabaseSync(join(first.dataDir, "sessions.sqlite"));
    const columns = (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((c) => c.name);
    db.close();
    expect(columns).toEqual(expect.arrayContaining(["plex_token", "account_token"]));
  });

  it("keeps all three tokens out of logs and encrypted in the sqlite file", async () => {
    const { app, logs, dataDir } = await fixture();
    const cookie = await profileSession(app);
    await app.inject({ method: "GET", url: "/profiles?format=json", headers: { cookie } });
    await app.inject({ method: "GET", url: "/", headers: { cookie } });
    await app.close();
    const output = logs.join("");
    const file = readFileSync(join(dataDir, "sessions.sqlite")).toString("latin1");
    for (const secret of [ACCOUNT, SWITCHED, SERVER_TOKEN]) { expect(output).not.toContain(secret); expect(file).not.toContain(secret); }
    const db = new DatabaseSync(join(dataDir, "sessions.sqlite"));
    const rows = db.prepare("SELECT token, plex_token, account_token FROM sessions").all() as Array<Record<string, string>>;
    db.close();
    expect(rows).toHaveLength(2);
    for (const row of rows) for (const value of Object.values(row)) expect(value.split(".")).toHaveLength(3);
  });
});
