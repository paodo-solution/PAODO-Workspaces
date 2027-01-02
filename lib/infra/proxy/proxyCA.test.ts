// The proxy secret stops one workspace assuming another's identity. Pins that it is stable and
// workspace-specific, and that verification accepts only the exact value derived from that id.

import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import forge from "node-forge";
import { createHmac } from "crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { ensureCA, deriveProxySecret, verifyProxySecret, signDomainCert } from "./proxyCA";

// ensureCA generates the host-only HMAC key into the CA dir it is given. Point it at a throwaway dir so
// the test never touches real key material.
const CA_DIR = mkdtempSync(path.join(tmpdir(), "proxy-ca-test-"));
beforeAll(() => {
  ensureCA(CA_DIR);
});

describe("proxy secret derivation", () => {
  it("is stable for a given workspace id", () => {
    expect(deriveProxySecret("ws-a")).toBe(deriveProxySecret("ws-a"));
  });

  it("never changes for workspaces, whose containers and proxy may not be updated together", () => {
    const key = readFileSync(path.join(CA_DIR, "proxy-hmac.key"));
    expect(deriveProxySecret("ws-a")).toBe(createHmac("sha256", key).update("ws-a").digest("hex"));
  });

  it("differs between workspaces", () => {
    expect(deriveProxySecret("ws-a")).not.toBe(deriveProxySecret("ws-b"));
  });

  it("is not the workspace id itself (unguessable)", () => {
    expect(deriveProxySecret("ws-a")).not.toContain("ws-a");
    expect(deriveProxySecret("ws-a").length).toBeGreaterThan(32);
  });
});

describe("verifyProxySecret", () => {
  it("accepts the secret derived for the same workspace", () => {
    expect(verifyProxySecret("ws-a", deriveProxySecret("ws-a"))).toBe(true);
  });

  it("rejects another workspace's secret (the spoofing case)", () => {
    expect(verifyProxySecret("ws-a", deriveProxySecret("ws-b"))).toBe(false);
  });

  it("rejects the workspace id used as the secret (old behavior)", () => {
    expect(verifyProxySecret("ws-a", "ws-a")).toBe(false);
    expect(verifyProxySecret("ws-a", "x")).toBe(false);
  });

  it("rejects a missing secret", () => {
    expect(verifyProxySecret("ws-a", undefined)).toBe(false);
    expect(verifyProxySecret("ws-a", "")).toBe(false);
  });
});

describe("strict existing proxy material", () => {
  it("still provisions a completely fresh CA dir", () => {
    const root = mkdtempSync(path.join(tmpdir(), "proxy-ca-fresh-test-"));
    expect(() => ensureCA(root, { strictExisting: true })).not.toThrow();
  });

  it("rejects partial existing CA material instead of silently rotating it", () => {
    const root = mkdtempSync(path.join(tmpdir(), "proxy-ca-partial-test-"));
    const dir = path.join(root, "proxy-ca");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "ca.key"), "partial");
    expect(() => ensureCA(dir, { strictExisting: true })).toThrow(/incomplete/);
  });

  it("rejects a corrupt existing HMAC key", () => {
    const root = mkdtempSync(path.join(tmpdir(), "proxy-hmac-corrupt-test-"));
    const dir = path.join(root, "proxy-ca");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "proxy-hmac.key"), "short");
    expect(() => ensureCA(dir, { strictExisting: true })).toThrow(/HMAC key is corrupt/);
  });
});

describe("domain cert renewal", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const notAfter = (pem: string) => forge.pki.certificateFromPem(pem).validity.notAfter.getTime();
  const DAY = 24 * 60 * 60 * 1000;

  it("reuses the cached cert while it is far from expiry", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = signDomainCert("reuse.example.com").cert;
    vi.setSystemTime(Date.now() + 300 * DAY);
    expect(signDomainCert("reuse.example.com").cert).toBe(first);
  });

  it("re-signs the cert before it expires on a long-running proxy", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = signDomainCert("renew.example.com").cert;
    vi.setSystemTime(notAfter(first) - 10 * DAY);
    const renewed = signDomainCert("renew.example.com").cert;
    expect(renewed).not.toBe(first);
    expect(notAfter(renewed)).toBeGreaterThan(Date.now() + 300 * DAY);
  });
});
