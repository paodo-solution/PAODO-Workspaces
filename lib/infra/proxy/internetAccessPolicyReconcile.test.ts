// This file mirrors the registry for the sidecar, and a missing entry reads as ENABLED, so a lost or stale
// mirror fails OPEN while the UI says off. reconcile makes the mirror derived, not precious.

import { describe, it, expect, vi, afterAll } from "vitest";
import fs from "fs";

const { ROOT } = vi.hoisted(() => {
  const os = require("os");
  const fs = require("fs");
  const path = require("path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "internet-access-reconcile-test-"));
  process.env.PAODO_PROXY_CA_ROOT = root;
  return { ROOT: root };
});

import {
  reconcileInternetAccessPolicy,
  setInternetAccessPolicy,
  isInternetAccessEnabled,
  allowedDomainsFor,
  checkAccess,
  INTERNET_ACCESS_POLICY_FILE,
} from "./internetAccessPolicy";

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const onDisk = () => JSON.parse(fs.readFileSync(INTERNET_ACCESS_POLICY_FILE, "utf-8"));

describe("reconcileInternetAccessPolicy", () => {
  it("rebuilds a mirror that was lost with the proxy-ca volume", () => {
    fs.rmSync(INTERNET_ACCESS_POLICY_FILE, { force: true });
    reconcileInternetAccessPolicy([
      { id: "ws-off", internetAccess: false },
      { id: "ws-on", internetAccess: true },
    ]);
    expect(isInternetAccessEnabled("ws-off")).toBe(false);
    expect(onDisk()).toEqual({ "ws-off": false });
  });

  it("restores an entry a stale mirror is missing — the drift that fails open", () => {
    fs.writeFileSync(INTERNET_ACCESS_POLICY_FILE, JSON.stringify({ "ws-known-off": false }));
    reconcileInternetAccessPolicy([
      { id: "ws-known-off", internetAccess: false },
      { id: "ws-newly-off", internetAccess: false },
    ]);
    expect(isInternetAccessEnabled("ws-newly-off")).toBe(false);
    expect(onDisk()).toEqual({ "ws-known-off": false, "ws-newly-off": false });
  });

  it("keeps an MCP server's settings, and blocks one with no entry", () => {
    const open = { restricted: false, domains: [] };
    reconcileInternetAccessPolicy([
      { id: "mcp_open", internetAccess: true, domainAllowlist: open },
      { id: "mcp_one", internetAccess: true, domainAllowlist: { restricted: true, domains: ["api.x.com"] } },
      { id: "mcp_off", internetAccess: false, domainAllowlist: open },
      { id: "mcp_unset" },
    ]);
    expect(onDisk()).toEqual({ mcp_open: true, mcp_one: ["api.x.com"] });
    expect(checkAccess("mcp_open", "any.com")).toBe("allowed");
    expect(checkAccess("mcp_one", "api.x.com")).toBe("allowed");
    expect(checkAccess("mcp_one", "any.com")).toBe("domain_not_allowed");
    for (const id of ["mcp_off", "mcp_unset", "mcp_unknown"]) expect(checkAccess(id, "any.com")).toBe("internet_off");
  });

  it("stays sparse: a workspace with no explicit false gets no entry", () => {
    reconcileInternetAccessPolicy([{ id: "ws-default" }, { id: "ws-explicit-on", internetAccess: true }]);
    expect(onDisk()).toEqual({});
    expect(isInternetAccessEnabled("ws-default")).toBe(true);
  });

  it("drops an entry for a workspace the registry no longer has", () => {
    setInternetAccessPolicy("ws-deleted-while-down", false);
    reconcileInternetAccessPolicy([{ id: "ws-kept", internetAccess: false }]);
    expect(onDisk()).toEqual({ "ws-kept": false });
    expect(isInternetAccessEnabled("ws-deleted-while-down")).toBe(true);
  });

  it("rebuilds restricted workspaces' hosts, and corrects a stale list", () => {
    fs.writeFileSync(INTERNET_ACCESS_POLICY_FILE, JSON.stringify({ "ws-restricted": ["old.example.com"] }));
    reconcileInternetAccessPolicy([
      { id: "ws-restricted", domainAllowlist: { restricted: true, domains: ["api.vercel.com"] } },
      { id: "ws-kept", domainAllowlist: { restricted: false, domains: ["api.vercel.com"] } },
      { id: "ws-off", internetAccess: false, domainAllowlist: { restricted: true, domains: ["api.vercel.com"] } },
    ]);
    expect(onDisk()).toEqual({ "ws-restricted": ["api.vercel.com"], "ws-off": false });
    expect(allowedDomainsFor("ws-restricted")).toEqual(["api.vercel.com"]);
  });

  it("throws when the rebuilt policy cannot be persisted, so startup can refuse to serve", () => {
    const blocker = INTERNET_ACCESS_POLICY_FILE + ".tmp";
    fs.mkdirSync(blocker, { recursive: true });
    try {
      expect(() => reconcileInternetAccessPolicy([{ id: "ws-any", internetAccess: false }])).toThrow();
    } finally {
      fs.rmSync(blocker, { recursive: true, force: true });
    }
  });
});
