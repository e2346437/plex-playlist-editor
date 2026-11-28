import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from "fastify";
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { registerLibraryRoutes } from "./library.js";
import { renderMainPage } from "./ui/main-page.js";

const COOKIE = "plex_session";
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
// token is only for the Plex Media Server. plexToken and accountToken are for plex.tv / clients.plex.tv:
// plexToken is this profile's own plex.tv token, accountToken the signed-in account's (used to list and switch Home profiles).
type Tokens = { token: string; plexToken: string; accountToken: string };
type Session = Identity & Tokens & { id: string; profileId: string; csrf: string; expires: number };
type UserProfile = { id: string; uuid: string; title: string; hasPin: boolean };
type PendingPin = Identity & { state: string; pinId: number; code: string; expires: number };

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

// Plex binds each registered key to one device, so every sign-in gets its own client id and key pair.
// privateJwk is the JSON string of the private key; it is only ever stored encrypted.
type Identity = { clientId: string; privateJwk: string };
function newIdentity(): Identity {
  return { clientId: `plex-playlist-editor-${randomUUID()}`, privateJwk: JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })) };
}
function publicJwk(identity: Identity) {
  const jwk = createPublicKey(createPrivateKey({ key: JSON.parse(identity.privateJwk) as JsonWebKey, format: "jwk" })).export({ format: "jwk" });
  const kid = createHash("sha256").update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x })).digest("base64url");
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, kid, alg: "EdDSA", use: "sig" };
}
function makeDeviceJwt(identity: Identity): string {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: publicJwk(identity).kid })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ aud: "plex.tv", iss: identity.clientId, sub: identity.clientId, iat: now, exp: now + 60 })).toString("base64url");
  const input = `${header}.${payload}`;
  const key = createPrivateKey({ key: JSON.parse(identity.privateJwk) as JsonWebKey, format: "jwk" });
  return `${input}.${sign(null, Buffer.from(input), key).toString("base64url")}`;
}

const PENDING_PINS_SQL = "CREATE TABLE pending_pins(browser_id TEXT PRIMARY KEY, state TEXT NOT NULL, pin_id INTEGER NOT NULL, code TEXT NOT NULL, expires INTEGER NOT NULL, client_id TEXT NOT NULL, private_jwk TEXT NOT NULL)";
class Store {
  private db: DatabaseSync;
  constructor(path: string, private secret: string) {
    this.db = new DatabaseSync(path);
    this.migrate();
  }
  private columns(table: "sessions" | "pending_pins"): Set<string> {
    return new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
  }
  // One write transaction so a crash or a concurrent start cannot leave a half-migrated schema.
  private migrate(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, profile TEXT NOT NULL, token TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL, client_id TEXT, private_jwk TEXT, plex_token TEXT, account_token TEXT)");
      this.db.exec(PENDING_PINS_SQL.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS"));
      // Pending PINs are short-lived, so an old-schema table is dropped rather than converted.
      const pins = this.columns("pending_pins");
      if (!pins.has("client_id") || !pins.has("private_jwk")) { this.db.exec("DROP TABLE pending_pins"); this.db.exec(PENDING_PINS_SQL); }
      const sessions = this.columns("sessions");
      if (!sessions.has("client_id")) this.db.exec("ALTER TABLE sessions ADD COLUMN client_id TEXT");
      if (!sessions.has("private_jwk")) this.db.exec("ALTER TABLE sessions ADD COLUMN private_jwk TEXT");
      // Rows from before these columns existed keep NULL and fall back to `token` when read.
      if (!sessions.has("plex_token")) this.db.exec("ALTER TABLE sessions ADD COLUMN plex_token TEXT");
      if (!sessions.has("account_token")) this.db.exec("ALTER TABLE sessions ADD COLUMN account_token TEXT");
      // Sessions from before per-sign-in identities hold legacy tokens that Plex rejects.
      this.db.exec("DELETE FROM sessions WHERE client_id IS NULL OR private_jwk IS NULL");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  save(id: string, profile: string, tokens: Tokens, csrf: string, expires: number, identity: Identity): void {
    const enc = (value: string): string => encryptToken(value, this.secret);
    this.db.prepare("INSERT OR REPLACE INTO sessions(id, profile, token, csrf, expires, client_id, private_jwk, plex_token, account_token) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id, profile, enc(tokens.token), csrf, expires, identity.clientId, enc(identity.privateJwk), enc(tokens.plexToken), enc(tokens.accountToken));
  }
  get(id: string): Session | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id=? AND expires>? AND client_id IS NOT NULL AND private_jwk IS NOT NULL").get(id, Date.now()) as { id: string; profile: string; token: string; csrf: string; expires: number; client_id: string; private_jwk: string; plex_token: string | null; account_token: string | null } | undefined;
    if (!row) return undefined;
    const token = decryptToken(row.token, this.secret);
    return {
      id: row.id, profileId: row.profile, token, csrf: row.csrf, expires: row.expires, clientId: row.client_id, privateJwk: decryptToken(row.private_jwk, this.secret),
      plexToken: row.plex_token ? decryptToken(row.plex_token, this.secret) : token,
      accountToken: row.account_token ? decryptToken(row.account_token, this.secret) : token,
    };
  }
  delete(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id=?").run(id);
  }
  savePendingPin(browserId: string, state: string, pinId: number, code: string, expires: number, identity: Identity): void {
    this.db.prepare("INSERT OR REPLACE INTO pending_pins(browser_id, state, pin_id, code, expires, client_id, private_jwk) VALUES(?,?,?,?,?,?,?)")
      .run(browserId, state, pinId, encryptToken(code, this.secret), expires, identity.clientId, encryptToken(identity.privateJwk, this.secret));
  }
  getPendingPin(browserId: string): PendingPin | undefined {
    const row = this.db.prepare("SELECT * FROM pending_pins WHERE browser_id=?").get(browserId) as { state: string; pin_id: number; code: string; expires: number; client_id: string; private_jwk: string } | undefined;
    if (!row) return undefined;
    if (row.expires <= Date.now()) { this.db.prepare("DELETE FROM pending_pins WHERE browser_id=?").run(browserId); return undefined; }
    return { state: row.state, pinId: row.pin_id, code: decryptToken(row.code, this.secret), expires: row.expires, clientId: row.client_id, privateJwk: decryptToken(row.private_jwk, this.secret) };
  }
  clearPendingPin(browserId: string): void {
    this.db.prepare("DELETE FROM pending_pins WHERE browser_id=?").run(browserId);
  }
  close(): void { this.db.close(); }
}

// Diagnostic only: reveals whether a token is a JWT or a legacy token without exposing any of its content.
function tokenShape(token: string): string {
  const parts = token.split(".");
  if (parts.length === 3) {
    try {
      const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as { alg?: unknown };
      if (typeof header.alg === "string" && header.alg) return "jwt";
    } catch { /* not a JWT header; report it as a legacy token below */ }
  }
  return `legacy:${token.length}`;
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
// Plex v2 returns { users: [...] }; a bare array is accepted too. Entries without an id, uuid or name are dropped.
function profileList(body: string): UserProfile[] {
  const data = responseJson<unknown>(body);
  const users = Array.isArray(data) ? data : (data as { users?: unknown } | null)?.users;
  if (!Array.isArray(users)) return [];
  return users.flatMap((raw: unknown) => {
    const user = (raw ?? {}) as { id?: unknown; uuid?: unknown; title?: unknown; username?: unknown; protected?: unknown };
    const id = typeof user.id === "number" || typeof user.id === "string" ? String(user.id) : "";
    const title = [user.title, user.username].find((v): v is string => typeof v === "string" && v !== "");
    if (!id || typeof user.uuid !== "string" || !user.uuid || !title) return [];
    return [{ id, uuid: user.uuid, title, hasPin: user.protected === true }];
  });
}
function playlistList(xml: string): PlaylistRecord[] {
  return [...xml.matchAll(/<Playlist\b([^>]*)\/?>/gi)].flatMap((match) => {
    const attrs = match[1]!, id = attribute(attrs, "ratingKey"), title = attribute(attrs, "title");
    if (!id || !title) return [];
    return [{ id, title, ownerId: attribute(attrs, "userId"), type: attribute(attrs, "playlistType"), smart: attribute(attrs, "smart") === "1" }];
  });
}
type PlaylistRecord = { id: string; title: string; ownerId: string | undefined; type: string | undefined; smart: boolean };
const publicPlaylist = ({ id, title, smart }: PlaylistRecord) => ({ id, title, smart });
const SMART_MESSAGE = "Smart playlists can't be edited here.";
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
function signInPage(clientId: string, state: string, code: string): string {
  const url = `https://app.plex.tv/auth#?clientID=${encodeURIComponent(clientId)}&code=${encodeURIComponent(code)}&context%5Bdevice%5D%5Bproduct%5D=Plex%20Playlist%20Editor`;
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

  // `as` is set for calls made on behalf of a signed-in session so a 401 can be diagnosed without logging the token.
  async function plexCall(url: string, init?: RequestInit, as?: { kind: "profile" | "account"; token: string }): Promise<Response> {
    let response: Response;
    try { response = await fetcher(url, init); }
    catch { throw new PlexNetworkError(); }
    if (as && response.status === 401) {
      const target = new URL(url);
      app.log.warn({ event: "plex_401", host: target.host, path: target.pathname, session: as.kind, tokenShape: tokenShape(as.token) }, "Plex rejected a session token");
    }
    return response;
  }
  const sessionKind = (session: Session): "profile" | "account" => session.profileId ? "profile" : "account";
  const asPms = (session: Session) => ({ kind: sessionKind(session), token: session.token });
  const asPlexTv = (session: Session) => ({ kind: sessionKind(session), token: session.accountToken });
  async function bodyOrError(response: Response): Promise<string> {
    const body = await response.text();
    if (!response.ok) throw new PlexHttpError(response.status, body);
    return body;
  }
  async function establish(reply: FastifyReply, profileId: string, tokens: Tokens, identity: Identity): Promise<void> {
    const id = randomUUID(), csrf = randomBytes(32).toString("base64url"), expires = Date.now() + ttl;
    store.save(id, profileId, tokens, csrf, expires, identity);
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
  async function authedPlex(session: Session, path: string, method = "GET", extraHeaders: Record<string, string> = {}): Promise<Response> {
    return plexCall(`${pms}${path}`, { method, headers: { "X-Plex-Client-Identifier": session.clientId, "X-Plex-Product": "Plex Playlist Editor", "X-Plex-Token": session.token, Accept: "application/xml", ...extraHeaders } }, asPms(session));
  }
  function homeHeaders(session: Session): Record<string, string> {
    return { "X-Plex-Token": session.accountToken, "X-Plex-Client-Identifier": session.clientId, "X-Plex-Product": "Plex Playlist Editor", Accept: "application/json" };
  }
  async function homeProfiles(session: Session): Promise<UserProfile[]> {
    const response = await plexCall(`${clients}/api/v2/home/users`, { headers: homeHeaders(session) }, asPlexTv(session));
    return profileList(await bodyOrError(response));
  }
  // A switched profile token is not necessarily accepted by this Plex Media Server; the per-server access token from
  // the resources list is. The account's own token is used as-is, so this only runs for profile sessions.
  let cachedMachineId: string | undefined;
  async function machineIdentifier(): Promise<string | undefined> {
    if (cachedMachineId) return cachedMachineId;
    const body = await bodyOrError(await plexCall(`${pms}/identity`, { headers: { Accept: "application/json" } }));
    let id: unknown;
    try { id = (JSON.parse(body) as { MediaContainer?: { machineIdentifier?: unknown } }).MediaContainer?.machineIdentifier; } catch { /* XML form */ }
    id ??= attribute(body, "machineIdentifier");
    if (typeof id === "string" && id) cachedMachineId = id;
    return cachedMachineId;
  }
  async function serverAccessToken(session: Session, switchedToken: string): Promise<string> {
    const fallback = (reason: string): string => {
      app.log.warn({ event: "profile_server_token", result: "fallback", reason }, "Using the switched profile token for the Plex server");
      return switchedToken;
    };
    let machineId: string | undefined;
    try { machineId = await machineIdentifier(); } catch { return fallback("identity_unavailable"); }
    if (!machineId) return fallback("identity_unavailable");
    let devices: unknown;
    try {
      const response = await plexCall(`${clients}/api/v2/resources?includeHttps=1&includeRelay=1`, {
        headers: { "X-Plex-Token": switchedToken, "X-Plex-Client-Identifier": session.clientId, "X-Plex-Product": "Plex Playlist Editor", Accept: "application/json" },
      }, { kind: "profile", token: switchedToken });
      devices = responseJson<unknown>(await bodyOrError(response));
    } catch { return fallback("resources_unavailable"); }
    const match = (Array.isArray(devices) ? devices : []).find((d: unknown) => {
      const device = (d ?? {}) as { clientIdentifier?: unknown; provides?: unknown };
      return device.clientIdentifier === machineId && typeof device.provides === "string" && device.provides.split(",").map((p) => p.trim()).includes("server");
    }) as { accessToken?: unknown } | undefined;
    if (!match) return fallback("no_matching_resource");
    if (typeof match.accessToken !== "string" || !match.accessToken) return fallback("no_access_token");
    return match.accessToken;
  }
  // Plex returns only the calling token's playlists, and (for a profile token) without a userId attribute, so
  // appearing in this list is what makes a playlist the session's. A userId that is present must still match.
  async function sessionPlaylists(session: Session): Promise<PlaylistRecord[]> {
    const response = await authedPlex(session, "/playlists?playlistType=audio");
    return playlistList(await bodyOrError(response)).filter((p) => p.type === "audio" && (p.ownerId === undefined || p.ownerId === session.profileId));
  }
  async function ownPlaylist(session: Session, id: string): Promise<PlaylistRecord | undefined> {
    return (await sessionPlaylists(session)).find((playlist) => playlist.id === id);
  }
  // For routes that change a playlist: answers 404 or 400 itself and returns false when the edit must not go ahead.
  async function editablePlaylist(session: Session, id: string, reply: FastifyReply): Promise<boolean> {
    const playlist = await ownPlaylist(session, id);
    if (!playlist) { await reply.code(404).send({ error: "Playlist not found" }); return false; }
    if (playlist.smart) { await reply.code(400).send({ error: SMART_MESSAGE }); return false; }
    return true;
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
  // A 401 for a signed-in session means Plex no longer accepts its token: drop it so the user can sign in again.
  // The cookie holds the session id or, before sign-in completes, the pending-PIN browser id, so both rows are cleared.
  async function sendPlexError(reply: FastifyReply, error: unknown, session?: Session, redirectTo?: string): Promise<unknown> {
    if (session && error instanceof PlexHttpError && error.status === 401) {
      store.delete(session.id);
      store.clearPendingPin(session.id);
      reply.header("set-cookie", `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
      if (redirectTo) return reply.code(302).redirect(redirectTo);
    }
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
      if (existing) return reply.type("text/html").send(signInPage(existing.clientId, existing.state, existing.code));
      const identity = newIdentity();
      const response = await plexCall(`${clients}/api/v2/pins`, {
        method: "POST",
        headers: { "X-Plex-Client-Identifier": identity.clientId, "X-Plex-Product": "Plex Playlist Editor", "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ strong: true, jwk: publicJwk(identity) }),
      });
      const data = responseJson<{ id?: number; code?: string; expiresIn?: number; expiresAt?: string | number; expires_at?: string | number }>(await bodyOrError(response));
      if (!data.id || !data.code) return reply.code(502).send({ error: "Plex did not create a sign-in PIN" });
      const expires = pinExpiry(data, Date.now());
      const state = randomBytes(24).toString("base64url");
      store.savePendingPin(browserId, state, data.id, data.code, expires, identity);
      reply.header("set-cookie", `${COOKIE}=${browserId}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.max(0, Math.floor((expires - Date.now()) / 1000))}`);
      return reply.type("text/html").send(signInPage(identity.clientId, state, data.code));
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
      const deviceJWT = makeDeviceJwt(auth);
      const response = await plexCall(`${clients}/api/v2/pins/${encodeURIComponent(String(auth.pinId))}?deviceJWT=${encodeURIComponent(deviceJWT)}`, {
        headers: { "X-Plex-Client-Identifier": auth.clientId, "X-Plex-Product": "Plex Playlist Editor", Accept: "application/json" },
      });
      const data = responseJson<{ authToken?: string }>(await bodyOrError(response));
      if (!data.authToken) return reply.code(202).send({ status: "pending" });
      const userResponse = await plexCall(`${plexTv}/api/v2/user`, {
        headers: { "X-Plex-Client-Identifier": auth.clientId, "X-Plex-Token": data.authToken, Accept: "application/json" },
      });
      const user = responseJson<{ id?: string | number }>(await bodyOrError(userResponse));
      if (!user.id) return reply.code(502).send({ error: "Plex did not identify the signed-in account" });
      store.clearPendingPin(browserId);
      await establish(reply, "", { token: data.authToken, plexToken: data.authToken, accountToken: data.authToken }, auth);
      return reply.send({ status: "signed-in" });
    } catch (error) {
      if (error instanceof PlexHttpError && error.status === 429) return reply.code(429).send({ error: "Plex is rate limiting sign-in. Wait a minute, then reload." });
      return sendPlexError(reply, error);
    }
  });
  app.get<{ Querystring: { format?: string } }>("/profiles", async (req, reply) => {
    const session = await requireSession(req, reply); if (!session) return;
    const json = req.query.format === "json";
    try {
      const profiles = await homeProfiles(session);
      // The playlists page fills its profile dropdown from this; uuids and tokens stay server-side.
      if (json) return profiles.map(({ id, title, hasPin }) => ({ id, title, hasPin }));
      return reply.type("text/html").send(`<!doctype html><meta charset="utf-8"><title>Choose Plex profile</title><h1>Choose a Plex profile</h1><p id="error" role="status"></p><form id="select"><label>Profile <select name="userId" required>${profiles.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.title)}${p.hasPin ? " (PIN protected)" : ""}</option>`).join("")}</select></label><input name="pin" type="password" autocomplete="off" placeholder="PIN (if required)"><button>Select profile</button></form><script>const csrf=${JSON.stringify(session.csrf)};document.querySelector('#select').onsubmit=async e=>{e.preventDefault();const r=await fetch('/profiles/select',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify({userId:e.target.userId.value,pin:e.target.pin.value})});if(r.ok)location.href='/';else document.querySelector('#error').textContent=(await r.json()).error}</script>`);
    } catch (error) { return sendPlexError(reply, error, session, json ? undefined : "/auth/start"); }
  });
  app.post<{ Body: { userId?: string; pin?: string } }>("/profiles/select", async (req, reply) => {
    const session = await requireCsrf(req, reply); if (!session) return;
    const userId = req.body?.userId;
    if (!userId) return reply.code(400).send({ error: "Profile ID is required" });
    let pinSent = false;
    try {
      const profile = (await homeProfiles(session)).find((user) => user.id === userId);
      if (!profile) return reply.code(404).send({ error: "Plex profile not found" });
      if (profile.hasPin && !req.body.pin) return reply.code(400).send({ error: "This profile requires a PIN." });
      // The PIN goes in the form body, not the URL, so it never reaches access logs.
      pinSent = profile.hasPin;
      const response = await plexCall(`${clients}/api/v2/home/users/${encodeURIComponent(profile.uuid)}/switch`, {
        method: "POST",
        headers: { ...homeHeaders(session), ...(pinSent ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
        ...(pinSent ? { body: new URLSearchParams({ pin: req.body.pin! }).toString() } : {}),
      }, asPlexTv(session));
      const data = responseJson<{ authToken?: unknown; authenticationToken?: unknown }>(await bodyOrError(response));
      const token = [data.authToken, data.authenticationToken].find((v): v is string => typeof v === "string" && v !== "");
      if (!token) return reply.code(502).send({ error: "Plex did not return a profile token" });
      await establish(reply, profile.id, { token: await serverAccessToken(session, token), plexToken: token, accountToken: session.accountToken }, session);
      return reply.redirect("/");
    } catch (error) {
      if (pinSent && error instanceof PlexHttpError && (error.status === 401 || error.status === 403)) return reply.code(403).send({ error: "That profile PIN was not accepted." });
      return sendPlexError(reply, error, session);
    }
  });

  // The main screen's JSON API (library browsing, playlist contents, add/move/remove) lives in library.ts.
  registerLibraryRoutes(app, {
    requireSession, requireCsrf, bodyOrError, ownPlaylist,
    plex: authedPlex,
    sendPlexError: (reply, error, req) => sendPlexError(reply, error, getSession(req)),
  });

  app.get("/", async (req, reply) => {
    const session = getSession(req);
    if (!session) return reply.code(302).redirect("/auth/start");
    if (!session.profileId) return reply.code(302).redirect("/profiles");
    try {
      const playlists = await sessionPlaylists(session);
      return reply.type("text/html").send(renderMainPage({ csrf: session.csrf, profileId: session.profileId, playlists: playlists.map(({ id, title }) => ({ id, title })) }));
    } catch (error) { return sendPlexError(reply, error, session, "/auth/start"); }
  });
  app.get("/playlists", async (req, reply) => {
    const session = await requireSession(req, reply); if (!session) return;
    try {
      return (await sessionPlaylists(session)).map(publicPlaylist);
    } catch (error) { return sendPlexError(reply, error, session); }
  });
  app.addHook("preHandler", async (req, reply) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS" || req.url === "/healthz" || req.url.startsWith("/auth/poll/")) return;
    if (req.url.startsWith("/auth/")) return;
    const session = await requireCsrf(req, reply);
    if (!session) return;
  });
  app.post<{ Body: { title?: string } }>("/playlists", async (req, reply) => {
    const session = getSession(req); if (!session) return reply.code(401).send({ error: "Sign in required" });
    const title = req.body?.title?.trim(); if (!title) return reply.code(400).send({ error: "Playlist title is required" });
    try {
      const uri = await musicPlaylistUri(session);
      const response = await authedPlex(session, `/playlists?type=audio&title=${encodeURIComponent(title)}&smart=0&uri=${encodeURIComponent(uri)}`, "POST");
      return reply.code(201).send(playlistList(await bodyOrError(response)).map(publicPlaylist));
    } catch (error) { return sendPlexError(reply, error, session); }
  });
  app.post<{ Params: { id: string }; Body: { trackUri?: string } }>("/playlists/:id/tracks", async (req, reply) => {
    const session = getSession(req); if (!session) return reply.code(401).send({ error: "Sign in required" });
    if (!req.body?.trackUri) return reply.code(400).send({ error: "Track URI is required" });
    try {
      if (!await editablePlaylist(session, req.params.id, reply)) return;
      const response = await authedPlex(session, `/playlists/${encodeURIComponent(req.params.id)}/items?uri=${encodeURIComponent(req.body.trackUri)}`, "PUT");
      await bodyOrError(response); return reply.send({ status: "ok" });
    } catch (error) { return sendPlexError(reply, error, session); }
  });
  app.delete<{ Params: { id: string }; Querystring: { itemId?: string } }>("/playlists/:id/tracks", async (req, reply) => {
    const session = getSession(req); if (!session) return reply.code(401).send({ error: "Sign in required" });
    if (!req.query.itemId) return reply.code(400).send({ error: "Playlist item ID is required" });
    try {
      if (!await editablePlaylist(session, req.params.id, reply)) return;
      const response = await authedPlex(session, `/playlists/${encodeURIComponent(req.params.id)}/items/${encodeURIComponent(req.query.itemId)}`, "DELETE");
      await bodyOrError(response); return reply.send({ status: "ok" });
    } catch (error) { return sendPlexError(reply, error, session); }
  });
  app.post<{ Params: { id: string }; Body: { itemIds?: string[] } }>("/playlists/:id/reorder", async (req, reply) => {
    const session = getSession(req); if (!session) return reply.code(401).send({ error: "Sign in required" });
    if (!Array.isArray(req.body?.itemIds) || req.body.itemIds.length === 0) return reply.code(400).send({ error: "Playlist item order is required" });
    try {
      if (!await editablePlaylist(session, req.params.id, reply)) return;
      const query = req.body.itemIds.map((id, i) => `playlistItems[${i}]=${encodeURIComponent(id)}`).join("&");
      const response = await authedPlex(session, `/playlists/${encodeURIComponent(req.params.id)}/items?${query}`, "PUT");
      await bodyOrError(response); return reply.send({ status: "ok" });
    } catch (error) { return sendPlexError(reply, error, session); }
  });
  app.delete<{ Params: { id: string } }>("/playlists/:id", async (req, reply) => {
    const session = getSession(req); if (!session) return reply.code(401).send({ error: "Sign in required" });
    try {
      if (!await editablePlaylist(session, req.params.id, reply)) return;
      const response = await authedPlex(session, `/playlists/${encodeURIComponent(req.params.id)}`, "DELETE");
      await bodyOrError(response);
      return reply.send({ status: "ok" });
    } catch (error) { return sendPlexError(reply, error, session); }
  });
  app.addHook("onClose", async () => store.close());
  return app;
}

class PlexHttpError extends Error {
  constructor(readonly status: number, readonly body: string) { super(plexErrorMessage(status, body)); }
}
class PlexNetworkError extends Error {}
