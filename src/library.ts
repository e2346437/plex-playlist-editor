// Library browsing, playlist contents and the JSON API behind the main screen.
// Plex endpoints used here were checked against the PMS API docs (developer.plex.tv/pms, spec 1.2.3):
//   GET    /playlists/{id}/items                      playlist contents; items carry playlistItemID
//   PUT    /playlists/{id}/items?uri=                 add items to a dumb playlist
//   DELETE /playlists/{id}/items/{playlistItemID}     remove an item
//   PUT    /playlists/{id}/items/{playlistItemID}/move[?after=playlistItemID]   no `after` = move to the start
//   GET    /library/sections/{id}/albums              albums in a music section (paged with X-Plex-Container-*)
//   GET    /library/metadata/{id}/children            tracks of an album (allLeaves comes back empty for albums on a real server)
//   GET    /hubs/search?query=&sectionId=&limit=      search, results grouped in hubs
//   GET    /photo/:/transcode?url=&width=&height=     resized artwork
// The item URI format (server://{machineIdentifier}/com.plexapp.plugins.library/library/metadata/{ratingKey})
// extends the documented section URI the app already uses to create playlists.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export type UiSession = { profileId: string; token: string; csrf: string };
export type LibraryDeps<S extends UiSession> = {
  requireSession(req: FastifyRequest, reply: FastifyReply): Promise<S | undefined>;
  requireCsrf(req: FastifyRequest, reply: FastifyReply): Promise<S | undefined>;
  plex(session: S, path: string, method?: string, headers?: Record<string, string>): Promise<Response>;
  bodyOrError(response: Response): Promise<string>;
  // Resolves to the playlist when it belongs to the session, so callers can also see whether it is a smart playlist.
  ownPlaylist(session: S, id: string): Promise<{ smart: boolean } | undefined>;
  // req lets the server find the session, so a 401 from Plex can end it.
  sendPlexError(reply: FastifyReply, error: unknown, req: FastifyRequest): Promise<unknown>;
};

export type Track = { itemId?: string; trackId: string; title: string; artist: string; album: string; albumId?: string; durationMs: number; art?: string };
export type Album = { albumId: string; title: string; artist: string; year?: number; trackCount?: number; art?: string };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function decode(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}
/** Display text from Plex: the XML layer is decoded once by xmlAttributes; titles that were stored with literal entities
 *  (e.g. "&#10084;&#65039; Tracks" typed into a playlist name) get one more pass so they never show as raw entity text. */
export function cleanText(value: string): string { return decode(value); }
/** Parses the attributes of one XML start tag into a map (exact, case-sensitive names). */
export function xmlAttributes(attrs: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of attrs.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out.set(m[1]!, decode(m[2] ?? m[3] ?? ""));
  return out;
}
function elements(xml: string, tags: string[]): Map<string, string>[] {
  const re = new RegExp(`<(?:${tags.join("|")})\\b([^>]*?)\\/?>`, "g");
  return [...xml.matchAll(re)].map((m) => xmlAttributes(m[1]!));
}
const ART_PATH = /^\/(?:library\/metadata\/\d+\/(?:thumb|art)(?:\/\d+)?|playlists\/\d+\/composite(?:\/\d+)?)$/;
/** Only Plex library artwork paths may be proxied; anything else is refused. */
export function isArtPath(path: string): boolean { return ART_PATH.test(path); }
export function artUrl(...candidates: Array<string | undefined>): string | undefined {
  const path = candidates.find((c): c is string => typeof c === "string" && isArtPath(c));
  return path ? `/art?path=${encodeURIComponent(path)}` : undefined;
}
const num = (v: string | undefined): number | undefined => { const n = v === undefined ? NaN : Number(v); return Number.isFinite(n) ? n : undefined; };

export function parseTracks(xml: string): Track[] {
  return elements(xml, ["Track"]).flatMap((a) => {
    const trackId = a.get("ratingKey"), title = cleanText(a.get("title") ?? "");
    if (!trackId || !/^\d+$/.test(trackId) || !title) return [];
    const itemId = a.get("playlistItemID");
    const t: Track = {
      trackId, title,
      artist: cleanText(a.get("originalTitle") || a.get("grandparentTitle") || "Unknown artist"),
      album: cleanText(a.get("parentTitle") || ""),
      durationMs: num(a.get("duration")) ?? 0,
    };
    if (itemId) t.itemId = itemId;
    const albumId = a.get("parentRatingKey"); if (albumId) t.albumId = albumId;
    const art = artUrl(a.get("parentThumb"), a.get("thumb"), a.get("grandparentThumb")); if (art) t.art = art;
    return [t];
  });
}
export function parseAlbums(xml: string): Album[] {
  return elements(xml, ["Directory", "Metadata"]).flatMap((a) => {
    const albumId = a.get("ratingKey"), title = cleanText(a.get("title") ?? "");
    if (!albumId || !/^\d+$/.test(albumId) || !title || (a.get("type") && a.get("type") !== "album")) return [];
    const album: Album = { albumId, title, artist: cleanText(a.get("parentTitle") || "Unknown artist") };
    const year = num(a.get("year")); if (year) album.year = year;
    const count = num(a.get("leafCount")); if (count !== undefined) album.trackCount = count;
    const art = artUrl(a.get("thumb")); if (art) album.art = art;
    return [album];
  });
}
export function parseTotal(xml: string): number | undefined {
  const head = /<MediaContainer\b([^>]*)>/.exec(xml);
  return head ? num(xmlAttributes(head[1]!).get("totalSize")) : undefined;
}

// Plex files audiobooks and podcasts under "artist"-type sections too, so type alone isn't enough: skip sections
// whose title or agent says book/podcast, and prefer one actually titled Music.
const NOT_MUSIC = /audio\s*-?books?|\bbooks?\b|audible|audnexus|podcast|spoken/i;
export function pickMusicSection(sections: Array<Map<string, string>>): Map<string, string> | undefined {
  const music = sections.filter((x) => ["artist", "music"].includes((x.get("type") ?? "").toLowerCase()) && !NOT_MUSIC.test(`${x.get("title") ?? ""} ${x.get("agent") ?? ""}`));
  return music.find((x) => /music/i.test(x.get("title") ?? "")) ?? music[0];
}
async function musicSection<S extends UiSession>(deps: LibraryDeps<S>, session: S): Promise<{ serverId: string; sectionId: string }> {
  const identity = xmlAttributes(/<MediaContainer\b([^>]*)>/.exec(await deps.bodyOrError(await deps.plex(session, "/identity")))?.[1] ?? "");
  const serverId = identity.get("machineIdentifier");
  if (!serverId) throw new Error("Plex server identity is unavailable");
  const sections = elements(await deps.bodyOrError(await deps.plex(session, "/library/sections")), ["Directory"]);
  const music = pickMusicSection(sections);
  const key = music?.get("key")?.replace(/^\/library\/sections\//, "");
  if (!key || !/^[\w-]+$/.test(key)) throw new Error("No music library was found on this Plex server");
  return { serverId, sectionId: key };
}
async function playlistItems<S extends UiSession>(deps: LibraryDeps<S>, session: S, id: string): Promise<Track[]> {
  return parseTracks(await deps.bodyOrError(await deps.plex(session, `/playlists/${encodeURIComponent(id)}/items`)));
}
const ID = /^\d+$/;

export function registerLibraryRoutes<S extends UiSession>(app: FastifyInstance, deps: LibraryDeps<S>): void {
  // Every playlist route checks ownership against the signed-in profile before reading or writing.
  async function owned(req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, csrf: boolean): Promise<S | undefined> {
    const session = csrf ? await deps.requireCsrf(req, reply) : await deps.requireSession(req, reply);
    if (!session) return;
    const playlist = ID.test(req.params.id) ? await deps.ownPlaylist(session, req.params.id) : undefined;
    if (!playlist) { await reply.code(404).send({ error: "Playlist not found" }); return; }
    // csrf is only required on routes that change the playlist, and smart playlists can't be changed item by item.
    if (csrf && playlist.smart) { await reply.code(400).send({ error: "Smart playlists can't be edited here." }); return; }
    return session;
  }

  app.get<{ Params: { id: string } }>("/api/playlists/:id/items", async (req, reply) => {
    try { const s = await owned(req, reply, false); if (!s) return; return await playlistItems(deps, s, req.params.id); }
    catch (error) { return deps.sendPlexError(reply, error, req); }
  });

  // Add one track, optionally at a position (0 = first). Plex appends, then the new item is moved into place.
  app.post<{ Params: { id: string }; Body: { trackId?: unknown; position?: unknown } }>("/api/playlists/:id/items", async (req, reply) => {
    try {
      const s = await owned(req, reply, true); if (!s) return;
      const trackId = req.body?.trackId, position = req.body?.position;
      if (typeof trackId !== "string" || !ID.test(trackId)) return reply.code(400).send({ error: "Choose a song to add." });
      if (position !== undefined && (typeof position !== "number" || !Number.isInteger(position) || position < 0)) return reply.code(400).send({ error: "That position isn't valid." });
      const id = encodeURIComponent(req.params.id);
      const before = await playlistItems(deps, s, req.params.id);
      const { serverId } = await musicSection(deps, s);
      const uri = `server://${serverId}/com.plexapp.plugins.library/library/metadata/${trackId}`;
      await deps.bodyOrError(await deps.plex(s, `/playlists/${id}/items?uri=${encodeURIComponent(uri)}`, "PUT"));
      let items = await playlistItems(deps, s, req.params.id);
      const known = new Set(before.map((t) => t.itemId));
      const added = items.filter((t) => t.trackId === trackId && !known.has(t.itemId)).at(-1);
      if (added?.itemId && typeof position === "number" && position < before.length) {
        const after = position === 0 ? "" : `?after=${encodeURIComponent(before[position - 1]!.itemId!)}`;
        await deps.bodyOrError(await deps.plex(s, `/playlists/${id}/items/${encodeURIComponent(added.itemId)}/move${after}`, "PUT"));
        items = await playlistItems(deps, s, req.params.id);
      }
      return reply.code(201).send({ items, added: added?.itemId ?? null });
    } catch (error) { return deps.sendPlexError(reply, error, req); }
  });

  app.delete<{ Params: { id: string; itemId: string } }>("/api/playlists/:id/items/:itemId", async (req, reply) => {
    try {
      const s = await owned(req, reply, true); if (!s) return;
      if (!ID.test(req.params.itemId)) return reply.code(400).send({ error: "That song isn't in this playlist." });
      await deps.bodyOrError(await deps.plex(s, `/playlists/${encodeURIComponent(req.params.id)}/items/${encodeURIComponent(req.params.itemId)}`, "DELETE"));
      return await playlistItems(deps, s, req.params.id);
    } catch (error) { return deps.sendPlexError(reply, error, req); }
  });

  // Remove several items at once (the select-and-delete bar). Items go one by one; the fresh list is returned.
  app.post<{ Params: { id: string }; Body: { itemIds?: unknown } }>("/api/playlists/:id/remove", async (req, reply) => {
    try {
      const s = await owned(req, reply, true); if (!s) return;
      const ids = req.body?.itemIds;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || !ids.every((i) => typeof i === "string" && ID.test(i))) return reply.code(400).send({ error: "Choose at least one song to remove." });
      for (const itemId of new Set<string>(ids as string[])) await deps.bodyOrError(await deps.plex(s, `/playlists/${encodeURIComponent(req.params.id)}/items/${encodeURIComponent(itemId)}`, "DELETE"));
      return await playlistItems(deps, s, req.params.id);
    } catch (error) { return deps.sendPlexError(reply, error, req); }
  });

  // Move one item to sit after another item; no afterItemId moves it to the start.
  app.post<{ Params: { id: string }; Body: { itemId?: unknown; afterItemId?: unknown } }>("/api/playlists/:id/move", async (req, reply) => {
    try {
      const s = await owned(req, reply, true); if (!s) return;
      const { itemId, afterItemId } = req.body ?? {};
      if (typeof itemId !== "string" || !ID.test(itemId)) return reply.code(400).send({ error: "Choose a song to move." });
      if (afterItemId != null && (typeof afterItemId !== "string" || !ID.test(afterItemId) || afterItemId === itemId)) return reply.code(400).send({ error: "That position isn't valid." });
      const after = typeof afterItemId === "string" ? `?after=${encodeURIComponent(afterItemId)}` : "";
      await deps.bodyOrError(await deps.plex(s, `/playlists/${encodeURIComponent(req.params.id)}/items/${encodeURIComponent(itemId)}/move${after}`, "PUT"));
      return await playlistItems(deps, s, req.params.id);
    } catch (error) { return deps.sendPlexError(reply, error, req); }
  });

  app.get<{ Querystring: { start?: string } }>("/api/library/albums", async (req, reply) => {
    const s = await deps.requireSession(req, reply); if (!s) return;
    try {
      const start = Math.max(0, Math.min(100_000, Number.parseInt(req.query.start ?? "0", 10) || 0));
      const { sectionId } = await musicSection(deps, s);
      const xml = await deps.bodyOrError(await deps.plex(s, `/library/sections/${encodeURIComponent(sectionId)}/albums`, "GET", { "X-Plex-Container-Start": String(start), "X-Plex-Container-Size": "60" }));
      const albums = parseAlbums(xml);
      return { albums, start, total: parseTotal(xml) ?? start + albums.length };
    } catch (error) { return deps.sendPlexError(reply, error, req); }
  });

  app.get<{ Params: { albumId: string } }>("/api/library/albums/:albumId/tracks", async (req, reply) => {
    const s = await deps.requireSession(req, reply); if (!s) return;
    if (!ID.test(req.params.albumId)) return reply.code(404).send({ error: "Album not found" });
    try { return parseTracks(await deps.bodyOrError(await deps.plex(s, `/library/metadata/${req.params.albumId}/children`))); }
    catch (error) { return deps.sendPlexError(reply, error, req); }
  });

  // kind=albums answers with albums (so one can be opened and its songs added); anything else answers with songs.
  app.get<{ Querystring: { q?: string; kind?: string } }>("/api/library/search", async (req, reply) => {
    const s = await deps.requireSession(req, reply); if (!s) return;
    const q = (req.query.q ?? "").trim().slice(0, 100);
    if (q.length < 2) return [];
    try {
      const { sectionId } = await musicSection(deps, s);
      const xml = await deps.bodyOrError(await deps.plex(s, `/hubs/search?query=${encodeURIComponent(q)}&sectionId=${encodeURIComponent(sectionId)}&limit=40`));
      return req.query.kind === "albums" ? parseAlbums(xml) : parseTracks(xml);
    } catch (error) { return deps.sendPlexError(reply, error, req); }
  });

  // Artwork goes through the app so the browser never sees a Plex token.
  app.get<{ Querystring: { path?: string } }>("/art", async (req, reply) => {
    const s = await deps.requireSession(req, reply); if (!s) return;
    const path = req.query.path ?? "";
    if (!isArtPath(path)) return reply.code(404).send({ error: "Not found" });
    try {
      const response = await deps.plex(s, `/photo/:/transcode?width=300&height=300&minSize=1&upscale=1&url=${encodeURIComponent(path)}`);
      if (!response.ok) return reply.code(404).send({ error: "Not found" });
      const type = response.headers.get("content-type") ?? "";
      if (!type.startsWith("image/")) return reply.code(404).send({ error: "Not found" });
      return reply.type(type).header("cache-control", "private, max-age=86400").send(Buffer.from(await response.arrayBuffer()));
    } catch (error) { return deps.sendPlexError(reply, error, req); }
  });
}
