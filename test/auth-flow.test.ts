import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildApp } from "../src/server.js";
import { MockPlexServer } from "./mock-plex.js";

const dirs: string[] = [];
const mocks: MockPlexServer[] = [];
afterEach(async () => { for (const mock of mocks.splice(0)) await mock.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string { const dir = mkdtempSync(join(tmpdir(), "plex-editor-test-")); dirs.push(dir); return dir; }

describe("normal Plex PIN sign-in", () => {
  it("creates a PIN, returns Plex's auth URL, signs the device JWT, polls and stores only the token encrypted", async () => {
    const calls: Array<{ url: URL; init?: RequestInit }> = [];
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input)); calls.push({ url, init });
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 718, code: "SYNTHETIC-CODE" });
      if (url.pathname === "/api/v2/pins/718") return Response.json({ authToken: "synthetic-account-token" });
      if (url.pathname === "/api/v2/user") return Response.json({ id: "synthetic-account-id" });
      return new Response("not found", { status: 404 });
    });
    mocks.push(mock);
    const dataDir = tempDir();
    const app = buildApp({ dataDir, appSecret: "synthetic-secret-longer-than-32-characters", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const start = await app.inject({ method: "GET", url: "/auth/start" });
    expect(start.statusCode).toBe(200);
    expect(start.body).toMatch(/https:\/\/app\.plex\.tv\/auth#\?clientID=plex-playlist-editor-[0-9a-f-]{36}&amp;code=SYNTHETIC-CODE/);
    expect(start.body).not.toContain("plex-playlist-editor-v1");
    const cookie = start.headers["set-cookie"]!.split(";")[0]!;
    const state = /const state="([^"]+)"/.exec(start.body)?.[1];
    expect(state).toBeTruthy();
    const poll = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state!, cookie } });
    expect(poll.statusCode).toBe(200);
    expect(start.body).toContain("location.href='/profiles'");
    expect(poll.headers["set-cookie"]).toContain("HttpOnly; Secure; SameSite=Lax");
    const pollRequest = calls.find((call) => call.url.pathname === "/api/v2/pins/718")!;
    const jwt = pollRequest.url.searchParams.get("deviceJWT");
    expect(jwt?.split(".")).toHaveLength(3);
    expect(JSON.parse(Buffer.from(jwt!.split(".")[1]!, "base64url").toString()).aud).toBe("plex.tv");
    expect(JSON.parse(Buffer.from(jwt!.split(".")[0]!, "base64url").toString()).alg).toBe("EdDSA");
    await app.close();
    const db = new DatabaseSync(join(dataDir, "sessions.sqlite"));
    const stored = db.prepare("SELECT token FROM sessions").get() as { token: string };
    expect(stored.token).not.toContain("synthetic-account-token");
    expect(stored.token).not.toContain("SYNTHETIC-CODE");
    db.close();
  });
});

describe("sign-in page link", () => {
  it("opens the Plex link in a new tab with noopener rel", async () => {
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 45, code: "SYNTHETIC-CODE" });
      return new Response("not found", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({ dataDir: tempDir(), appSecret: "synthetic-secret-longer-than-32-characters", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const start = await app.inject({ method: "GET", url: "/auth/start" });
    expect(start.statusCode).toBe(200);
    const link = /<a href="[^"]*"[^>]*>/.exec(start.body)?.[0];
    expect(link).toBeTruthy();
    expect(link).toContain('target="_blank"');
    expect(link).toContain('rel="noopener noreferrer"');
    expect(link).toContain("noopener");
    expect(start.body).toContain("Approve in the Plex tab that just opened. This page will continue automatically.");
    await app.close();
  });
});

describe("rate-limited Plex PIN polling", () => {
  it("returns 429 with a rate-limit message when Plex answers 429 on the poll route", async () => {
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 99, code: "SYNTHETIC-CODE-429" });
      if (url.pathname === "/api/v2/pins/99") return new Response("synthetic rate limited", { status: 429 });
      return new Response("not found", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({ dataDir: tempDir(), appSecret: "synthetic-secret-longer-than-32-characters", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const start = await app.inject({ method: "GET", url: "/auth/start" });
    expect(start.statusCode).toBe(200);
    const cookie = start.headers["set-cookie"]!.split(";")[0]!;
    const state = /const state="([^"]+)"/.exec(start.body)?.[1];
    expect(state).toBeTruthy();
    const poll = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state!, cookie } });
    expect(poll.statusCode).toBe(429);
    expect(poll.json()).toEqual({ error: "Plex is rate limiting sign-in. Wait a minute, then reload." });
    expect(poll.body).not.toContain("SYNTHETIC-CODE-429");
    await app.close();
  });

  it("serves a sign-in page that starts polling at 10000 ms with no 1500 ms interval", async () => {
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 42, code: "SYNTHETIC-CODE" });
      return new Response("not found", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({ dataDir: tempDir(), appSecret: "synthetic-secret-longer-than-32-characters", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const start = await app.inject({ method: "GET", url: "/auth/start" });
    expect(start.statusCode).toBe(200);
    expect(start.body).toContain("setTimeout(poll,10000)");
    expect(start.body).not.toContain(",1500");
    await app.close();
  });

  it("serves a sign-in page that stops polling after 10 minutes", async () => {
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 43, code: "SYNTHETIC-CODE" });
      return new Response("not found", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({ dataDir: tempDir(), appSecret: "synthetic-secret-longer-than-32-characters", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const start = await app.inject({ method: "GET", url: "/auth/start" });
    expect(start.statusCode).toBe(200);
    expect(start.body).toContain("Sign-in timed out. Reload this page to start again.");
    expect(start.body).toContain("600000");
    await app.close();
  });

  it("checks 202 before r.ok so a pending poll does not redirect to /", async () => {
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 44, code: "SYNTHETIC-CODE" });
      return new Response("not found", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({ dataDir: tempDir(), appSecret: "synthetic-secret-longer-than-32-characters", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const start = await app.inject({ method: "GET", url: "/auth/start" });
    expect(start.statusCode).toBe(200);
    const body = start.body;
    expect(body.indexOf("r.status===202")).toBeGreaterThanOrEqual(0);
    expect(body.indexOf("r.status===202")).toBeLessThan(body.indexOf("r.ok"));
    const pendingBranch = body.slice(body.indexOf("r.status===202"), body.indexOf("r.ok"));
    expect(pendingBranch).not.toContain("location.href");
    await app.close();
  });
});

describe("PIN create request body", () => {
  it("sends the device public key as a jwk per the Plex spec, with no publicKey or private d field", async () => {
    const calls: Array<{ url: URL; init?: RequestInit }> = [];
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input)); calls.push({ url, init });
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 717, code: "SYNTHETIC-CODE-JWK" });
      if (url.pathname === "/api/v2/pins/717") return Response.json({ authToken: "synthetic-account-token-jwk" });
      if (url.pathname === "/api/v2/user") return Response.json({ id: "synthetic-account-id-jwk" });
      return new Response("not found", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({ dataDir: tempDir(), appSecret: "synthetic-secret-longer-than-32-characters", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const start = await app.inject({ method: "GET", url: "/auth/start" });
    expect(start.statusCode).toBe(200);
    const create = calls.find((call) => call.url.pathname === "/api/v2/pins" && call.init?.method === "POST")!;
    expect(create.url.search).toBe("");
    const body = JSON.parse(String(create.init?.body)) as { strong?: unknown; jwk?: { kty?: unknown; crv?: unknown; x?: unknown; kid?: unknown; alg?: unknown; use?: unknown; d?: unknown }; publicKey?: unknown };
    expect(body.strong).toBe(true);
    expect(body.jwk).toBeDefined();
    expect(body.jwk!.kty).toBe("OKP");
    expect(body.jwk!.crv).toBe("Ed25519");
    expect(body.jwk!.alg).toBe("EdDSA");
    expect(body.jwk!.use).toBe("sig");
    expect(typeof body.jwk!.x).toBe("string");
    expect(body.jwk!.x).toBeTruthy();
    expect(body.publicKey).toBeUndefined();
    expect(body.jwk!.d).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("publicKey");
    expect(JSON.stringify(body)).not.toContain('"d"');
    const cookie = start.headers["set-cookie"]!.split(";")[0]!;
    const state = /const state="([^"]+)"/.exec(start.body)?.[1];
    expect(state).toBeTruthy();
    const poll = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state!, cookie } });
    expect(poll.statusCode).toBe(200);
    const pollRequest = calls.find((call) => call.url.pathname === "/api/v2/pins/717")!;
    const jwt = pollRequest.url.searchParams.get("deviceJWT")!;
    const jwtKid = JSON.parse(Buffer.from(jwt.split(".")[0]!, "base64url").toString()).kid;
    expect(body.jwk!.kid).toBe(jwtKid);
    await app.close();
  });
});
