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

describe("managed profile switch", () => {
  it.each([
    { id: "no-pin-profile", hasPassword: "0", pin: undefined },
    { id: "pin-profile", hasPassword: "1", pin: "SYNTHETIC-PIN-4812" },
  ])("lists profiles and switches to $id, sending a PIN only when required", async ({ id, hasPassword, pin }) => {
    const suppliedPin = pin ?? "UNEXPECTED-SYNTHETIC-PIN";
    const dir = temp(), requests: URL[] = [];
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input)); requests.push(url);
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 13, code: "SYNTH-CODE" });
      if (url.pathname === "/api/v2/pins/13") return Response.json({ authToken: "synthetic-account" });
      if (url.pathname === "/api/v2/user") return Response.json({ id: "account" });
      if (url.pathname === "/api/home/users") return new Response(`<MediaContainer><User id="${id}" title="Synthetic" hasPassword="${hasPassword}"/></MediaContainer>`);
      if (url.pathname.endsWith(`/api/home/users/${id}/switch`)) return new Response(`<user authenticationToken="synthetic-profile-token-${id}"/>`, { status: 201 });
      if (url.pathname === "/playlists") return new Response("<MediaContainer/>");
      return new Response("missing", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({ dataDir: dir, appSecret: "profile-test-secret-over-32-characters-long", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: fetch });
    const session = await accountSession(app);
    const profiles = await app.inject({ method: "GET", url: "/profiles", headers: { cookie: session.cookie } });
    expect(profiles.body).toContain(`value="${id}"`);
    expect(profiles.body).toContain("Synthetic");
    const switched = await app.inject({
      method: "POST", url: "/profiles/select",
      headers: { cookie: session.cookie, "x-csrf-token": session.csrf, "content-type": "application/json" },
      payload: { userId: id, pin: suppliedPin },
    });
    expect(switched.statusCode).toBe(302);
    const switchCall = requests.find((url) => url.pathname.endsWith(`/api/home/users/${id}/switch`))!;
    expect(switchCall.searchParams.has("pin")).toBe(Boolean(pin));
    if (pin) expect(switchCall.searchParams.get("pin")).toBe(pin);
    await app.close();
    const db = new DatabaseSync(join(dir, "sessions.sqlite"));
    const rows = db.prepare("SELECT profile, token FROM sessions").all() as Array<{ profile: string; token: string }>;
    const profileToken = rows.find((row) => row.profile === id)!.token;
    expect(profileToken).not.toContain(`synthetic-profile-token-${id}`);
    expect(profileToken).not.toContain(suppliedPin);
    expect(readFileSync(join(dir, "sessions.sqlite")).toString()).not.toContain(suppliedPin);
    db.close();
  });
});
