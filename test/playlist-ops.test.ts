import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/server.js";
import { MockPlexServer } from "./mock-plex.js";

const dirs: string[] = [];
const mocks: MockPlexServer[] = [];
afterEach(async () => { for (const mock of mocks.splice(0)) await mock.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

// Like Plex, the server answers /playlists with only the calling token's playlists, and without a userId attribute.
const audio = (id: string, title: string, extra = "") => `<Playlist ratingKey="${id}" title="${title}" playlistType="audio" smart="0"${extra}/>`;
const DEFAULT_LISTS: Record<string, string> = {
  "server-token-for-token-101": `<MediaContainer>${audio("playlist-a", "A list")}</MediaContainer>`,
  "server-token-for-token-102": `<MediaContainer>${audio("playlist-b", "B list")}</MediaContainer>`,
};
async function fixture(lists: Record<string, string> = DEFAULT_LISTS) {
  const dir = mkdtempSync(join(tmpdir(), "plex-ops-test-")); dirs.push(dir);
  const reads: URL[] = [];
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
    if (url.pathname === "/playlists" && method === "GET") { reads.push(url); return new Response(lists[token] ?? "<MediaContainer/>"); }
    if (url.pathname === "/playlists" && method === "POST") {
      writes.push({ method, path: url.pathname, search: url.search, token });
      return new Response('<MediaContainer><Playlist ratingKey="new-list" title="New list" playlistType="audio" smart="0"/></MediaContainer>');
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
  return { app, writes, reads };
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

const post = (cookie: string, csrf: string, url: string, payload: unknown) => ({ method: "POST" as const, url, headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, payload: payload as object });

describe("PMS playlist endpoints scoped to the session's own playlists", () => {
  it("lists a playlist without userId for the session token, and edits it; another profile cannot touch it", async () => {
    const { app, writes, reads } = await fixture();
    const a = await session(app, "101"), b = await session(app, "102");
    const list = await app.inject({ method: "GET", url: "/playlists", headers: { cookie: a.cookie } });
    expect(list.json()).toEqual([{ id: "playlist-a", title: "A list", smart: false }]);
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) expect(read.searchParams.get("playlistType")).toBe("audio");
    const created = await app.inject(post(a.cookie, a.csrf, "/playlists", { title: "New list" }));
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual([{ id: "new-list", title: "New list", smart: false }]);
    expect(writes.at(-1)?.token).toBe("server-token-for-token-101");
    expect(writes.at(-1)?.search).toContain("title=New%20list");
    expect(writes.at(-1)?.search).toContain("server%3A%2F%2Fsynthetic-server-id%2Fcom.plexapp.plugins.library%2Flibrary%2Fsections%2Fmusic-1");
    const add = await app.inject(post(a.cookie, a.csrf, "/playlists/playlist-a/tracks", { trackUri: "library://synthetic/track/1" }));
    expect(add.statusCode).toBe(200);
    expect(writes.at(-1)).toMatchObject({ method: "PUT", path: "/playlists/playlist-a/items" });
    expect(writes.at(-1)?.search).toContain("uri=library%3A%2F%2Fsynthetic%2Ftrack%2F1");
    const remove = await app.inject({ method: "DELETE", url: "/playlists/playlist-a/tracks?itemId=item-1", headers: { cookie: a.cookie, "x-csrf-token": a.csrf } });
    expect(remove.statusCode).toBe(200);
    expect(writes.at(-1)).toMatchObject({ method: "DELETE", path: "/playlists/playlist-a/items/item-1" });
    const reorder = await app.inject(post(a.cookie, a.csrf, "/playlists/playlist-a/reorder", { itemIds: ["item-2", "item-1"] }));
    expect(reorder.statusCode).toBe(200);
    expect(writes.at(-1)?.search).toContain("playlistItems[0]=item-2");
    const del = await app.inject({ method: "DELETE", url: "/playlists/playlist-a", headers: { cookie: a.cookie, "x-csrf-token": a.csrf } });
    expect(del.statusCode).toBe(200);
    const writeCount = writes.length;
    const denied = await app.inject(post(b.cookie, b.csrf, "/playlists/playlist-a/tracks", { trackUri: "library://synthetic/track/2" }));
    expect(denied.statusCode).toBe(404);
    expect(denied.json()).toEqual({ error: "Playlist not found" });
    expect(writes).toHaveLength(writeCount);
    await app.close();
  });

  it("hides a playlist whose userId differs from the session's, and answers 404 for it", async () => {
    const { app, writes } = await fixture({ "server-token-for-token-101": `<MediaContainer>${audio("playlist-a", "A list", ' userId="101"')}${audio("theirs", "Theirs", ' userId="999"')}</MediaContainer>` });
    const a = await session(app, "101");
    expect((await app.inject({ method: "GET", url: "/playlists", headers: { cookie: a.cookie } })).json()).toEqual([{ id: "playlist-a", title: "A list", smart: false }]);
    const writeCount = writes.length;
    const write = await app.inject(post(a.cookie, a.csrf, "/playlists/theirs/tracks", { trackUri: "library://synthetic/track/1" }));
    expect(write.statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: "/playlists/theirs", headers: { cookie: a.cookie, "x-csrf-token": a.csrf } })).statusCode).toBe(404);
    expect(writes).toHaveLength(writeCount);
    await app.close();
  });

  it("hides a video playlist and answers 404 for it", async () => {
    const { app, writes } = await fixture({ "server-token-for-token-101": `<MediaContainer>${audio("playlist-a", "A list")}<Playlist ratingKey="movies" title="Movies" playlistType="video" smart="0"/><Playlist ratingKey="untyped" title="Untyped" smart="0"/></MediaContainer>` });
    const a = await session(app, "101");
    expect((await app.inject({ method: "GET", url: "/playlists", headers: { cookie: a.cookie } })).json()).toEqual([{ id: "playlist-a", title: "A list", smart: false }]);
    const writeCount = writes.length;
    for (const id of ["movies", "untyped"]) expect((await app.inject(post(a.cookie, a.csrf, `/playlists/${id}/tracks`, { trackUri: "library://synthetic/track/1" }))).statusCode).toBe(404);
    expect(writes).toHaveLength(writeCount);
    await app.close();
  });

  it("lists a smart playlist but refuses item edits, reorder and delete with 400", async () => {
    const { app, writes } = await fixture({ "server-token-for-token-101": `<MediaContainer>${audio("playlist-a", "A list")}<Playlist ratingKey="smart-1" title="Recently added" playlistType="audio" smart="1"/></MediaContainer>` });
    const a = await session(app, "101");
    expect((await app.inject({ method: "GET", url: "/playlists", headers: { cookie: a.cookie } })).json()).toEqual([
      { id: "playlist-a", title: "A list", smart: false }, { id: "smart-1", title: "Recently added", smart: true }]);
    const writeCount = writes.length;
    const message = { error: "Smart playlists can't be edited here." };
    const attempts = [
      app.inject(post(a.cookie, a.csrf, "/playlists/smart-1/tracks", { trackUri: "library://synthetic/track/1" })),
      app.inject({ method: "DELETE", url: "/playlists/smart-1/tracks?itemId=item-1", headers: { cookie: a.cookie, "x-csrf-token": a.csrf } }),
      app.inject(post(a.cookie, a.csrf, "/playlists/smart-1/reorder", { itemIds: ["item-2", "item-1"] })),
      app.inject({ method: "DELETE", url: "/playlists/smart-1", headers: { cookie: a.cookie, "x-csrf-token": a.csrf } }),
    ];
    for (const res of await Promise.all(attempts)) { expect(res.statusCode).toBe(400); expect(res.json()).toEqual(message); }
    expect(writes).toHaveLength(writeCount);
    await app.close();
  });
});
