import { afterEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { isArtPath, pickMusicSection, xmlAttributes, parseAlbums, parseTracks, registerLibraryRoutes, type UiSession } from "../src/library.js";
import { renderMainPage } from "../src/ui/main-page.js";
import { MockPlexServer } from "./mock-plex.js";

// All data here is synthetic.
const ITEMS = (ids: Array<[string, string]>) => `<MediaContainer size="${ids.length}">${ids.map(([item, track]) =>
  `<Track ratingKey="${track}" playlistItemID="${item}" title="Song ${track}" grandparentTitle="Synthetic Band" parentTitle="Synthetic Album" parentRatingKey="900" parentThumb="/library/metadata/900/thumb/1" duration="215000"/>`).join("")}</MediaContainer>`;

const mocks: MockPlexServer[] = [];
afterEach(async () => { for (const m of mocks.splice(0)) await m.close(); });

type Call = { method: string; path: string; search: URLSearchParams; headers: Headers };
async function fixture() {
  const calls: Call[] = [];
  let items: Array<[string, string]> = [["11", "501"], ["12", "502"], ["13", "503"]];
  const mock = await MockPlexServer.start(async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname, search: url.searchParams, headers: new Headers(init?.headers) });
    if (url.pathname === "/identity") return new Response('<MediaContainer machineIdentifier="synthetic-machine"/>');
    if (url.pathname === "/library/sections") return new Response('<MediaContainer><Directory key="4" type="movie" title="Films"/><Directory key="7" type="artist" title="Music"/></MediaContainer>');
    if (url.pathname === "/playlists/77/items" && method === "GET") return new Response(ITEMS(items));
    if (url.pathname === "/playlists/77/items" && method === "PUT") { items = [...items, ["14", url.searchParams.get("uri")!.split("/").pop()!]]; return new Response("<MediaContainer/>"); }
    if (url.pathname === "/playlists/77/items/14/move" && method === "PUT") { const after = url.searchParams.get("after"); const moved = items.find((i) => i[0] === "14")!; items = items.filter((i) => i[0] !== "14"); const at = after ? items.findIndex((i) => i[0] === after) + 1 : 0; items.splice(at, 0, moved); return new Response("<MediaContainer/>"); }
    if (/^\/playlists\/77\/items\/\d+\/move$/.test(url.pathname)) return new Response("<MediaContainer/>");
    if (/^\/playlists\/77\/items\/\d+$/.test(url.pathname) && method === "DELETE") { const id = url.pathname.split("/").pop(); items = items.filter((i) => i[0] !== id); return new Response("<MediaContainer/>"); }
    if (url.pathname === "/library/sections/7/albums") return new Response('<MediaContainer totalSize="130"><Directory type="album" ratingKey="900" title="Synthetic &amp; Album" parentTitle="Synthetic Band" year="2020" leafCount="9" thumb="/library/metadata/900/thumb/1"/></MediaContainer>');
    // A real server answers allLeaves with an empty container for albums; only /children carries the tracks.
    if (url.pathname === "/library/metadata/900/allLeaves") return new Response('<MediaContainer size="0"/>');
    if (url.pathname === "/library/metadata/900/children") return new Response(ITEMS([["", "501"], ["", "502"]]).replace(/ playlistItemID=""/g, ""));
    if (url.pathname === "/hubs/search") return new Response('<MediaContainer><Hub type="track"><Track ratingKey="501" title="Found Song" grandparentTitle="Synthetic Band" parentTitle="Synthetic Album" duration="1000"/></Hub><Hub type="album"><Directory ratingKey="900" type="album" title="Synthetic Album"/></Hub></MediaContainer>');
    if (url.pathname === "/photo/:/transcode") return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
    return new Response("missing", { status: 404 });
  });
  mocks.push(mock);
  const session: UiSession = { profileId: "101", token: "synthetic-token", csrf: "synthetic-csrf" };
  const app = Fastify();
  registerLibraryRoutes(app, {
    async requireSession(req: FastifyRequest, reply: FastifyReply) { if (req.headers.cookie !== "ok") { await reply.code(401).send({ error: "Sign in required" }); return; } return session; },
    async requireCsrf(req: FastifyRequest, reply: FastifyReply) { if (req.headers.cookie !== "ok") { await reply.code(401).send({ error: "Sign in required" }); return; } if (req.headers["x-csrf-token"] !== session.csrf) { await reply.code(403).send({ error: "Invalid CSRF token" }); return; } return session; },
    plex: (s, path, method = "GET", headers = {}) => fetch(`${mock.url}${path}`, { method, headers: { "X-Plex-Token": s.token, ...headers } }),
    async bodyOrError(r) { const b = await r.text(); if (!r.ok) throw new Error(`Plex ${r.status}`); return b; },
    async ownPlaylist(_s, id) { return id === "77" ? { smart: false } : id === "78" ? { smart: true } : undefined; },
    async sendPlexError(reply, error, _req) { return reply.code(502).send({ error: error instanceof Error ? error.message : "error" }); },
  });
  const h = { cookie: "ok", "x-csrf-token": "synthetic-csrf" };
  return { app, calls, h, writes: () => calls.filter((c) => c.method !== "GET") };
}

describe("library parsing", () => {
  it("reads tracks and albums with exact attribute names and decoded entities", () => {
    const [t] = parseTracks('<Track ratingKey="5" playlistItemID="9" title="A &amp; B" grandparentTitle="Band" parentTitle="Album" parentRatingKey="3" duration="61000" parentThumb="/library/metadata/3/thumb/2"/>');
    expect(t).toEqual({ itemId: "9", trackId: "5", title: "A & B", artist: "Band", album: "Album", albumId: "3", durationMs: 61000, art: "/art?path=%2Flibrary%2Fmetadata%2F3%2Fthumb%2F2" });
    expect(parseAlbums('<Directory type="album" ratingKey="3" title="Album" parentTitle="Band"/>')[0]).toEqual({ albumId: "3", title: "Album", artist: "Band" });
    expect(parseTracks('<Track ratingKey="../x" title="Bad"/>')).toEqual([]);
  });
  it("only allows Plex library artwork paths through the art proxy", () => {
    expect(isArtPath("/library/metadata/12/thumb/1700000000")).toBe(true);
    for (const bad of ["/library/metadata/12/thumb/1?X-Plex-Token=x", "http://evil/x", "/library/../identity", "/library/metadata/12/file"]) expect(isArtPath(bad)).toBe(false);
  });
});

describe("main screen JSON routes", () => {
  it("refuses item changes on a smart playlist with 400 and sends nothing to Plex", async () => {
    const { app, h, writes } = await fixture();
    const smart = { error: "Smart playlists can't be edited here." };
    for (const res of [
      await app.inject({ method: "POST", url: "/api/playlists/78/items", headers: h, payload: { trackId: "600" } }),
      await app.inject({ method: "DELETE", url: "/api/playlists/78/items/11", headers: h }),
      await app.inject({ method: "POST", url: "/api/playlists/78/move", headers: h, payload: { itemId: "11" } }),
    ]) { expect(res.statusCode).toBe(400); expect(res.json()).toEqual(smart); }
    expect(writes()).toEqual([]);
  });
  it("lists playlist items and refuses playlists the profile does not own", async () => {
    const { app, h, writes } = await fixture();
    const list = await app.inject({ url: "/api/playlists/77/items", headers: h });
    expect(list.statusCode).toBe(200);
    expect(list.json().map((t: { itemId: string }) => t.itemId)).toEqual(["11", "12", "13"]);
    expect((await app.inject({ url: "/api/playlists/88/items", headers: h })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/playlists/88/items", headers: h, payload: { trackId: "600" } })).statusCode).toBe(404);
    expect(writes()).toEqual([]);
  });
  it("requires a session and the CSRF token before any write", async () => {
    const { app, writes } = await fixture();
    expect((await app.inject({ url: "/api/library/albums" })).statusCode).toBe(401);
    for (const call of [
      { method: "POST" as const, url: "/api/playlists/77/items", payload: { trackId: "600" } },
      { method: "POST" as const, url: "/api/playlists/77/move", payload: { itemId: "11" } },
      { method: "DELETE" as const, url: "/api/playlists/77/items/11" },
    ]) expect((await app.inject({ ...call, headers: { cookie: "ok", "x-csrf-token": "wrong" } })).statusCode).toBe(403);
    expect(writes()).toEqual([]);
  });
  it("adds a track at a position by appending with a server URI and moving it after the previous item", async () => {
    const { app, h, writes } = await fixture();
    const res = await app.inject({ method: "POST", url: "/api/playlists/77/items", headers: h, payload: { trackId: "600", position: 1 } });
    expect(res.statusCode).toBe(201);
    expect(res.json().items.map((t: { trackId: string }) => t.trackId)).toEqual(["501", "600", "502", "503"]);
    expect(res.json().added).toBe("14");
    const [put, move] = writes();
    expect(put!.search.get("uri")).toBe("server://synthetic-machine/com.plexapp.plugins.library/library/metadata/600");
    expect(move!.path).toBe("/playlists/77/items/14/move");
    expect(move!.search.get("after")).toBe("11");
  });
  it("adds to the start with a move that has no after, and to the end with no move", async () => {
    const a = await fixture();
    await a.app.inject({ method: "POST", url: "/api/playlists/77/items", headers: a.h, payload: { trackId: "600", position: 0 } });
    expect(a.writes().map((w) => [w.path, w.search.has("after")])).toEqual([["/playlists/77/items", false], ["/playlists/77/items/14/move", false]]);
    const b = await fixture();
    await b.app.inject({ method: "POST", url: "/api/playlists/77/items", headers: b.h, payload: { trackId: "600" } });
    expect(b.writes().map((w) => w.path)).toEqual(["/playlists/77/items"]);
  });
  it("rejects bad input without calling Plex", async () => {
    const { app, h, writes } = await fixture();
    for (const payload of [{ trackId: "6/0" }, { trackId: "600", position: -1 }, { trackId: "600", position: 1.5 }])
      expect((await app.inject({ method: "POST", url: "/api/playlists/77/items", headers: h, payload })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/playlists/77/move", headers: h, payload: { itemId: "11", afterItemId: "11" } })).statusCode).toBe(400);
    expect(writes()).toEqual([]);
  });
  it("moves with the documented move endpoint and removes by playlist item ID", async () => {
    const { app, h, writes } = await fixture();
    await app.inject({ method: "POST", url: "/api/playlists/77/move", headers: h, payload: { itemId: "13", afterItemId: "11" } });
    await app.inject({ method: "POST", url: "/api/playlists/77/move", headers: h, payload: { itemId: "13", afterItemId: null } });
    const del = await app.inject({ method: "DELETE", url: "/api/playlists/77/items/12", headers: h });
    expect(del.json().map((t: { itemId: string }) => t.itemId)).toEqual(["11", "13"]);
    expect(writes().map((w) => [w.method, w.path, w.search.get("after")])).toEqual([
      ["PUT", "/playlists/77/items/13/move", "11"], ["PUT", "/playlists/77/items/13/move", null], ["DELETE", "/playlists/77/items/12", null]]);
  });
  it("pages albums from the music section, lists album tracks, and searches tracks", async () => {
    const { app, h, calls } = await fixture();
    const albums = await app.inject({ url: "/api/library/albums?start=60", headers: h });
    expect(albums.json()).toMatchObject({ start: 60, total: 130, albums: [{ albumId: "900", title: "Synthetic & Album", year: 2020, trackCount: 9 }] });
    const albumCall = calls.find((c) => c.path === "/library/sections/7/albums")!;
    expect([albumCall.headers.get("X-Plex-Container-Start"), albumCall.headers.get("X-Plex-Container-Size")]).toEqual(["60", "60"]);
    expect((await app.inject({ url: "/api/library/albums/900/tracks", headers: h })).json()).toHaveLength(2);
    expect(calls.some((c) => c.path === "/library/metadata/900/children")).toBe(true);
    expect(calls.some((c) => c.path.endsWith("/allLeaves"))).toBe(false);
    const found = await app.inject({ url: "/api/library/search?q=found", headers: h });
    expect(found.json()).toEqual([expect.objectContaining({ trackId: "501", title: "Found Song" })]);
    expect(calls.find((c) => c.path === "/hubs/search")!.search.get("sectionId")).toBe("7");
    expect((await app.inject({ url: "/api/library/search?q=f", headers: h })).json()).toEqual([]);
  });
  it("proxies artwork with the token in a header, never in the browser URL", async () => {
    const { app, h, calls } = await fixture();
    const ok = await app.inject({ url: "/art?path=%2Flibrary%2Fmetadata%2F900%2Fthumb%2F1", headers: h });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toBe("image/jpeg");
    const call = calls.find((c) => c.path === "/photo/:/transcode")!;
    expect(call.search.get("url")).toBe("/library/metadata/900/thumb/1");
    expect(call.headers.get("X-Plex-Token")).toBe("synthetic-token");
    expect((await app.inject({ url: "/art?path=%2Fidentity", headers: h })).statusCode).toBe(404);
  });
});

describe("main page", () => {
  it("escapes playlist titles in HTML and in the inline script, and carries the CSRF token", () => {
    const html = renderMainPage({ csrf: "abc", profileId: "7", playlists: [{ id: "1", title: "Road </script><img src=x> Trip" }] });
    expect(html).toContain('const csrf="abc"');
    expect(html).not.toContain("</script><img");
    expect(html).toContain("Road &lt;/script&gt;&lt;img src=x&gt; Trip");
    expect(html).toContain('data-mode="dark"');
  });
});

describe("music section and album search", () => {
  const sections = (xml: string) => [...xml.matchAll(/<Directory\b([^>]*?)\/>/g)].map((m) => xmlAttributes(m[1]!));
  it("skips audiobook and podcast sections that Plex also types as artist", () => {
    const list = sections('<Directory key="3" type="artist" title="Audiobooks" agent="tv.plex.agents.music"/><Directory key="5" type="artist" title="Podcasts"/><Directory key="9" type="artist" title="Tunes"/><Directory key="2" type="movie" title="Films"/>');
    expect(pickMusicSection(list)?.get("key")).toBe("9");
    expect(pickMusicSection(sections('<Directory key="3" type="artist" title="Books" agent="com.plexapp.agents.audnexus"/><Directory key="8" type="artist" title="Music"/>'))?.get("key")).toBe("8");
    expect(pickMusicSection(sections('<Directory key="3" type="artist" title="Audio Books"/>'))).toBeUndefined();
  });
  it("searches albums when asked, and songs otherwise", async () => {
    const { app, h } = await fixture();
    const albums = (await app.inject({ method: "GET", url: "/api/library/search?q=synth&kind=albums", headers: h })).json() as Array<{ albumId: string; title: string }>;
    expect(albums).toEqual([{ albumId: "900", title: "Synthetic Album", artist: "Unknown artist" }]);
    const songs = (await app.inject({ method: "GET", url: "/api/library/search?q=synth", headers: h })).json() as Array<{ trackId: string }>;
    expect(songs.map((t) => t.trackId)).toEqual(["501"]);
    await app.close();
  });
});

describe("remove several songs", () => {
  it("deletes each selected item once and returns the fresh list", async () => {
    const { app, h, writes } = await fixture();
    const r = await app.inject({ method: "POST", url: "/api/playlists/77/remove", headers: h, payload: { itemIds: ["11", "13", "11"] } });
    expect(r.statusCode).toBe(200);
    expect((r.json() as Array<{ itemId: string }>).map((t) => t.itemId)).toEqual(["12"]);
    expect(writes().map((w) => `${w.method} ${w.path}`)).toEqual(["DELETE /playlists/77/items/11", "DELETE /playlists/77/items/13"]);
    await app.close();
  });
  it("refuses bad ids, smart playlists, other playlists and missing CSRF without writing", async () => {
    const { app, h, writes } = await fixture();
    const send = (id: string, itemIds: unknown, headers = h) => app.inject({ method: "POST", url: `/api/playlists/${id}/remove`, headers, payload: { itemIds } as object });
    expect((await send("77", [])).statusCode).toBe(400);
    expect((await send("77", ["x"])).statusCode).toBe(400);
    expect((await send("78", ["11"])).statusCode).toBe(400);
    expect((await send("5", ["11"])).statusCode).toBe(404);
    expect((await send("77", ["11"], { cookie: "ok" } as typeof h)).statusCode).toBe(403);
    expect(writes()).toHaveLength(0);
    await app.close();
  });
});
