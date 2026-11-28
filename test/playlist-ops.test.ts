import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/server.js";
import { MockPlexServer } from "./mock-plex.js";

const dirs: string[] = [];
const mocks: MockPlexServer[] = [];
afterEach(async () => { for (const mock of mocks.splice(0)) await mock.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function fixture(playlistsXml?: string) {
  const dir = mkdtempSync(join(tmpdir(), "plex-ops-test-")); dirs.push(dir);
  const writes: Array<{ method: string; path: string; search: string; token: string }> = [];
  const mock = await MockPlexServer.start(async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? "GET";
    const token = new Headers(init?.headers).get("X-Plex-Token") ?? "";
    if (url.pathname === "/api/v2/pins" && method === "POST") return Response.json({ id: 55, code: "SYNTH-CODE" });
    if (url.pathname === "/api/v2/pins/55") return Response.json({ authToken: "account-token" });
    if (url.pathname === "/api/v2/user") return Response.json({ id: "account" });
    if (url.pathname === "/api/v2/home/users") return Response.json({ users: [{ id: 101, uuid: "synthetic-uuid-101", title: "A", protected: false }, { id: 102, uuid: "synthetic-uuid-102", title: "B", protected: false }] });
    if (url.pathname.startsWith("/api/v2/home/users/") && url.pathname.endsWith("/switch")) {
      const id = url.pathname.includes("synthetic-uuid-101") ? "101" : "102";
      return Response.json({ authToken: `token-${id}` }, { status: 201 });
    }
    if (url.pathname === "/playlists" && method === "GET") return new Response(playlistsXml ?? '<MediaContainer><Playlist ratingKey="playlist-a" title="A list" userId="101"/><Playlist ratingKey="playlist-b" title="B list" userId="102"/></MediaContainer>');
    if (url.pathname === "/playlists" && method === "POST") {
      writes.push({ method, path: url.pathname, search: url.search, token });
      return new Response('<MediaContainer><Playlist ratingKey="new-list" title="New list" userId="101"/></MediaContainer>');
    }
    if (url.pathname === "/identity") return new Response('<MediaContainer machineIdentifier="synthetic-server-id"/>');
    if (url.pathname === "/api/v2/resources") return Response.json([{ name: "Synthetic PMS", clientIdentifier: "synthetic-server-id", provides: "server,player", accessToken: `server-token-for-${token}` }]);
    if (url.pathname === "/library/sections") return new Response('<MediaContainer><Directory key="/library/sections/music-1" type="artist" title="Synthetic Music"/></MediaContainer>');
    if (url.pathname.startsWith("/playlists/") && method !== "GET") {
      writes.push({ method, path: url.pathname, search: url.search, token });
      return new Response("<MediaContainer/>");
    }
    return new Response("missing", { status: 404 });
  });
  mocks.push(mock);
  const app = buildApp({ dataDir: dir, appSecret: "playlist-test-secret-longer-than-thirty-two", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: fetch });
  return { app, writes };
}
async function session(app: ReturnType<typeof buildApp>, profileId: string): Promise<{ cookie: string; csrf: string }> {
  const started = await app.inject({ method: "GET", url: "/auth/start" });
  const pendingCookie = started.headers["set-cookie"]!.split(";")[0]!;
  const state = /const state="([^"]+)"/.exec(started.body)![1]!;
  const login = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state, cookie: pendingCookie } });
  const accountCookie = login.headers["set-cookie"]!.split(";")[0]!;
  const accountPage = await app.inject({ method: "GET", url: "/profiles", headers: { cookie: accountCookie } });
  const accountCsrf = /const csrf="([^"]+)"/.exec(accountPage.body)![1]!;
  const switched = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie: accountCookie, "x-csrf-token": accountCsrf, "content-type": "application/json" }, payload: { userId: profileId } });
  const cookie = switched.headers["set-cookie"]!.split(";")[0]!;
  const page = await app.inject({ method: "GET", url: "/", headers: { cookie } });
  return { cookie, csrf: /const csrf="([^"]+)"/.exec(page.body)![1]! };
}

describe("PMS playlist endpoints with server-side ownership checks", () => {
  it("lists and creates playlists, adds/removes/reorders items, and denies another profile before writing", async () => {
    const { app, writes } = await fixture();
    const a = await session(app, "101"), b = await session(app, "102");
    const list = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: a.cookie } });
    expect(list.json()).toEqual([{ id: "playlist-a", title: "A list", ownerId: "101" }]);
    const created = await app.inject({ method: "POST", url: "/playlists", headers: { cookie: a.cookie, "x-csrf-token": a.csrf, "content-type": "application/json" }, payload: { title: "New list" } });
    expect(created.statusCode).toBe(201);
    expect(writes.at(-1)?.token).toBe("server-token-for-token-101");
    expect(writes.at(-1)?.search).toContain("title=New%20list");
    expect(writes.at(-1)?.search).toContain("server%3A%2F%2Fsynthetic-server-id%2Fcom.plexapp.plugins.library%2Flibrary%2Fsections%2Fmusic-1");
    const add = await app.inject({ method: "POST", url: "/playlists/playlist-a/tracks", headers: { cookie: a.cookie, "x-csrf-token": a.csrf, "content-type": "application/json" }, payload: { trackUri: "library://synthetic/track/1" } });
    expect(add.statusCode).toBe(200);
    expect(writes.at(-1)).toMatchObject({ method: "PUT", path: "/playlists/playlist-a/items" });
    expect(writes.at(-1)?.search).toContain("uri=library%3A%2F%2Fsynthetic%2Ftrack%2F1");
    const remove = await app.inject({ method: "DELETE", url: "/playlists/playlist-a/tracks?itemId=item-1", headers: { cookie: a.cookie, "x-csrf-token": a.csrf } });
    expect(remove.statusCode).toBe(200);
    expect(writes.at(-1)).toMatchObject({ method: "DELETE", path: "/playlists/playlist-a/items/item-1" });
    const reorder = await app.inject({ method: "POST", url: "/playlists/playlist-a/reorder", headers: { cookie: a.cookie, "x-csrf-token": a.csrf, "content-type": "application/json" }, payload: { itemIds: ["item-2", "item-1"] } });
    expect(reorder.statusCode).toBe(200);
    expect(writes.at(-1)?.search).toContain("playlistItems[0]=item-2");
    const writeCount = writes.length;
    const denied = await app.inject({ method: "POST", url: "/playlists/playlist-a/tracks", headers: { cookie: b.cookie, "x-csrf-token": b.csrf, "content-type": "application/json" }, payload: { trackUri: "library://synthetic/track/2" } });
    expect(denied.statusCode).toBe(404);
    expect(writes).toHaveLength(writeCount);
    await app.close();
  });
  it("excludes a playlist with no userId attribute and rejects writes to it", async () => {
    const { app, writes } = await fixture('<MediaContainer><Playlist ratingKey="playlist-a" title="A list" userId="101"/><Playlist ratingKey="orphan" title="Orphan list"/></MediaContainer>');
    const a = await session(app, "101");
    const list = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: a.cookie } });
    expect(list.json()).toEqual([{ id: "playlist-a", title: "A list", ownerId: "101" }]);
    const writeCount = writes.length;
    const write = await app.inject({ method: "POST", url: "/playlists/orphan/tracks", headers: { cookie: a.cookie, "x-csrf-token": a.csrf, "content-type": "application/json" }, payload: { trackUri: "library://synthetic/track/1" } });
    expect(write.statusCode).toBe(404);
    expect(writes).toHaveLength(writeCount);
    await app.close();
  });
});
