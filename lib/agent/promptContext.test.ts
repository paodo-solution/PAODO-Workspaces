// buildWorkspacePromptInputs gathers AGENTS.md and the drives block for every system prompt; pins each
// present/absent combination.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import type { Drive } from "@/lib/drives/store";
import type { BackgroundTask } from "@/lib/infra/docker/backgroundTaskManager";
import { MAX_AGENTS_MD_BYTES } from "@/lib/infra/limits";
import { AGENTS_MD_TEMPLATE } from "@/lib/infra/workspace/scaffold";

// Only the lookup is mocked, so the test owns which drives are connected; the line format and the access
// check are the real ones (store.test.ts pins them).
const getDrivesForWorkspace = vi.fn<(workspaceId: string) => Drive[]>();
vi.mock("@/lib/drives/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/drives/store")>()),
  getDrivesForWorkspace: (id: string) => getDrivesForWorkspace(id),
}));

const listSecretMeta = vi.fn();
vi.mock("../infra/security/workspaceSecretStore", () => ({
  listSecretMeta: (id: string) => listSecretMeta(id),
}));

// Controls the workspace's internetAccess flag that buildSecretsInfo (and buildNetworkInfo) read —
// mocked so tests don't depend on the real on-disk workspace registry.
const getWorkspace = vi.fn();
const listBackground = vi.fn((): BackgroundTask[] => []);
vi.mock("../infra/services", () => ({
  getStore: () => ({ getWorkspace: (id: string) => getWorkspace(id) }),
  getContainers: () => ({ listBackground: () => listBackground() }),
}));

import { buildWorkspacePromptInputs } from "./promptContext";

function drive(name: string, description?: string, id = `${name}-id`, writable?: boolean): Drive {
  return { id, name, description, writable, createdAt: "2026-01-01T00:00:00Z" };
}

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "promptctx-"));
  getDrivesForWorkspace.mockReset();
  getDrivesForWorkspace.mockReturnValue([]);
  listSecretMeta.mockReset();
  listSecretMeta.mockReturnValue([]);
  getWorkspace.mockReset();
  getWorkspace.mockReturnValue(undefined); // no workspace record at all → internetAccess fails closed to false
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("buildWorkspacePromptInputs", () => {
  it("returns trimmed AGENTS.md content when the file exists", () => {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "\n  # House rules\nBe nice.\n  ");
    const { agentsContent } = buildWorkspacePromptInputs("ws1", dir);
    expect(agentsContent).toBe("# House rules\nBe nice.");
  });

  it("leaves out an AGENTS.md that still holds the new-workspace placeholder", () => {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), AGENTS_MD_TEMPLATE);
    expect(buildWorkspacePromptInputs("ws1", dir).agentsContent).toBeUndefined();
    fs.writeFileSync(path.join(dir, "AGENTS.md"), AGENTS_MD_TEMPLATE + "- Answer in French.\n");
    expect(buildWorkspacePromptInputs("ws1", dir).agentsContent).toContain("Answer in French.");
  });

  it("leaves agentsContent undefined when AGENTS.md is missing", () => {
    const { agentsContent } = buildWorkspacePromptInputs("ws1", dir);
    expect(agentsContent).toBeUndefined();
  });

  it("does not follow an AGENTS.md symlink that leads outside the workspace", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "promptctx-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "notes.txt"), "canary-outside-7c1e");
      fs.symlinkSync(path.join(outside, "notes.txt"), path.join(dir, "AGENTS.md"));
      const inputs = buildWorkspacePromptInputs("ws1", dir);
      expect(inputs.agentsContent).toBeUndefined();
      expect(JSON.stringify(inputs)).not.toContain("canary-outside-7c1e");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does not follow an AGENTS.md symlink even when its target is inside the workspace", () => {
    fs.writeFileSync(path.join(dir, "instructions.md"), "# Linked rules");
    fs.symlinkSync("instructions.md", path.join(dir, "AGENTS.md"));
    expect(buildWorkspacePromptInputs("ws1", dir).agentsContent).toBeUndefined();
  });

  it("leaves agentsContent undefined when AGENTS.md is a directory", () => {
    fs.mkdirSync(path.join(dir, "AGENTS.md"));
    expect(buildWorkspacePromptInputs("ws1", dir).agentsContent).toBeUndefined();
  });

  it("leaves agentsContent undefined, without blocking, when AGENTS.md is a FIFO", () => {
    execFileSync("mkfifo", [path.join(dir, "AGENTS.md")]);
    expect(buildWorkspacePromptInputs("ws1", dir).agentsContent).toBeUndefined();
  });

  it("reads an AGENTS.md just under the size cap in full", () => {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "a".repeat(MAX_AGENTS_MD_BYTES - 1));
    expect(buildWorkspacePromptInputs("ws1", dir).agentsContent).toHaveLength(MAX_AGENTS_MD_BYTES - 1);
  });

  it.each([MAX_AGENTS_MD_BYTES, 1024 ** 3])("leaves agentsContent undefined when AGENTS.md is %i bytes", (size) => {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "");
    fs.truncateSync(path.join(dir, "AGENTS.md"), size);
    expect(buildWorkspacePromptInputs("ws1", dir).agentsContent).toBeUndefined();
  });

  it("leaves drivesInfo undefined when no drives are connected", () => {
    const { drivesInfo } = buildWorkspacePromptInputs("ws1", dir);
    expect(drivesInfo).toBeUndefined();
  });

  it("builds a drives block listing each connected drive with its access", () => {
    getDrivesForWorkspace.mockReturnValue([drive("shared", "team files"), drive("scratch")]);
    const { drivesInfo } = buildWorkspacePromptInputs("ws1", dir);
    expect(getDrivesForWorkspace).toHaveBeenCalledWith("ws1");
    expect(drivesInfo).toContain("# Connected drives");
    expect(drivesInfo).toContain("- shared (id: shared-id, read-only) — team files");
    expect(drivesInfo).toContain("- scratch (id: scratch-id, read-only)"); // no description → no em dash
    expect(drivesInfo).not.toContain("scratch-id, read-only) —");
    expect(drivesInfo).toContain("drive_terminal");
    expect(drivesInfo).toContain("pass the drive id and the path, not the content");
  });

  // drive_terminal's own description explains the modes; the block only says which drive allows what.
  it("leaves the modes to drive_terminal and gives each drive's access on its line", () => {
    getDrivesForWorkspace.mockReturnValue([drive("shared"), drive("out", undefined, "out-id", true)]);
    const mixed = buildWorkspacePromptInputs("ws1", dir).drivesInfo;
    expect(mixed).toContain("- shared (id: shared-id, read-only)");
    expect(mixed).toContain("- out (id: out-id, writable)");
    expect(mixed).not.toMatch(/explore|pull|push/);
  });

  it("gives the agent only the count of background processes, the one the app's badge shows", () => {
    expect(buildWorkspacePromptInputs("ws1", dir).backgroundTasksInfo).toBeUndefined();

    listBackground.mockReturnValueOnce([
      { taskId: "t1", pgid: 77, logFile: "/tmp/paodo-tasks/t1.output", command: "npm run dev", startedAt: 0 },
    ]);
    expect(buildWorkspacePromptInputs("ws1", dir).backgroundTasksInfo).toBe(
      "1 background process is running in this workspace.",
    );

    listBackground.mockReturnValueOnce([
      { taskId: "t1", pgid: 77, command: "npm run dev", startedAt: 0 },
      { taskId: "pg-90", pgid: 90, command: "python3 -m http.server 8765", startedAt: 0 },
    ]);
    const { backgroundTasksInfo } = buildWorkspacePromptInputs("ws1", dir);
    expect(backgroundTasksInfo).toBe("2 background processes are running in this workspace.");
    expect(backgroundTasksInfo).not.toContain("npm run dev");
  });

  it("gathers AGENTS.md and drives independently in one call", () => {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "rules");
    getDrivesForWorkspace.mockReturnValue([drive("d1")]);
    const inputs = buildWorkspacePromptInputs("ws1", dir);
    expect(inputs.agentsContent).toBe("rules");
    expect(inputs.drivesInfo).toContain("- d1");
  });

  it("lists each secret's allowed hosts and proxy-compatible usage guidance", () => {
    getWorkspace.mockReturnValue({ internetAccess: true });
    listSecretMeta.mockReturnValue([{ name: "VERCEL_TOKEN", domains: ["api.vercel.com"], createdAt: "2026-01-01" }]);
    const { secretsInfo } = buildWorkspacePromptInputs("ws1", dir);
    expect(secretsInfo).toContain("VERCEL_TOKEN → api.vercel.com");
    expect(secretsInfo).toContain("don't print them");
    expect(secretsInfo).toContain("honour the proxy variables");
    expect(secretsInfo).toContain("call the HTTPS API instead");
  });

  it("omits secretsInfo entirely when internet access is off, even with secrets configured", () => {
    getWorkspace.mockReturnValue({ internetAccess: false });
    listSecretMeta.mockReturnValue([{ name: "VERCEL_TOKEN", domains: ["api.vercel.com"], createdAt: "2026-01-01" }]);
    const { secretsInfo } = buildWorkspacePromptInputs("ws1", dir);
    expect(secretsInfo).toBeUndefined();
  });

  it("documents secrets again once internet access is back on", () => {
    getWorkspace.mockReturnValue({ internetAccess: true });
    listSecretMeta.mockReturnValue([{ name: "VERCEL_TOKEN", domains: ["api.vercel.com"], createdAt: "2026-01-01" }]);
    const { secretsInfo } = buildWorkspacePromptInputs("ws1", dir);
    expect(secretsInfo).toContain("VERCEL_TOKEN → api.vercel.com");
  });

  describe("domain allowlist", () => {
    const restricted = (domains: string[]) => ({
      internetAccess: true,
      domainAllowlist: { restricted: true, domains },
    });

    it("lists the allowed hosts, how they match, and that only the user can open another", () => {
      getWorkspace.mockReturnValue(restricted(["api.vercel.com", "registry.npmjs.org"]));
      const { networkInfo } = buildWorkspacePromptInputs("ws1", dir);
      expect(networkInfo).toContain("Internet access: restricted to these exact hosts");
      expect(networkInfo).toContain("- api.vercel.com\n- registry.npmjs.org");
      expect(networkInfo).toContain("a subdomain or redirect target needs its own entry");
      expect(networkInfo).toContain("proxy 403 only the user can lift");
    });

    it("tells the agent every host is refused while the list is empty", () => {
      getWorkspace.mockReturnValue(restricted([]));
      const { networkInfo } = buildWorkspacePromptInputs("ws1", dir);
      expect(networkInfo).toBe(
        "Internet access: restricted, with no host allowed yet: every request gets a proxy 403 only the user can lift.",
      );
    });

    it("keeps the open-internet text while a kept list isn't restricted", () => {
      getWorkspace.mockReturnValue({
        internetAccess: true,
        domainAllowlist: { restricted: false, domains: ["a.com"] },
      });
      const { networkInfo } = buildWorkspacePromptInputs("ws1", dir);
      expect(networkInfo).toBe("Internet access: on.");
    });

    it("keeps the disabled text when internet is off, whatever the allowlist says", () => {
      getWorkspace.mockReturnValue({ ...restricted(["api.vercel.com"]), internetAccess: false });
      expect(buildWorkspacePromptInputs("ws1", dir).networkInfo).toBe(
        "Internet access: off. The owner can turn it back on in the workspace settings.",
      );
    });

    it("marks a secret whose host the allowlist omits", () => {
      getWorkspace.mockReturnValue(restricted(["api.vercel.com"]));
      listSecretMeta.mockReturnValue([
        { name: "VERCEL_TOKEN", domains: ["api.vercel.com"], createdAt: "2026-01-01" },
        { name: "OPENAI_KEY", domains: ["api.openai.com"], createdAt: "2026-01-01" },
      ]);
      const { secretsInfo } = buildWorkspacePromptInputs("ws1", dir);
      expect(secretsInfo).toContain("- VERCEL_TOKEN → api.vercel.com\n");
      expect(secretsInfo).toContain("- OPENAI_KEY → api.openai.com (blocked: api.openai.com not allowed)");
    });
  });
});
