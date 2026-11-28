import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/server.js";
import { MockPlexServer } from "./mock-plex.js";

const dirs: string[] = [], mocks: MockPlexServer[] = [];
afterEach(async () => { for (const mock of mocks.splice(0)) await mock.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("profile picker", () => {
  it("renders profiles and requires CSRF plus a listed ID before switching", async () => {
    const mock = await MockPlexServer.start(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v2/pins" && init?.method === "POST") return Response.json({ id: 8, code: "SYNTH-CODE" });
      if (url.pathname === "/api/v2/pins/8") return Response.json({ authToken: "account-token" });
      if (url.pathname === "/api/v2/user") return Response.json({ id: "account" });
      if (url.pathname === "/api/v2/home/users") return Response.json({ users: [{ id: 1, uuid: "synthetic-uuid-1", title: "Family & <Friends>", protected: false }] });
      if (url.pathname === "/api/v2/home/users/synthetic-uuid-1/switch") return Response.json({ authToken: "profile-token" }, { status: 201 });
      if (url.pathname === "/identity") return Response.json({ MediaContainer: { machineIdentifier: "synthetic-machine" } });
      if (url.pathname === "/api/v2/resources") return Response.json([{ name: "Synthetic PMS", clientIdentifier: "synthetic-machine", provides: "server", accessToken: "server-token" }]);
      return new Response("missing", { status: 404 });
    });
    mocks.push(mock);
    const dataDir = mkdtempSync(join(tmpdir(), "profile-picker-")); dirs.push(dataDir);
    const app = buildApp({ dataDir, appSecret: "profile-picker-test-secret-is-long-enough", clientsBaseUrl: mock.url, plexTvBaseUrl: mock.url, fetcher: fetch });
    const started = await app.inject({ url: "/auth/start" });
    const cookie = started.headers["set-cookie"]!.split(";")[0]!, state = /const state="([^"]+)"/.exec(started.body)![1]!;
    const polled = await app.inject({ method: "POST", url: `/auth/poll/${state}`, headers: { cookie, "x-csrf-token": state } });
    expect(polled.statusCode).toBe(200);
    expect(started.body).toContain("location.href='/profiles'");
    const accountCookie = polled.headers["set-cookie"]!.split(";")[0]!;
    const page = await app.inject({ url: "/profiles", headers: { cookie: accountCookie } });
    expect(page.body).toContain("Family &amp; &lt;Friends&gt;");
    expect(page.body).not.toContain("<Friends>");
    expect(page.body).toContain('value="1"');
    const csrf = /const csrf="([^"]+)"/.exec(page.body)![1]!;
    const root = await app.inject({ url: "/", headers: { cookie: accountCookie } });
    expect(root.statusCode).toBe(302);
    expect(root.headers.location).toBe("/profiles");
    const badCsrf = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie: accountCookie, "x-csrf-token": "wrong" }, payload: { userId: "1" } });
    expect(badCsrf.statusCode).toBe(403);
    const unknown = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie: accountCookie, "x-csrf-token": csrf }, payload: { userId: "unknown" } });
    expect(unknown.statusCode).toBe(404);
    const selected = await app.inject({ method: "POST", url: "/profiles/select", headers: { cookie: accountCookie, "x-csrf-token": csrf }, payload: { userId: "1" } });
    expect(selected.statusCode).toBe(302);
    await app.close();
  });
});
