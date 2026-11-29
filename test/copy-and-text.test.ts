import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/server.js";
import { cleanText, isArtPath, parseAlbums, parseTracks } from "../src/library.js";
import { renderMainPage } from "../src/ui/main-page.js";
import { MockPlexServer } from "./mock-plex.js";

// All data here is synthetic.
const dirs: string[] = [];
const mocks: MockPlexServer[] = [];
afterEach(async () => { for (const m of mocks.splice(0)) await m.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const LISTS = `<MediaContainer>
<Playlist ratingKey="10" title="Emma&apos;s Jeep Mix" playlistType="audio" smart="0" composite="/playlists/10/composite/1700"/>
<Playlist ratingKey="20" title="&#10084;&#65039; Tracks" playlistType="audio" smart="0"/>
<Playlist ratingKey="30" title="Recently Added" playlistType="audio" smart="1" composite="/playlists/30/composite/1800"/>
<Playlist ratingKey="40" title="Rock &amp; Roll" playlistType="audio" smart="0"/>
</MediaContainer>`;
const tracks = (n: number) => `<MediaContainer>${Array.from({ length: n }, (_, i) => `<Track ratingKey="${1000 + i}" playlistItemID="${i + 1}" title="S${i}" grandparentTitle="B"/>`).join("")}</MediaContainer>`;

async function fixture(sourceTracks = 3) {
  const dir = mkdtempSync(join(tmpdir(), "plex-copy-test-")); dirs.push(dir);
  const writes: Array<{ method: string; path: string; search: URLSearchParams }> = [];
  const mock = await MockPlexServer.start(async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? "GET";
    if (url.pathname === "/api/v2/pins" && method === "POST") return Response.json({ id: 55, code: "SYNTH-CODE" });
    if (url.pathname === "/api/v2/pins/55") return Response.json({ authToken: "account-token" });
    if (url.pathname === "/api/v2/user") return Response.json({ id: "account" });
    if (url.pathname === "/api/v2/home/users") return Response.json({ users: [{ id: 101, uuid: "synthetic-uuid-101", title: "A", protected: false }] });
    if (url.pathname.endsWith("/switch")) return Response.json({ authToken: "token-101" }, { status: 201 });
    if (url.pathname === "/api/v2/resources") return Response.json([{ name: "Synthetic PMS", clientIdentifier: "synthetic-server-id", provides: "server,player", accessToken: "server-token" }]);
    if (url.pathname === "/playlists" && method === "GET") return new Response(LISTS);
    if (url.pathname === "/playlists" && method === "POST") { writes.push({ method, path: url.pathname, search: url.searchParams }); return new Response('<MediaContainer><Playlist ratingKey="99" title="Copy" playlistType="audio" smart="0"/></MediaContainer>'); }
    if (url.pathname === "/playlists/10/items" && method === "GET") return new Response(tracks(sourceTracks));
    if (url.pathname === "/playlists/30/items" && method === "GET") return new Response(tracks(2));
    if (url.pathname === "/identity") return new Response('<MediaContainer machineIdentifier="synthetic-server-id"/>');
    if (url.pathname === "/library/sections") return new Response('<MediaContainer><Directory key="/library/sections/music-1" type="artist" title="Music"/></MediaContainer>');
    if (url.pathname === "/photo/:/transcode") return new Response(new Uint8Array([1]), { headers: { "content-type": "image/jpeg" } });
    if (method !== "GET") { writes.push({ method, path: url.pathname, search: url.searchParams }); return new Response("<MediaContainer/>"); }
    return new Response("missing", { status: 404 });
  });
  mocks.push(mock);
  const app = buildApp({ dataDir: dir, appSecret: "playlist-test-secret-longer-than-thirty-two", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: fetch });
  const started = await app.inject({ method: "GET", url: "/auth/start" });
  const pending = started.headers["set-cookie"]!.split(";")[0]!;
  const state = /const state="([^"]+)"/.exec(started.body)![1]!;
  const login = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state, cookie: pending } });
  const acct = login.headers["set-cookie"]!.split(";")[0]!;
  const prof = await app.inject({ method: "GET", url: "/profiles", headers: { cookie: acct } });
  const sel = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie: acct, "x-csrf-token": /const csrf="([^"]+)"/.exec(prof.body)![1]!, "content-type": "application/json" }, payload: { userId: "101" } });
  const cookie = sel.headers["set-cookie"]!.split(";")[0]!;
  const page = await app.inject({ method: "GET", url: "/", headers: { cookie } });
  return { app, writes, cookie, csrf: /const csrf="([^"]+)"/.exec(page.body)![1]!, page };
}
const copy = (f: { cookie: string; csrf: string }, id: string, payload: unknown) => ({ method: "POST" as const, url: `/api/playlists/${id}/copy`, headers: { cookie: f.cookie, "x-csrf-token": f.csrf, "content-type": "application/json" }, payload: payload as object });

describe("titles are decoded once", () => {
  it("decodes numeric and named entities in playlist titles", async () => {
    const f = await fixture();
    const list = (await f.app.inject({ method: "GET", url: "/playlists", headers: { cookie: f.cookie } })).json() as Array<{ title: string }>;
    expect(list.map((p) => p.title)).toEqual(["Emma's Jeep Mix", "❤️ Tracks", "Recently Added", "Rock & Roll"]);
    expect(f.page.body).toContain("Emma&#39;s Jeep Mix");
    expect(f.page.body).not.toContain("&amp;#");
    await f.app.close();
  });
  it("cleans titles that were stored with literal entities, and track, artist and album text", () => {
    expect(cleanText("&#10084;&#65039; Tracks")).toBe("❤️ Tracks");
    expect(cleanText("Emma&#39;s")).toBe("Emma's");
    const [t] = parseTracks('<Track ratingKey="5" title="Don&amp;#39;t Stop" grandparentTitle="AC&amp;#47;DC" parentTitle="It&apos;s"/>');
    expect(t).toMatchObject({ title: "Don't Stop", artist: "AC/DC", album: "It's" });
    expect(parseAlbums('<Directory type="album" ratingKey="3" title="&#10084; Hits" parentTitle="B&amp;B"/>')[0]).toMatchObject({ title: "❤ Hits", artist: "B&B" });
  });
});

describe("playlist covers", () => {
  it("passes the Plex composite through the art proxy and omits it when missing", async () => {
    const f = await fixture();
    const list = (await f.app.inject({ method: "GET", url: "/playlists", headers: { cookie: f.cookie } })).json() as Array<{ id: string; art?: string }>;
    expect(list.find((p) => p.id === "10")?.art).toBe("/art?path=%2Fplaylists%2F10%2Fcomposite%2F1700");
    expect(list.find((p) => p.id === "20")?.art).toBeUndefined();
    expect(isArtPath("/playlists/10/composite/1700")).toBe(true);
    expect(isArtPath("/playlists/10/items")).toBe(false);
    expect((await f.app.inject({ method: "GET", url: "/art?path=%2Fplaylists%2F10%2Fcomposite%2F1700", headers: { cookie: f.cookie } })).statusCode).toBe(200);
    expect(renderMainPage({ csrf: "c", profileId: "1", playlists: [{ id: "10", title: "A", art: "/art?path=x" }] })).toContain("coverHTML");
    await f.app.close();
  });
});

describe("copy a playlist", () => {
  it("appends to an existing playlist in one request for a short list", async () => {
    const f = await fixture(3);
    const r = await f.app.inject(copy(f, "10", { targetId: "20" }));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ copied: 3, created: false, playlist: { id: "20" } });
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]).toMatchObject({ method: "PUT", path: "/playlists/20/items" });
    expect(f.writes[0]!.search.get("uri")).toBe("server://synthetic-server-id/com.plexapp.plugins.library/library/metadata/1000,1001,1002");
    await f.app.close();
  });
  it("creates a new playlist and appends the remaining batches", async () => {
    const f = await fixture(120);
    const r = await f.app.inject(copy(f, "10", { title: "  Road trip  " }));
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ copied: 120, created: true, playlist: { id: "99" } });
    expect(f.writes.map((w) => `${w.method} ${w.path}`)).toEqual(["POST /playlists", "PUT /playlists/99/items", "PUT /playlists/99/items"]);
    expect(f.writes[0]!.search.get("title")).toBe("Road trip");
    expect(f.writes[0]!.search.get("uri")!.split("/").pop()!.split(",")).toHaveLength(50);
    expect(f.writes[2]!.search.get("uri")!.split("/").pop()!.split(",")).toHaveLength(20);
    await f.app.close();
  });
  it("copies only the selected songs, in playlist order", async () => {
    const f = await fixture(5);
    const r = await f.app.inject(copy(f, "10", { targetId: "20", itemIds: ["4", "2"] }));
    expect(r.json()).toMatchObject({ copied: 2 });
    expect(f.writes[0]!.search.get("uri")).toBe("server://synthetic-server-id/com.plexapp.plugins.library/library/metadata/1001,1003");
    const n = f.writes.length;
    for (const itemIds of [[], ["abc"], "1", ["99"]]) expect((await f.app.inject(copy(f, "10", { targetId: "20", itemIds }))).statusCode).toBe(400);
    expect(f.writes).toHaveLength(n);
    await f.app.close();
  });
  it("lets a smart playlist be the source but never the destination", async () => {
    const f = await fixture();
    expect((await f.app.inject(copy(f, "30", { targetId: "20" }))).statusCode).toBe(200);
    expect(f.writes.at(-1)).toMatchObject({ method: "PUT", path: "/playlists/20/items" });
    const n = f.writes.length;
    expect((await f.app.inject(copy(f, "10", { targetId: "30" }))).statusCode).toBe(400);
    expect(f.writes).toHaveLength(n);
    await f.app.close();
  });
  it("rejects bad requests without writing", async () => {
    const f = await fixture();
    for (const [id, body, code] of [["10", {}, 400], ["10", { targetId: "20", title: "x" }, 400], ["10", { targetId: "10" }, 400], ["10", { targetId: "abc" }, 400], ["999", { targetId: "20" }, 404], ["10", { targetId: "999" }, 404]] as const) {
      expect((await f.app.inject(copy(f, id, body))).statusCode, `${id} ${JSON.stringify(body)}`).toBe(code);
    }
    expect((await f.app.inject({ ...copy(f, "10", { targetId: "20" }), headers: { cookie: f.cookie, "content-type": "application/json" } })).statusCode).toBe(403);
    expect(f.writes).toHaveLength(0);
    await f.app.close();
  });
});

describe("drag to reorder (client script)", () => {
  const page = renderMainPage({ csrf: "c", profileId: "1", playlists: [] });
  it("stops the browser's own image drag from cancelling a card drag", () => {
    expect(page).toContain('draggable="false"');
    expect(page).toContain('addEventListener("dragstart"');
    expect(page).toContain("-webkit-user-drag: none");
  });
  it("has a drag handle, and no reordering for smart playlists or while selecting", () => {
    expect(page).toContain('class="grip"');
    expect(page).toContain("function canReorder(){return !!S.current&&!S.current.smart&&!S.sel.on}");
    expect(page).toContain("touch-action: none");
  });
});
