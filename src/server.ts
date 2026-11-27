import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from "fastify";
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { DatabaseSync } from "node:sqlite";

const COOKIE = "plex_session";
const CLIENT = "plex-playlist-editor-v1";
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
type Session = { id: string; profileId: string; token: string; csrf: string; expires: number };
type UserProfile = { id: string; title: string; hasPin: boolean };
type PendingPin = { state: string; pinId: number; code: string; expires: number };

function keyFromSecret(secret: string): Buffer {
  if (secret.length < 32) throw new Error("APP_SECRET must be at least 32 characters");
  return createHash("sha256").update(secret).digest();
}
export function encryptToken(token: string, secret: string): string {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", keyFromSecret(secret), iv);
  const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString("base64url")).join(".");
}
export function decryptToken(value: string, secret: string): string {
  const parts = value.split(".");
  if (parts.length !== 3) throw new Error("Invalid encrypted token");
  const [iv, tag, data] = parts.map((part) => Buffer.from(part!, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", keyFromSecret(secret), iv!);
  decipher.setAuthTag(tag!);
  return Buffer.concat([decipher.update(data!), decipher.final()]).toString("utf8");
}

class Store {
  private db: DatabaseSync;
  constructor(path: string, private secret: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, profile TEXT NOT NULL, token TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL)");
    this.db.exec("CREATE TABLE IF NOT EXISTS pending_pins(browser_id TEXT PRIMARY KEY, state TEXT NOT NULL, pin_id INTEGER NOT NULL, code TEXT NOT NULL, expires INTEGER NOT NULL)");
  }
  save(id: string, profile: string, token: string, csrf: string, expires: number): void {
    this.db.prepare("INSERT OR REPLACE INTO sessions VALUES(?,?,?,?,?)").run(id, profile, encryptToken(token, this.secret), csrf, expires);
  }
  get(id: string): Session | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id=? AND expires>?").get(id, Date.now()) as { id: string; profile: string; token: string; csrf: string; expires: number } | undefined;
    return row ? { id: row.id, profileId: row.profile, token: decryptToken(row.token, this.secret), csrf: row.csrf, expires: row.expires } : undefined;
  }
  savePendingPin(browserId: string, state: string, pinId: number, code: string, expires: number): void {
    this.db.prepare("INSERT OR REPLACE INTO pending_pins VALUES(?,?,?,?,?)").run(browserId, state, pinId, encryptToken(code, this.secret), expires);
  }
  getPendingPin(browserId: string): PendingPin | undefined {
    const row = this.db.prepare("SELECT * FROM pending_pins WHERE browser_id=?").get(browserId) as { state: string; pin_id: number; code: string; expires: number } | undefined;
    if (!row) return undefined;
    if (row.expires <= Date.now()) { this.db.prepare("DELETE FROM pending_pins WHERE browser_id=?").run(browserId); return undefined; }
    return { state: row.state, pinId: row.pin_id, code: decryptToken(row.code, this.secret), expires: row.expires };
  }
  clearPendingPin(browserId: string): void {
    this.db.prepare("DELETE FROM pending_pins WHERE browser_id=?").run(browserId);
  }
  close(): void { this.db.close(); }
}

function cookieValue(request: FastifyRequest): string | undefined {
  const raw = request.headers.cookie?.split(";").map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`));
  return raw?.slice(COOKIE.length + 1);
}
function attribute(xml: string, name: string): string | undefined {
  return new RegExp(`${name}=["']([^"']+)["']`, "i").exec(xml)?.[1];
}
export function plexErrorMessage(status: number, body = ""): string {
  const supplied = attribute(body, "message") ?? attribute(body, "error");
  if (supplied) return supplied.slice(0, 240);
  if (status === 401) return "Plex rejected the session. Sign in again.";
  if (status === 404) return "That Plex item was not found.";
  if (status >= 500) return "Plex is temporarily unavailable. Try again shortly.";
  return `Plex request failed (${status}).`;
}
function responseJson<T>(body: string): T {
  try { return JSON.parse(body) as T; } catch { throw new Error("Plex returned an invalid response"); }
}
function profileList(xml: string): UserProfile[] {
  return [...xml.matchAll(/<(?:User|user)\b([^>]*?)(?:\/>|>(?:[\s\S]*?)<\/(?:User|user)>)/gi)]
    .flatMap((match) => {
      const attrs = match[1]!, id = attribute(attrs, "id"), title = attribute(attrs, "title") ?? attribute(attrs, "username");
      if (!id || !title) return [];
      return [{ id, title, hasPin: ["1", "true"].includes((attribute(attrs, "hasPassword") ?? attribute(attrs, "hasPin") ?? "0").toLowerCase()) }];
    });
}
function playlistList(xml: string): PlaylistRecord[] {
  return [...xml.matchAll(/<Playlist\b([^>]*)\/?>/gi)].flatMap((match) => {
    const attrs = match[1]!, id = attribute(attrs, "ratingKey"), title = attribute(attrs, "title");
    if (!id || !title) return [];
    return [{ id, title, ownerId: attribute(attrs, "userId") }];
  });
}
type PlaylistRecord = { id: string; title: string; ownerId: string | undefined };
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function pinExpiry(data: { expiresIn?: unknown; expiresAt?: unknown; expires_at?: unknown }, now: number): number {
  if (typeof data.expiresIn === "number" && data.expiresIn > 0) return now + data.expiresIn * 1000;
  for (const raw of [data.expiresAt, data.expires_at]) {
    if (typeof raw === "number" && raw > 0) return raw < 1e11 ? raw * 1000 : raw;
    if (typeof raw === "string") {
      const parsed = Date.parse(raw);
      if (!Number.isNaN(parsed) && parsed > now) return parsed;
    }
  }
  return now + 10 * 60_000;
}
function signInPage(state: string, code: string): string {
  const url = `https://app.plex.tv/auth#?clientID=${CLIENT}&code=${encodeURIComponent(code)}`;
  return `<!doctype html><meta charset="utf-8"><title>Sign in</title><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Continue with Plex</a><p>Approve in the Plex tab that just opened. This page will continue automatically.</p><script>const state=${JSON.stringify(state)};let delay=10000;const started=Date.now();async function poll(){if(Date.now()-started>=600000){document.querySelector('p').textContent='Sign-in timed out. Reload this page to start again.';return}const r=await fetch('/auth/poll/'+encodeURIComponent(state),{method:'POST',headers:{'x-csrf-token':state}});if(r.status===429){document.querySelector('p').textContent='Plex is rate limiting sign-in. Wait a minute, then reload this page.';return}if(r.status===202){setTimeout(poll,10000);return}if(r.ok){location.href='/profiles';return}delay=Math.min(delay*2,60000);document.querySelector('p').textContent=(await r.json()).error;setTimeout(poll,delay)}poll()</script>`;
}

export type AppOptions = {
  plexBaseUrl?: string;
  plexTvBaseUrl?: string;
  clientsBaseUrl?: string;
  dataDir?: string;
  appSecret?: string;
  fetcher?: typeof fetch;
  sessionTtlMs?: number;
  logStream?: Writable;
};
export function buildApp(options: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: { redact: ["req.headers.cookie", "req.headers.x-plex-token", "req.body.pin"], ...(options.logStream ? { stream: options.logStream } : {}) } });
  app.get("/healthz", async () => ({ status: "ok" }));
  const secret = options.appSecret ?? process.env.APP_SECRET ?? randomBytes(32).toString("base64url");
  const dbPath = join(options.dataDir ?? process.env.DATA_DIR ?? ".", "sessions.sqlite");
  mkdirSync(options.dataDir ?? process.env.DATA_DIR ?? ".", { recursive: true });
  const store = new Store(dbPath, secret);
  const pms = (options.plexBaseUrl ?? process.env.PLEX_SERVER_URL ?? "http://127.0.0.1:32400").replace(/\/$/, "");
  const plexTv = (options.plexTvBaseUrl ?? "https://plex.tv").replace(/\/$/, "");
  const clients = (options.clientsBaseUrl ?? "https://clients.plex.tv").replace(/\/$/, "");
  const fetcher = options.fetcher ?? fetch;
  const ttl = options.sessionTtlMs ?? MAX_AGE;
  const pair = generateKeyPairSync("ed25519");
  const publicJwk = pair.publicKey.export({ format: "jwk" });
  const privateJwk = pair.privateKey.export({ format: "jwk" });
  const keyId = createHash("sha256").update(JSON.stringify({ crv: publicJwk.crv, kty: publicJwk.kty, x: publicJwk.x })).digest("base64url");

  async function plexCall(url: string, init?: RequestInit): Promise<Response> {
    try { return await fetcher(url, init); }
    catch { throw new PlexNetworkError(); }
  }
  async function bodyOrError(response: Response): Promise<string> {
    const body = await response.text();
    if (!response.ok) throw new PlexHttpError(response.status, body);
    return body;
  }
  function makeDeviceJwt(): string {
    const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: keyId })).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify({ aud: "plex.tv", iss: CLIENT, sub: CLIENT, iat: now, exp: now + 60 })).toString("base64url");
    const input = `${header}.${payload}`;
    const key = createPrivateKey({ key: privateJwk, format: "jwk" });
    return `${input}.${sign(null, Buffer.from(input), key).toString("base64url")}`;
  }
  async function establish(reply: FastifyReply, profileId: string, token: string): Promise<void> {
    const id = randomUUID(), csrf = randomBytes(32).toString("base64url"), expires = Date.now() + ttl;
    store.save(id, profileId, token, csrf, expires);
    reply.header("set-cookie", `${COOKIE}=${id}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.floor(ttl / 1000)}`);
  }
  function getSession(req: FastifyRequest): Session | undefined {
    const id = cookieValue(req);
    return id ? store.get(id) : undefined;
  }
  async function requireSession(req: FastifyRequest, reply: FastifyReply): Promise<Session | undefined> {
    const session = getSession(req);
    if (!session) { await reply.code(401).send({ error: "Sign in required" }); return; }
    return session;
  }
  async function authedPlex(session: Session, path: string, method = "GET"): Promise<Response> {
    return plexCall(`${pms}${path}`, { method, headers: { "X-Plex-Client-Identifier": CLIENT, "X-Plex-Product": "Plex Playlist Editor", "X-Plex-Token": session.token, Accept: "application/xml" } });
  }
  async function ownPlaylist(session: Session, id: string): Promise<boolean> {
    const response = await authedPlex(session, "/playlists");
    const all = playlistList(await bodyOrError(response));
    return all.some((playlist) => playlist.id === id && playlist.ownerId === session.profileId);
  }
  async function musicPlaylistUri(session: Session): Promise<string> {
    const identityResponse = await authedPlex(session, "/identity");
    const serverId = attribute(await bodyOrError(identityResponse), "machineIdentifier");
    if (!serverId) throw new Error("Plex server identity is unavailable");
    const sectionsResponse = await authedPlex(session, "/library/sections");
    const xml = await bodyOrError(sectionsResponse);
    const section = [...xml.matchAll(/<Directory\b([^>]*)\/?>/gi)].map((match) => match[1]!)
      .find((attrs) => ["artist", "music"].includes((attribute(attrs, "type") ?? "").toLowerCase()));
    const key = section ? attribute(section, "key") : undefined;
    if (!key) throw new Error("No music library was found on this Plex server");
    return `server://${serverId}/com.plexapp.plugins.library${key}`;
  }
  async function sendPlexError(reply: FastifyReply, error: unknown): Promise<unknown> {
    if (error instanceof PlexNetworkError) return reply.code(502).send({ error: "Could not reach Plex. Check the server and try again." });
    if (error instanceof PlexHttpError) return reply.code(error.status === 401 ? 401 : error.status === 404 ? 404 : error.status >= 500 ? 503 : 502).send({ error: plexErrorMessage(error.status, error.body) });
    if (error instanceof Error) return reply.code(502).send({ error: error.message });
    throw error;
  }
  async function requireCsrf(req: FastifyRequest, reply: FastifyReply): Promise<Session | undefined> {
    const session = await requireSession(req, reply);
    if (!session) return;
    if (req.headers["x-csrf-token"] !== session.csrf) { await reply.code(403).send({ error: "Invalid CSRF token" }); return; }
    return session;
  }

  app.get("/auth/start", async (req, reply) => {
    const browserId = cookieValue(req) ?? randomUUID();
    try {
      const existing = store.getPendingPin(browserId);
      if (existing) return reply.type("text/html").send(signInPage(existing.state, existing.code));
      const response = await plexCall(`${clients}/api/v2/pins?strong=true`, {
        method: "POST",
        headers: { "X-Plex-Client-Identifier": CLIENT, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ strong: true, jwk: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, kid: keyId, alg: "EdDSA", use: "sig" } }),
      });
      const data = responseJson<{ id?: number; code?: string; expiresIn?: number; expiresAt?: string | number; expires_at?: string | number }>(await bodyOrError(response));
      if (!data.id || !data.code) return reply.code(502).send({ error: "Plex did not create a sign-in PIN" });
      const expires = pinExpiry(data, Date.now());
      const state = randomBytes(24).toString("base64url");
      store.savePendingPin(browserId, state, data.id, data.code, expires);
      reply.header("set-cookie", `${COOKIE}=${browserId}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.max(0, Math.floor((expires - Date.now()) / 1000))}`);
      return reply.type("text/html").send(signInPage(state, data.code));
    } catch (error) {
      if (error instanceof PlexHttpError && error.status === 429) return reply.code(429).send({ error: "Plex is rate limiting sign-in. Wait a minute, then reload." });
      return sendPlexError(reply, error);
    }
  });
  app.post<{ Params: { state: string } }>("/auth/poll/:state", async (req, reply) => {
    if (req.headers["x-csrf-token"] !== req.params.state) return reply.code(403).send({ error: "Invalid CSRF token" });
    const browserId = cookieValue(req);
    if (!browserId) return reply.code(400).send({ error: "Sign-in expired; start again." });
    const auth = store.getPendingPin(browserId);
    if (!auth || auth.state !== req.params.state) { store.clearPendingPin(browserId); return reply.code(400).send({ error: "Sign-in expired; start again." }); }
    try {
      const deviceJWT = makeDeviceJwt();
      const response = await plexCall(`${clients}/api/v2/pins/${encodeURIComponent(String(auth.pinId))}?deviceJWT=${encodeURIComponent(deviceJWT)}`, {
        headers: { "X-Plex-Client-Identifier": CLIENT, Accept: "application/json" },
      });
      const data = responseJson<{ authToken?: string }>(await bodyOrError(response));
      if (!data.authToken) return reply.code(202).send({ status: "pending" });
      const userResponse = await plexCall(`${plexTv}/api/v2/user`, {
        headers: { "X-Plex-Client-Identifier": CLIENT, "X-Plex-Token": data.authToken, Accept: "application/json" },
      });
      const user = responseJson<{ id?: string | number }>(await bodyOrError(userResponse));
      if (!user.id) return reply.code(502).send({ error: "Plex did not identify the signed-in account" });
      store.clearPendingPin(browserId);
      await establish(reply, "", data.authToken);
      return reply.send({ status: "signed-in" });
    } catch (error) {
      if (error instanceof PlexHttpError && error.status === 429) return reply.code(429).send({ error: "Plex is rate limiting sign-in. Wait a minute, then reload." });
      return sendPlexError(reply, error);
    }
  });
  app.get("/profiles", async (req, reply) => {
    const session = await requireSession(req, reply); if (!session) return;
    try {
      const response = await plexCall(`${plexTv}/api/home/users`, { headers: { "X-Plex-Token": session.token, "X-Plex-Client-Identifier": CLIENT, Accept: "application/xml" } });
      const profiles = profileList(await bodyOrError(response));
      return reply.type("text/html").send(`<!doctype html><meta charset="utf-8"><title>Choose Plex profile</title><h1>Choose a Plex profile</h1><p id="error" role="status"></p><form id="select"><label>Profile <select name="userId" required>${profiles.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.title)}${p.hasPin ? " (PIN protected)" : ""}</option>`).join("")}</select></label><input name="pin" type="password" autocomplete="off" placeholder="PIN (if required)"><button>Select profile</button></form><script>const csrf=${JSON.stringify(session.csrf)};document.querySelector('#select').onsubmit=async e=>{e.preventDefault();const r=await fetch('/profiles/select',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify({userId:e.target.userId.value,pin:e.target.pin.value})});if(r.ok)location.href='/';else document.querySelector('#error').textContent=(await r.json()).error}</script>`);
    } catch (error) { return sendPlexError(reply, error); }
  });
  app.post<{ Body: { userId?: string; pin?: string } }>("/profiles/select", async (req, reply) => {
    const session = await requireCsrf(req, reply); if (!session) return;
    const userId = req.body?.userId;
    if (!userId) return reply.code(400).send({ error: "Profile ID is required" });
    try {
      const usersResponse = await plexCall(`${plexTv}/api/home/users`, { headers: { "X-Plex-Token": session.token, "X-Plex-Client-Identifier": CLIENT, Accept: "application/xml" } });
      const profile = profileList(await bodyOrError(usersResponse)).find((user) => user.id === userId);
      if (!profile) return reply.code(404).send({ error: "Plex profile not found" });
      if (profile.hasPin && !req.body.pin) return reply.code(400).send({ error: "This profile requires a PIN." });
      const url = new URL(`${plexTv}/api/home/users/${encodeURIComponent(userId)}/switch`);
      if (profile.hasPin) url.searchParams.set("pin", req.body.pin!);
      const response = await plexCall(url.toString(), { method: "POST", headers: { "X-Plex-Token": session.token, "X-Plex-Client-Identifier": CLIENT, Accept: "application/xml" } });
      const body = await bodyOrError(response);
      const token = attribute(body, "authenticationToken") ?? attribute(body, "authToken");
      if (!token) return reply.code(502).send({ error: "Plex did not return a profile token" });
      await establish(reply, profile.id, token);
      return reply.redirect("/");
    } catch (error) { return sendPlexError(reply, error); }
  });

  app.get("/", async (req, reply) => {
    const session = getSession(req);
    if (!session) return reply.code(302).redirect("/auth/start");
    if (!session.profileId) return reply.code(302).redirect("/profiles");
    try {
      const response = await authedPlex(session, "/playlists");
      const playlists = playlistList(await bodyOrError(response)).filter((p) => p.ownerId === session.profileId);
      return reply.type("text/html").send(`<!doctype html><html><meta charset="utf-8"><title>Plex playlists</title><h1>Music playlists</h1><p id="error" role="status"></p><a href="/auth/start">Sign in to a Plex account</a><form id="switch"><label>Home profile <select name="userId" id="profiles" required></select></label><input name="pin" type="password" autocomplete="off" placeholder="PIN (if required)"><button>Switch profile</button></form><form id="create"><input name="title" required placeholder="Playlist title"><button>Create</button></form><ul>${playlists.map((p) => `<li>${escapeHtml(p.title)} <button type="button" data-id="${escapeHtml(p.id)}">Delete playlist</button></li>`).join("")}</ul><form id="add"><input name="playlistId" required placeholder="Playlist ID"><input name="trackUri" required placeholder="Track URI"><button>Add track</button></form><form id="remove"><input name="playlistId" required placeholder="Playlist ID"><input name="itemId" required placeholder="Playlist item ID"><button>Remove track</button></form><form id="reorder"><input name="playlistId" required placeholder="Playlist ID"><input name="itemIds" required placeholder="Comma-separated item IDs"><button>Reorder tracks</button></form><script>const csrf=${JSON.stringify(session.csrf)};async function send(url,method,body){const r=await fetch(url,{method,headers:{'content-type':'application/json','x-csrf-token':csrf},body:body?JSON.stringify(body):undefined});if(!r.ok){document.querySelector('#error').textContent=(await r.json()).error;return false}return true}document.querySelector('#create').onsubmit=async e=>{e.preventDefault();if(await send('/playlists','POST',{title:e.target.title.value}))location.reload()};document.querySelectorAll('[data-id]').forEach(b=>b.onclick=async()=>{if(await send('/playlists/'+encodeURIComponent(b.dataset.id),'DELETE'))location.reload()});document.querySelector('#add').onsubmit=async e=>{e.preventDefault();await send('/playlists/'+encodeURIComponent(e.target.playlistId.value)+'/tracks','POST',{trackUri:e.target.trackUri.value})};document.querySelector('#remove').onsubmit=async e=>{e.preventDefault();await send('/playlists/'+encodeURIComponent(e.target.playlistId.value)+'/tracks?itemId='+encodeURIComponent(e.target.itemId.value),'DELETE')};document.querySelector('#reorder').onsubmit=async e=>{e.preventDefault();await send('/playlists/'+encodeURIComponent(e.target.playlistId.value)+'/reorder','POST',{itemIds:e.target.itemIds.value.split(',').map(x=>x.trim())})};document.querySelector('#switch').onsubmit=async e=>{e.preventDefault();if(await send('/auth/switch','POST',{userId:e.target.userId.value,pin:e.target.pin.value}))location.reload()};fetch('/profiles').then(r=>r.ok?r.json():[]).then(users=>{const select=document.querySelector('#profiles');users.forEach(u=>{const option=document.createElement('option');option.value=u.id;option.textContent=u.title+(u.hasPin?' (PIN protected)':'');select.append(option)})})</script></html>`);
    } catch (error) { return sendPlexError(reply, error); }
  });
  app.get("/playlists", async (req, reply) => {
    const session = await requireSession(req, reply); if (!session) return;
    try {
      const response = await authedPlex(session, "/playlists");
      return playlistList(await bodyOrError(response)).filter((p) => p.ownerId === session.profileId);
    } catch (error) { return sendPlexError(reply, error); }
  });
  app.addHook("preHandler", async (req, reply) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS" || req.url === "/healthz" || req.url.startsWith("/auth/poll/")) return;
    if (req.url.startsWith("/auth/") && req.url !== "/auth/switch") return;
    const session = await requireCsrf(req, reply);
    if (!session) return;
  });
  app.post<{ Body: { title?: string } }>("/playlists", async (req, reply) => {
    const session = getSession(req); if (!session) return reply.code(401).send({ error: "Sign in required" });
    const title = req.body?.title?.trim(); if (!title) return reply.code(400).send({ error: "Playlist title is required" });
    try {
      const uri = await musicPlaylistUri(session);
      const response = await authedPlex(session, `/playlists?type=audio&title=${encodeURIComponent(title)}&smart=0&uri=${encodeURIComponent(uri)}`, "POST");
      return reply.code(201).send(playlistList(await bodyOrError(response)));
    } catch (error) { return sendPlexError(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: { trackUri?: string } }>("/playlists/:id/tracks", async (req, reply) => {
    const session = getSession(req); if (!session) return reply.code(401).send({ error: "Sign in required" });
    if (!req.body?.trackUri) return reply.code(400).send({ error: "Track URI is required" });
    try {
      if (!await ownPlaylist(session, req.params.id)) return reply.code(404).send({ error: "Playlist not found" });
      const response = await authedPlex(session, `/playlists/${encodeURIComponent(req.params.id)}/items?uri=${encodeURIComponent(req.body.trackUri)}`, "PUT");
      await bodyOrError(response); return reply.send({ status: "ok" });
    } catch (error) { return sendPlexError(reply, error); }
  });
  app.delete<{ Params: { id: string }; Querystring: { itemId?: string } }>("/playlists/:id/tracks", async (req, reply) => {
    const session = getSession(req); if (!session) return reply.code(401).send({ error: "Sign in required" });
    if (!req.query.itemId) return reply.code(400).send({ error: "Playlist item ID is required" });
    try {
      if (!await ownPlaylist(session, req.params.id)) return reply.code(404).send({ error: "Playlist not found" });
      const response = await authedPlex(session, `/playlists/${encodeURIComponent(req.params.id)}/items/${encodeURIComponent(req.query.itemId)}`, "DELETE");
      await bodyOrError(response); return reply.send({ status: "ok" });
    } catch (error) { return sendPlexError(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: { itemIds?: string[] } }>("/playlists/:id/reorder", async (req, reply) => {
    const session = getSession(req); if (!session) return reply.code(401).send({ error: "Sign in required" });
    if (!Array.isArray(req.body?.itemIds) || req.body.itemIds.length === 0) return reply.code(400).send({ error: "Playlist item order is required" });
    try {
      if (!await ownPlaylist(session, req.params.id)) return reply.code(404).send({ error: "Playlist not found" });
      const query = req.body.itemIds.map((id, i) => `playlistItems[${i}]=${encodeURIComponent(id)}`).join("&");
      const response = await authedPlex(session, `/playlists/${encodeURIComponent(req.params.id)}/items?${query}`, "PUT");
      await bodyOrError(response); return reply.send({ status: "ok" });
    } catch (error) { return sendPlexError(reply, error); }
  });
  app.delete<{ Params: { id: string } }>("/playlists/:id", async (req, reply) => {
    const session = getSession(req); if (!session) return reply.code(401).send({ error: "Sign in required" });
    try {
      if (!await ownPlaylist(session, req.params.id)) return reply.code(404).send({ error: "Playlist not found" });
      const response = await authedPlex(session, `/playlists/${encodeURIComponent(req.params.id)}`, "DELETE");
      await bodyOrError(response);
      return reply.send({ status: "ok" });
    } catch (error) { return sendPlexError(reply, error); }
  });
  app.addHook("onClose", async () => store.close());
  return app;
}

class PlexHttpError extends Error {
  constructor(readonly status: number, readonly body: string) { super(plexErrorMessage(status, body)); }
}
class PlexNetworkError extends Error {}
