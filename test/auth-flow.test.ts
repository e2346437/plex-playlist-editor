import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildApp } from "../src/server.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string { const dir = mkdtempSync(join(tmpdir(), "plex-editor-test-")); dirs.push(dir); return dir; }

describe("normal Plex PIN sign-in", () => {
  it("creates a PIN, returns Plex's auth URL, signs the device JWT, polls and stores only the token encrypted", async () => {
    const calls: Array<{ url: URL; init?: RequestInit }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input)); calls.push({ url, init });
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 718, code: "SYNTHETIC-CODE" });
      if (url.pathname === "/api/v2/pins/718") return Response.json({ authToken: "synthetic-account-token" });
      return new Response("not found", { status: 404 });
    };
    const dataDir = tempDir();
    const app = buildApp({ dataDir, appSecret: "synthetic-secret-longer-than-32-characters", clientsBaseUrl: "http://clients.mock", fetcher });
    const start = await app.inject({ method: "GET", url: "/auth/start" });
    expect(start.statusCode).toBe(200);
    expect(start.body).toContain("https://app.plex.tv/auth#?clientID=plex-playlist-editor-v1&amp;code=SYNTHETIC-CODE");
    const state = /const state="([^"]+)"/.exec(start.body)?.[1];
    expect(state).toBeTruthy();
    const poll = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state! } });
    expect(poll.statusCode).toBe(200);
    expect(poll.headers["set-cookie"]).toContain("HttpOnly; Secure; SameSite=Lax");
    expect(calls[1]?.url.pathname).toBe("/api/v2/pins/718");
    const jwt = calls[1]?.url.searchParams.get("deviceJWT");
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
