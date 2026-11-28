import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/server.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("GET /healthz", () => {
  it("returns 200 with { status: 'ok' }", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "plex-editor-test-")); dirs.push(dataDir);
    const app = buildApp({ dataDir, appSecret: "synthetic-secret-longer-than-32-characters" });
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
    await app.close();
  });
});
