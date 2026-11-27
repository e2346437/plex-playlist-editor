import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/server.js";
import { MockPlexServer } from "./mock-plex.js";

const dirs: string[] = [];
const mocks: MockPlexServer[] = [];
afterEach(async () => {
  for (const mock of mocks.splice(0)) await mock.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("server-rendered mutation forms", () => {
  it("includes the per-session CSRF token and routes every mutation through the tokenized request helper", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plex-ui-test-"));
    dirs.push(dir);
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 91, code: "UI-SYNTH-CODE" });
      if (url.pathname === "/api/v2/pins/91") return Response.json({ authToken: "UI-SYNTH-TOKEN" });
      if (url.pathname === "/api/v2/user") return Response.json({ id: "ui-account" });
      if (url.pathname === "/api/home/users") return new Response('<MediaContainer><User id="ui-profile" title="UI Profile" hasPassword="0"/></MediaContainer>');
      if (url.pathname.endsWith("/ui-profile/switch")) return new Response('<user authenticationToken="ui-profile-token"/>', { status: 201 });
      if (url.pathname === "/playlists") return new Response("<MediaContainer/>");
      return new Response("missing", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({
      dataDir: dir, appSecret: "ui-test-secret-longer-than-thirty-two-characters",
      clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: fetch,
    });
    const start = await app.inject({ method: "GET", url: "/auth/start" });
    const pendingCookie = start.headers["set-cookie"]!.split(";")[0]!;
    const state = /const state="([^"]+)"/.exec(start.body)![1]!;
    const signIn = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state, cookie: pendingCookie } });
    const cookie = signIn.headers["set-cookie"]!.split(";")[0]!;
    const profilePage = await app.inject({ method: "GET", url: "/profiles", headers: { cookie } });
    const csrf = /const csrf="([^"]+)"/.exec(profilePage.body)![1]!;
    const selected = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, payload: { userId: "ui-profile" } });
    expect(selected.statusCode).toBe(302);
    const page = await app.inject({ method: "GET", url: "/", headers: { cookie: selected.headers["set-cookie"]!.split(";")[0]! } });

    const pageCsrf = /const csrf="([^"]+)"/.exec(page.body)![1]!;
    expect(page.body).toContain(`const csrf="${pageCsrf}"`);
    expect(page.body).toContain("'x-csrf-token':csrf");
    for (const form of ["#create", "#switch", "#add", "#remove", "#reorder"]) expect(page.body).toContain(`document.querySelector('${form}')`);
    expect(page.body).toContain("document.querySelectorAll('[data-id]')");
    expect(page.body).toContain("send('/playlists','POST'");
    expect(page.body).toContain("'/tracks','POST'");
    expect(page.body).toContain("'/tracks?itemId='");
    expect(page.body).toContain("'/reorder','POST'");
    expect(page.body).toContain("option.textContent=u.title");
    await app.close();
  });
});

describe("unauthenticated visitors", () => {
  it("redirects GET / to /auth/start without a session and to /profiles before profile selection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plex-ui-test-"));
    dirs.push(dir);
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 91, code: "UI-SYNTH-CODE" });
      if (url.pathname === "/api/v2/pins/91") return Response.json({ authToken: "UI-SYNTH-TOKEN" });
      if (url.pathname === "/api/v2/user") return Response.json({ id: "ui-account" });
      return new Response("missing", { status: 404 });
    });
    mocks.push(mock);
    const app = buildApp({
      dataDir: dir, appSecret: "ui-test-secret-longer-than-thirty-two-characters",
      clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, plexBaseUrl: mock.url, fetcher: fetch,
    });
    const anon = await app.inject({ method: "GET", url: "/" });
    expect(anon.statusCode).toBe(302);
    expect(anon.headers.location).toBe("/auth/start");
    const start = await app.inject({ method: "GET", url: "/auth/start" });
    const pendingCookie = start.headers["set-cookie"]!.split(";")[0]!;
    const state = /const state="([^"]+)"/.exec(start.body)![1]!;
    const signIn = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { "x-csrf-token": state, cookie: pendingCookie } });
    const cookie = signIn.headers["set-cookie"]!.split(";")[0]!;
    const authed = await app.inject({ method: "GET", url: "/", headers: { cookie } });
    expect(authed.statusCode).toBe(302);
    expect(authed.headers.location).toBe("/profiles");
    await app.close();
  });
});
