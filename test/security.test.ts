import { describe, expect, it } from "vitest";
import { decryptToken, encryptToken } from "../src/server.js";

describe("encrypted Plex tokens", () => {
  it("round-trips with the application secret", () => {
    const encrypted = encryptToken("synthetic-token", "a sufficiently long synthetic application secret");
    expect(encrypted).not.toContain("synthetic-token");
    expect(decryptToken(encrypted, "a sufficiently long synthetic application secret")).toBe("synthetic-token");
  });

  it("rejects a wrong key", () => {
    const encrypted = encryptToken("synthetic-token", "a sufficiently long synthetic application secret");
    expect(() => decryptToken(encrypted, "a different sufficiently long secret")).toThrow();
  });
});
