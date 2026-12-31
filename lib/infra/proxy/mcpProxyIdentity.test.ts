import { describe, expect, it } from "vitest";
import { createHmac } from "crypto";
import { mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { mcpProxyCredentials, principalOf } from "./mcpProxyIdentity";
import { ensureCA, verifyProxySecret } from "./proxyCA";

const CA_DIR = mkdtempSync(path.join(tmpdir(), "mcp-identity-test-"));
ensureCA(CA_DIR);

const NOW = 1_000_000;
const ID = "0b9e4a1c-5a53-4a0e-8f43-0a1b2c3d4e5f";
const { username, secret } = mcpProxyCredentials(ID, "172.20.0.0/16", NOW + 1);

describe("an MCP server's proxy identity", () => {
  it("stands for its server from its own network only", () => {
    expect(principalOf(username, "172.20.3.4", NOW)).toBe(`mcp_${ID}`);
    expect(principalOf(username, "::ffff:172.20.3.4", NOW)).toBe(`mcp_${ID}`);
    for (const elsewhere of ["172.21.0.2", "127.0.0.1", "::1", "", undefined]) {
      expect(principalOf(username, elsewhere, NOW)).toBeNull();
    }
  });

  it("expires", () => {
    expect(principalOf(username, "172.20.3.4", NOW + 1)).toBeNull();
  });

  it("is signed whole: another network or a later expiry needs another signature", () => {
    expect(verifyProxySecret(username, secret)).toBe(true);
    expect(verifyProxySecret(username.replace("172.20", "172.21"), secret)).toBe(false);
    expect(verifyProxySecret(`${username}0`, secret)).toBe(false);
  });

  it("is refused by a proxy from before MCP servers, which would not enforce its limits", () => {
    const key = readFileSync(path.join(CA_DIR, "proxy-hmac.key"));
    expect(secret).not.toBe(createHmac("sha256", key).update(username).digest("hex"));
  });

  it("refuses a name that is not a whole identity, and leaves workspace ids alone", () => {
    for (const name of [`mcp_${ID}`, "mcp_", `mcp_${ID}_1.2.3_16_9999999`, `mcp_${ID}_1.2.3.4_33_9999999`]) {
      expect(principalOf(name, "1.2.3.4", NOW)).toBeNull();
    }
    expect(principalOf(ID, "10.0.0.1", NOW)).toBe(ID);
    expect(() => mcpProxyCredentials(ID, "fd00::/64", NOW)).toThrow(/cannot sign/);
  });
});
