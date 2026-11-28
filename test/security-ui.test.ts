import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { buildApp, plexErrorMessage } from "../src/server.js";
import { MockPlexServer } from "./mock-plex.js";

const dirs: string[] = [];
const mocks: MockPlexServer[] = [];
afterEach(async () => { for (const mock of mocks.splice(0)) await mock.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function temp(): string { const dir = mkdtempSync(join(tmpdir(), "plex-security-test-")); dirs.push(dir); return dir; }

async function fakePlex(overrides: { status?: number; logStream?: Writable; ttl?: number } = {}) {
  let playlistReads = 0;
  const mock = await MockPlexServer.start(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 88, code: "CODE-ONLY-SYNTHETIC" });
    if (url.pathname === "/api/v2/pins/88") return Response.json({ authToken: "TOKEN-ONLY-SYNTHETIC" });
    if (url.pathname === "/api/v2/user") return Response.json({ id: "account" });
    if (url.pathname === "/api/v2/home/users") return Response.json({ users: [{ id: 5, uuid: "synthetic-uuid-5", title: "Synthetic", protected: true }] });
    if (url.pathname === "/api/v2/home/users/synthetic-uuid-5/switch") return Response.json({ authToken: "PROFILE-TOKEN-SYNTHETIC" }, { status: 201 });
    if (url.pathname === "/identity") return Response.json({ MediaContainer: { machineIdentifier: "synthetic-machine" } });
    if (url.pathname === "/api/v2/resources") return Response.json([{ name: "Synthetic PMS", clientIdentifier: "synthetic-machine", provides: "server", accessToken: "SERVER-TOKEN-SYNTHETIC" }]);
    if (url.pathname === "/playlists") {
      if (overrides.status && ++playlistReads > 1) return new Response('<MediaContainer message="Synthetic Plex error"/>', { status: overrides.status });
      return new Response('<MediaContainer><Playlist ratingKey="playlist" title="Playlist" playlistType="audio"/></MediaContainer>');
    }
    return new Response("<MediaContainer/>");
  });
  mocks.push(mock);
  const app = buildApp({
    dataDir: temp(), appSecret: "security-test-secret-longer-than-thirty-two-characters",
    clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: fetch,
    ...(overrides.ttl === undefined ? {} : { sessionTtlMs: overrides.ttl }),
    ...(overrides.logStream ? { logStream: overrides.logStream } : {}),
  });
  return { app, mock };
}

async function loginCookie(app: ReturnType<typeof buildApp>): Promise<string> {
  const started = await app.inject({ method: "GET", url: "/auth/start" });
  const cookie = started.headers["set-cookie"]!.split(";")[0]!;
  const state = /const state="([^"]+)"/.exec(started.body)![1]!;
  const signedIn = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state, cookie } });
  return signedIn.headers["set-cookie"]!.split(";")[0]!;
}
async function login(app: ReturnType<typeof buildApp>): Promise<{ cookie: string; csrf: string }> {
  const cookie = await loginCookie(app);
  const html = await app.inject({ method: "GET", url: "/profiles", headers: { cookie } });
  const csrf = /const csrf="([^"]+)"/.exec(html.body)![1]!;
  const switched = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie, "x-csrf-token": csrf }, payload: { userId: "5", pin: "TEST-PIN" } });
  const profileCookie = switched.headers["set-cookie"]!.split(";")[0]!;
  const home = await app.inject({ url: "/", headers: { cookie: profileCookie } });
  return { cookie: profileCookie, csrf: /const csrf="([^"]+)"/.exec(home.body)![1]! };
}

describe("security and error behavior", () => {
  it("rejects missing or incorrect CSRF tokens on every mutating route", async () => {
    const { app } = await fakePlex(), s = await login(app);
    const calls = [
      { method: "POST", url: "/playlists", payload: { title: "x" } },
      { method: "POST", url: "/profiles/select", payload: { userId: "5", pin: "PIN-SYNTHETIC" } },
      { method: "POST", url: "/playlists/playlist/tracks", payload: { trackUri: "synthetic://track" } },
      { method: "DELETE", url: "/playlists/playlist/tracks?itemId=item" },
      { method: "POST", url: "/playlists/playlist/reorder", payload: { itemIds: ["item"] } },
      { method: "DELETE", url: "/playlists/playlist" },
    ] as const;
    for (const call of calls) {
      const res = await app.inject({ ...call, headers: { cookie: s.cookie, ...(call.payload ? { "content-type": "application/json" } : {}), "x-csrf-token": "wrong" } });
      expect(res.statusCode, `${call.method} ${call.url}`).toBe(403);
    }
    const poll = await app.inject({ method: "POST", url: "/auth/poll/not-a-state", headers: { "x-csrf-token": "wrong" } });
    expect(poll.statusCode).toBe(403);
    await app.close();
  });

  it("rejects expired sessions", async () => {
    const { app } = await fakePlex({ ttl: -1 }), cookie = await loginCookie(app);
    const response = await app.inject({ method: "GET", url: "/playlists", headers: { cookie } });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("maps Plex 401, 404, 5xx, and network failures to readable messages", async () => {
    expect(plexErrorMessage(401)).toMatch(/sign in again/i);
    expect(plexErrorMessage(404)).toMatch(/not found/i);
    expect(plexErrorMessage(503)).toMatch(/temporarily unavailable/i);
    for (const [status, expected] of [[401, 401], [404, 404], [503, 503]] as const) {
      const { app } = await fakePlex({ status });
      const s = await login(app);
      const response = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: s.cookie } });
      expect(response.statusCode).toBe(expected);
      expect(response.json().error).toContain("Synthetic Plex error");
      await app.close();
    }
    const { app, mock } = await fakePlex(), s = await login(app);
    await mock.close();
    const response = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: s.cookie } });
    expect(response.statusCode).toBe(502);
    expect(response.json().error).toMatch(/could not reach plex/i);
    await app.close();
  });

  it("does not include synthetic token or PIN values in application logs", async () => {
    let output = "";
    const stream = new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); callback(); } });
    const { app } = await fakePlex({ logStream: stream }), s = await login(app);
    await app.inject({
      method: "POST", url: "/profiles/select",
      headers: { cookie: s.cookie, "x-csrf-token": s.csrf, "content-type": "application/json" },
      payload: { userId: "5", pin: "PIN-DO-NOT-LOG-SYNTHETIC" },
    });
    await app.close();
    expect(output).not.toContain("TOKEN-ONLY-SYNTHETIC");
    expect(output).not.toContain("PROFILE-TOKEN-SYNTHETIC");
    expect(output).not.toContain("SERVER-TOKEN-SYNTHETIC");
    expect(output).not.toContain("PIN-DO-NOT-LOG-SYNTHETIC");
    expect(output).not.toContain("x-plex-token");
  });
});
