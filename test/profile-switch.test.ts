import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/server.js";
import { MockPlexServer } from "./mock-plex.js";

const directories: string[] = [];
const mocks: MockPlexServer[] = [];
afterEach(async () => { for (const mock of mocks.splice(0)) await mock.close(); for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function temp(): string { const dir = mkdtempSync(join(tmpdir(), "plex-profile-test-")); directories.push(dir); return dir; }

const ACCOUNT_TOKEN = "synthetic-account";
type Seen = { url: URL; method: string; headers: Headers; body: string };

async function accountSession(app: ReturnType<typeof buildApp>): Promise<{ cookie: string; csrf: string }> {
  const started = await app.inject({ method: "GET", url: "/auth/start" });
  const pendingCookie = started.headers["set-cookie"]!.split(";")[0]!;
  const state = /const state="([^"]+)"/.exec(started.body)![1]!;
  const signedIn = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state, cookie: pendingCookie } });
  const cookie = signedIn.headers["set-cookie"]!.split(";")[0]!;
  const page = await app.inject({ method: "GET", url: "/profiles", headers: { cookie } });
  const csrf = /const csrf="([^"]+)"/.exec(page.body)![1]!;
  return { cookie, csrf };
}

async function fixture(profile: { id: number; uuid: string; protected: boolean }, switchResponse: () => Response, users?: unknown) {
  const dir = temp(), seen: Seen[] = [];
  const mock = await MockPlexServer.start(async (input, init) => {
    const url = new URL(String(input));
    seen.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: String(init?.body ?? "") });
    if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 13, code: "SYNTH-CODE" });
    if (url.pathname === "/api/v2/pins/13") return Response.json({ authToken: ACCOUNT_TOKEN });
    if (url.pathname === "/api/v2/user") return Response.json({ id: "account" });
    if (url.pathname === "/api/v2/home/users") return Response.json(users ?? { users: [{ ...profile, title: "Synthetic" }] });
    if (url.pathname === `/api/v2/home/users/${profile.uuid}/switch`) return switchResponse();
    if (url.pathname === "/identity") return Response.json({ MediaContainer: { machineIdentifier: "synthetic-machine" } });
    if (url.pathname === "/api/v2/resources") return Response.json([{ name: "Synthetic PMS", clientIdentifier: "synthetic-machine", provides: "server", accessToken: "synthetic-server-token" }]);
    if (url.pathname === "/playlists") return new Response("<MediaContainer/>");
    return new Response("missing", { status: 404 });
  });
  mocks.push(mock);
  const app = buildApp({ dataDir: dir, appSecret: "profile-test-secret-over-32-characters-long", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: fetch });
  return { app, dir, seen };
}

function select(app: ReturnType<typeof buildApp>, s: { cookie: string; csrf: string }, payload: { userId: string; pin?: string }) {
  return app.inject({ method: "POST", url: "/profiles/select", headers: { cookie: s.cookie, "x-csrf-token": s.csrf, "content-type": "application/json" }, payload });
}

describe("managed profile switch (v2 Home API)", () => {
  it.each([
    { id: 41, uuid: "synthetic-uuid-open", protected: false, pin: undefined },
    { id: 42, uuid: "synthetic-uuid-locked", protected: true, pin: "SYNTHETIC-PIN-4812" },
  ])("switches to $uuid by uuid, sending a PIN only when protected and only in the form body", async ({ id, uuid, protected: isProtected, pin }) => {
    const suppliedPin = pin ?? "UNEXPECTED-SYNTHETIC-PIN";
    const { app, dir, seen } = await fixture({ id, uuid, protected: isProtected }, () => Response.json({ authToken: `synthetic-profile-token-${id}` }, { status: 201 }));
    const session = await accountSession(app);
    const profiles = await app.inject({ method: "GET", url: "/profiles", headers: { cookie: session.cookie } });
    expect(profiles.body).toContain(`value="${id}"`);
    expect(profiles.body).toContain(isProtected ? "Synthetic (PIN protected)" : "Synthetic</option>");

    const switched = await select(app, session, { userId: String(id), pin: suppliedPin });
    expect(switched.statusCode).toBe(302);
    const call = seen.find((r) => r.url.pathname.endsWith("/switch"))!;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe(`/api/v2/home/users/${uuid}/switch`);
    expect(call.url.search).toBe("");
    expect(call.url.toString()).not.toContain(suppliedPin);
    expect(call.headers.get("x-plex-token")).toBe(ACCOUNT_TOKEN);
    expect(call.headers.get("x-plex-client-identifier")).toMatch(/^plex-playlist-editor-[0-9a-f-]{36}$/);
    expect(call.headers.get("x-plex-product")).toBe("Plex Playlist Editor");
    expect(call.headers.get("accept")).toBe("application/json");
    if (pin) {
      expect(call.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
      expect(call.body).toBe(`pin=${pin}`);
    } else {
      expect(call.body).toBe("");
      expect(seen.some((r) => r.body.includes(suppliedPin))).toBe(false);
    }
    await app.close();

    const db = new DatabaseSync(join(dir, "sessions.sqlite"));
    const rows = db.prepare("SELECT profile, token FROM sessions").all() as Array<{ profile: string; token: string }>;
    const profileToken = rows.find((row) => row.profile === String(id))!.token;
    expect(profileToken).not.toContain(`synthetic-profile-token-${id}`);
    expect(profileToken).not.toContain(suppliedPin);
    expect(readFileSync(join(dir, "sessions.sqlite")).toString()).not.toContain(suppliedPin);
    db.close();
  });

  it("answers 403 with a PIN message when Plex rejects the PIN", async () => {
    const { app, seen } = await fixture({ id: 43, uuid: "synthetic-uuid-wrong", protected: true }, () => new Response("synthetic unauthorized", { status: 401 }));
    const session = await accountSession(app);
    const res = await select(app, session, { userId: "43", pin: "WRONG-SYNTHETIC-PIN" });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "That profile PIN was not accepted." });
    expect(res.body).not.toContain("WRONG-SYNTHETIC-PIN");
    expect(seen.some((r) => r.url.pathname.endsWith("/switch"))).toBe(true);
    await app.close();
  });

  it("does not send a request for a protected profile when no PIN is supplied", async () => {
    const { app, seen } = await fixture({ id: 44, uuid: "synthetic-uuid-nopin", protected: true }, () => Response.json({ authToken: "x" }));
    const session = await accountSession(app);
    const res = await select(app, session, { userId: "44" });
    expect(res.statusCode).toBe(400);
    expect(seen.some((r) => r.url.pathname.endsWith("/switch"))).toBe(false);
    await app.close();
  });

  it("keeps the 502 message when Plex returns no profile token", async () => {
    const { app } = await fixture({ id: 45, uuid: "synthetic-uuid-notoken", protected: false }, () => Response.json({}));
    const session = await accountSession(app);
    const res = await select(app, session, { userId: "45" });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "Plex did not return a profile token" });
    await app.close();
  });

  it("accepts a bare array, the authenticationToken fallback and a username fallback for the title", async () => {
    const bare = [{ id: 46, uuid: "synthetic-uuid-bare", username: "bare-user", protected: false }, { id: 47, title: "no uuid" }];
    const { app, seen } = await fixture({ id: 46, uuid: "synthetic-uuid-bare", protected: false }, () => Response.json({ authenticationToken: "synthetic-legacy-name" }), bare);
    const session = await accountSession(app);
    const page = await app.inject({ method: "GET", url: "/profiles", headers: { cookie: session.cookie } });
    expect(page.body).toContain("bare-user");
    expect(page.body).not.toContain('value="47"');
    const res = await select(app, session, { userId: "46" });
    expect(res.statusCode).toBe(302);
    expect(seen.some((r) => r.url.pathname === "/api/home/users" || r.url.pathname.startsWith("/api/home/users/"))).toBe(false);
    await app.close();
  });
});
