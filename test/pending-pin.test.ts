import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/server.js";
import { MockPlexServer } from "./mock-plex.js";

const dirs: string[] = [];
const mocks: MockPlexServer[] = [];
afterEach(async () => { for (const mock of mocks.splice(0)) await mock.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string { const dir = mkdtempSync(join(tmpdir(), "plex-pending-pin-test-")); dirs.push(dir); return dir; }

describe("one pending PIN per browser session", () => {
  it("reuses the same PIN across page loads in one session without calling plex.tv again", async () => {
    let pinCreates = 0;
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") { pinCreates++; return Response.json({ id: 601, code: "REUSE-SYNTH-CODE" }); }
      return new Response("not found", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({ dataDir: tempDir(), appSecret: "pending-pin-secret-longer-than-thirty-two", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const start1 = await app.inject({ method: "GET", url: "/auth/start" });
    const cookie = start1.headers["set-cookie"]!.split(";")[0]!;
    const state1 = /const state="([^"]+)"/.exec(start1.body)![1]!;
    const start2 = await app.inject({ method: "GET", url: "/auth/start", headers: { cookie } });
    expect(start2.statusCode).toBe(200);
    expect(pinCreates).toBe(1);
    expect(start2.body).toContain("REUSE-SYNTH-CODE");
    expect(start2.body).toContain(`const state="${state1}"`);
    await app.close();
  });

  it("creates a new PIN once the stored pending PIN has expired", async () => {
    let pinCreates = 0;
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") { pinCreates++; return Response.json({ id: 602, code: "EXPIRED-SYNTH-CODE", expiresAt: Date.now() - 1000 }); }
      return new Response("not found", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({ dataDir: tempDir(), appSecret: "pending-pin-secret-longer-than-thirty-two", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const start1 = await app.inject({ method: "GET", url: "/auth/start" });
    expect(start1.statusCode).toBe(200);
    const cookie = start1.headers["set-cookie"]!.split(";")[0]!;
    const start2 = await app.inject({ method: "GET", url: "/auth/start", headers: { cookie } });
    expect(start2.statusCode).toBe(200);
    expect(pinCreates).toBe(2);
    await app.close();
  });

  it("returns 429 without retrying when plex.tv rate-limits PIN creation", async () => {
    let pinCreates = 0;
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") { pinCreates++; return new Response("synthetic rate limited", { status: 429 }); }
      return new Response("not found", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({ dataDir: tempDir(), appSecret: "pending-pin-secret-longer-than-thirty-two", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const start = await app.inject({ method: "GET", url: "/auth/start" });
    expect(start.statusCode).toBe(429);
    expect(start.json()).toEqual({ error: "Plex is rate limiting sign-in. Wait a minute, then reload." });
    expect(pinCreates).toBe(1);
    await app.close();
  });

  it("clears the pending PIN after a successful poll so the next start creates a new one", async () => {
    let pinCreates = 0;
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") { pinCreates++; return Response.json({ id: 604, code: "DONE-SYNTH-CODE" }); }
      if (url.pathname === "/api/v2/pins/604") return Response.json({ authToken: "DONE-SYNTH-TOKEN" });
      if (url.pathname === "/api/v2/user") return Response.json({ id: "done-account" });
      return new Response("not found", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({ dataDir: tempDir(), appSecret: "pending-pin-secret-longer-than-thirty-two", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const start1 = await app.inject({ method: "GET", url: "/auth/start" });
    const pendingCookie = start1.headers["set-cookie"]!.split(";")[0]!;
    const state = /const state="([^"]+)"/.exec(start1.body)![1]!;
    const poll = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state, cookie: pendingCookie } });
    expect(poll.statusCode).toBe(200);
    const signedInCookie = poll.headers["set-cookie"]!.split(";")[0]!;
    const start2 = await app.inject({ method: "GET", url: "/auth/start", headers: { cookie: signedInCookie } });
    expect(start2.statusCode).toBe(200);
    expect(pinCreates).toBe(2);
    await app.close();
  });
});
