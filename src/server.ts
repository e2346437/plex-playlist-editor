import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const COOKIE = "plex_session";
const CLIENT = "plex-playlist-editor-v1";
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
type Profile = { id: string; token: string };
type Session = { id: string; profileId: string; token: string; csrf: string; expires: number };
type Playlist = { id: string; title: string; ownerId: string; tracks: string[] };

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
  }
  save(id: string, profile: string, token: string, csrf: string, expires: number): void {
    this.db.prepare("INSERT OR REPLACE INTO sessions VALUES(?,?,?,?,?)").run(id, profile, encryptToken(token, this.secret), csrf, expires);
  }
  get(id: string): Session | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id=? AND expires>?").get(id, Date.now()) as { id: string; profile: string; token: string; csrf: string; expires: number } | undefined;
    return row ? { id: row.id, profileId: row.profile, token: decryptToken(row.token, this.secret), csrf: row.csrf, expires: row.expires } : undefined;
  }
  close(): void { this.db.close(); }
}

function cookieValue(request: FastifyRequest): string | undefined {
  const raw = request.headers.cookie?.split(";").map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`));
  return raw?.slice(COOKIE.length + 1);
}
function xmlAttr(xml: string, name: string): string | undefined {
  return new RegExp(`${name}=["']([^"']+)["']`, "i").exec(xml)?.[1];
}
function errorMessage(status: number, body: string): string {
  const message = xmlAttr(body, "message") ?? xmlAttr(body, "error") ?? `Plex request failed (${status})`;
  return message.slice(0, 240);
}
export function buildApp(options: { plexBaseUrl?: string; dataDir?: string; appSecret?: string; fetcher?: typeof fetch } = {}): FastifyInstance {
  const app = Fastify({ logger: { redact: ["req.headers.cookie", "req.headers.x-plex-token"] } });
  app.get("/healthz", async () => ({ status: "ok" }));
  const secret = options.appSecret ?? process.env.APP_SECRET ?? randomBytes(32).toString("base64url");
  const dbPath = `${options.dataDir ?? process.env.DATA_DIR ?? "."}/sessions.sqlite`;
  mkdirSync(dirname(dbPath), { recursive: true });
  const store = new Store(dbPath, secret);
  const base = (options.plexBaseUrl ?? process.env.PLEX_SERVER_URL ?? "http://127.0.0.1:32400").replace(/\/$/, "");
  const request = options.fetcher ?? fetch;
  const profiles = new Map<string, Profile>();
  const playlists = new Map<string, Playlist>();

  app.post<{ Body: { userId?: string; pin?: string; token?: string; code?: string } }>("/auth/switch", async (req, reply) => {
    const { userId, pin } = req.body ?? {};
    if (!userId) return reply.code(400).send({ error: "Profile ID is required" });
    const url = new URL(`https://plex.tv/api/home/users/${encodeURIComponent(userId)}/switch`);
    if (pin) url.searchParams.set("pin", pin);
    const response = await request(url, { method: "POST", headers: { "X-Plex-Client-Identifier": CLIENT } });
    const body = await response.text();
    if (!response.ok) return reply.code(400).send({ error: errorMessage(response.status, body) });
    const token = xmlAttr(body, "authenticationToken") ?? xmlAttr(body, "authToken");
    if (!token) return reply.code(502).send({ error: "Plex did not return a profile token" });
    await establishSession(reply, store, profiles, userId, token);
    return reply.redirect("/");
  });
  app.post<{ Body: { pinId?: number; code?: string; token?: string } }>("/auth/signin", async (req, reply) => {
    const { pinId, code, token } = req.body ?? {};
    // A supplied token is accepted only to support a trusted Plex callback proxy; PIN values never enter storage.
    if (token && code) {
      const response = await request(`https://clients.plex.tv/api/v2/pins/${encodeURIComponent(String(pinId ?? ""))}`, { headers: { "X-Plex-Client-Identifier": CLIENT } });
      const body = await response.text();
      if (!response.ok) return reply.code(400).send({ error: errorMessage(response.status, body) });
      const authToken = xmlAttr(body, "authToken");
      if (!authToken) return reply.code(400).send({ error: "Plex sign-in is not complete" });
      await establishSession(reply, store, profiles, "account", authToken);
      return reply.redirect("/");
    }
    return reply.code(400).send({ error: "Complete Plex sign-in first" });
  });
  app.get("/auth/start", async (_req, reply) => {
    const response = await request("https://clients.plex.tv/api/v2/pins?strong=true", { method: "POST", headers: { "X-Plex-Client-Identifier": CLIENT } });
    const body = await response.text();
    if (!response.ok) return reply.code(502).send({ error: errorMessage(response.status, body) });
    const id = xmlAttr(body, "id"), code = xmlAttr(body, "code");
    if (!id || !code) return reply.code(502).send({ error: "Invalid Plex sign-in response" });
    return reply.type("text/html").send(`<a href="https://app.plex.tv/auth#?clientID=${CLIENT}&code=${encodeURIComponent(code)}" rel="noreferrer">Continue with Plex</a><form method="post" action="/auth/signin"><input type="hidden" name="pinId" value="${id}"><input name="code" value="${code}"><button>Finish sign-in</button></form>`);
  });

  async function authenticated(req: FastifyRequest, reply: { code: (n: number) => { send: (x: unknown) => unknown } }): Promise<Session | undefined> {
    const id = cookieValue(req), session = id ? store.get(id) : undefined;
    if (!session) { reply.code(401).send({ error: "Sign in required" }); return; }
    return session;
  }
  app.get("/", async (req, reply) => {
    const session = await authenticated(req, reply);
    if (!session) return;
    const items = [...playlists.values()].filter((p) => p.ownerId === session.profileId);
    return reply.type("text/html").send(`<!doctype html><html><meta charset="utf-8"><title>Plex playlists</title><h1>Music playlists</h1><p id="error"></p><form id="create"><input name="title" required><button>Create</button></form><ul>${items.map((p) => `<li>${escapeHtml(p.title)} <button data-id="${escapeHtml(p.id)}">Delete</button></li>`).join("")}</ul><script>const csrf=${JSON.stringify(session.csrf)};document.querySelector('#create').onsubmit=async e=>{e.preventDefault();await fetch('/playlists',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify({title:e.target.title.value})});location.reload()};document.querySelectorAll('[data-id]').forEach(b=>b.onclick=async()=>{await fetch('/playlists/'+b.dataset.id,{method:'DELETE',headers:{'x-csrf-token':csrf}});location.reload()})</script></html>`);
  });
  app.get("/playlists", async (req, reply) => {
    const s = await authenticated(req, reply); if (!s) return;
    const response = await plex(request, base, s.token, "/playlists");
    const body = await response.text();
    if (!response.ok) return reply.code(502).send({ error: errorMessage(response.status, body) });
    const result = parsePlaylists(body, s.profileId);
    for (const playlist of result) playlists.set(playlist.id, playlist);
    return result;
  });
  app.addHook("preHandler", async (req, reply) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS" || req.url === "/healthz") return;
    if (req.url.startsWith("/auth/")) {
      if (req.url === "/auth/signin" || req.url === "/auth/switch") return;
      return reply.code(404).send({ error: "Not found" });
    }
    const s = await authenticated(req, reply);
    if (!s) return;
    if (req.headers["x-csrf-token"] !== s.csrf) return reply.code(403).send({ error: "Invalid CSRF token" });
  });
  app.post<{ Body: { title?: string } }>("/playlists", async (req, reply) => {
    const s = await authenticated(req, reply); if (!s) return;
    if (!req.body?.title?.trim()) return reply.code(400).send({ error: "Playlist title is required" });
    const response = await plex(request, base, s.token, `/playlists?title=${encodeURIComponent(req.body.title.trim())}`, "POST");
    const body = await response.text(); if (!response.ok) return reply.code(502).send({ error: errorMessage(response.status, body) });
    return reply.code(201).send(parsePlaylists(body, s.profileId));
  });
  app.post<{ Params: { id: string }; Body: { trackId?: string; index?: number } }>("/playlists/:id/tracks", async (req, reply) => {
    const s = await authenticated(req, reply); if (!s) return;
    const denied = ownership(reply, playlists, req.params.id, s.profileId); if (denied) return denied;
    const response = await plex(request, base, s.token, `/playlists/${encodeURIComponent(req.params.id)}/tracks?trackId=${encodeURIComponent(req.body.trackId ?? "")}`, "PUT");
    const body = await response.text(); if (!response.ok) return reply.code(502).send({ error: errorMessage(response.status, body) }); return { status: "ok" };
  });
  app.delete<{ Params: { id: string }; Querystring: { trackId?: string } }>("/playlists/:id/tracks", async (req, reply) => {
    const s = await authenticated(req, reply); if (!s) return;
    const denied = ownership(reply, playlists, req.params.id, s.profileId); if (denied) return denied;
    const response = await plex(request, base, s.token, `/playlists/${encodeURIComponent(req.params.id)}/tracks/${encodeURIComponent(req.query.trackId ?? "")}`, "DELETE");
    const body = await response.text(); if (!response.ok) return reply.code(502).send({ error: errorMessage(response.status, body) }); return { status: "ok" };
  });
  app.post<{ Params: { id: string }; Body: { order?: string[] } }>("/playlists/:id/reorder", async (req, reply) => {
    const s = await authenticated(req, reply); if (!s) return;
    const denied = ownership(reply, playlists, req.params.id, s.profileId); if (denied) return denied;
    const response = await plex(request, base, s.token, `/playlists/${encodeURIComponent(req.params.id)}/items?item[0].key=${encodeURIComponent((req.body.order ?? []).join(","))}`, "PUT");
    const body = await response.text(); if (!response.ok) return reply.code(502).send({ error: errorMessage(response.status, body) }); return { status: "ok" };
  });
  app.delete<{ Params: { id: string } }>("/playlists/:id", async (req, reply) => {
    const s = await authenticated(req, reply); if (!s) return;
    const denied = ownership(reply, playlists, req.params.id, s.profileId); if (denied) return denied;
    const response = await plex(request, base, s.token, `/playlists/${encodeURIComponent(req.params.id)}`, "DELETE");
    const body = await response.text(); if (!response.ok) return reply.code(502).send({ error: errorMessage(response.status, body) }); return { status: "ok" };
  });
  app.addHook("onClose", async () => store.close());
  return app;
}
async function establishSession(reply: { setCookie?: never; header: (name: string, value: string) => unknown; redirect: (path: string) => unknown }, store: Store, profiles: Map<string, Profile>, profileId: string, token: string): Promise<void> {
  profiles.set(profileId, { id: profileId, token });
  const id = randomUUID(), csrf = randomBytes(32).toString("base64url"), expires = Date.now() + MAX_AGE;
  store.save(id, profileId, token, csrf, expires);
  reply.header("set-cookie", `${COOKIE}=${id}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.floor(MAX_AGE / 1000)}`);
}
function ownership(reply: { code: (n: number) => { send: (x: unknown) => unknown } }, playlists: Map<string, Playlist>, id: string, owner: string): unknown {
  const p = playlists.get(id);
  if (!p || p.ownerId !== owner) return reply.code(404).send({ error: "Playlist not found" });
}
function escapeHtml(value: string): string { return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!); }
async function plex(fetcher: typeof fetch, base: string, token: string, path: string, method = "GET"): Promise<Response> {
  return fetcher(`${base}${path}`, { method, headers: { "X-Plex-Client-Identifier": CLIENT, "X-Plex-Product": "Plex Playlist Editor", "X-Plex-Token": token, Accept: "application/xml" } });
}
function parsePlaylists(body: string, profileId: string): Playlist[] {
  const result: Playlist[] = [];
  for (const match of body.matchAll(/<Playlist\b([^>]*)>([\s\S]*?)<\/Playlist>/gi)) {
    const id = xmlAttr(match[1]!, "ratingKey"), title = xmlAttr(match[1]!, "title");
    const ownerId = xmlAttr(match[1]!, "userId") ?? profileId;
    if (id && title) { const playlist = { id, title, ownerId, tracks: [] }; result.push(playlist); }
  }
  return result;
}
