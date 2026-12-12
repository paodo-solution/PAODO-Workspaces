// Which drive tools the model is shown, from the connected drives' access. drive_upload stays callable
// when unbound, so a call repeated from earlier in a conversation is told why it is refused.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Drive } from "@/lib/drives/store";
import type { AgentConfig } from "./interfaces";
import type { IContainerManager, IWorkspaceStore, IWorkspaceVersioning } from "../infra/interfaces";

const drives = vi.hoisted(() => ({ list: [] as Drive[] }));
vi.mock("@/lib/drives/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/drives/store")>()),
  getDrivesForWorkspace: () => drives.list,
  resolveDriveDir: (_ws: string, ref: string) => {
    const drive = drives.list.find((d) => d.name === ref);
    return drive ? { drive, dir: "/nowhere" } : null;
  },
}));
// The bound list is what the model sees; bindTools hands it straight back so the test can read it.
vi.mock("./buildModel", () => ({
  buildModel: () => ({ bindTools: (tools: { name: string }[]) => tools }),
  defaultModelSelection: () => ({ provider: "anthropic", model: "m", reasoningEffort: "low" }),
}));

import { buildTools } from "./buildTools";

const deps = {
  containers: {} as IContainerManager,
  store: { getWorkspace: () => undefined } as unknown as IWorkspaceStore,
  versioning: {} as IWorkspaceVersioning,
  driveSandbox: { run: vi.fn() },
};
const config = { internetAccess: false } as AgentConfig;
const drive = (name: string, writable?: boolean): Drive => ({
  id: `${name}-id`,
  name,
  writable,
  createdAt: "2026-01-01",
});

function build() {
  const { modelWithTools, toolMap } = buildTools("ws1", "/tmp/ws1", config, deps);
  const bound = (modelWithTools as unknown as { name: string }[])
    .map((t) => t.name)
    .filter((n) => n.startsWith("drive_"));
  return { bound, toolMap };
}

beforeEach(() => {
  drives.list = [];
});

describe("drive tools", () => {
  it("are absent without a connected drive", () => {
    const { bound, toolMap } = build();
    expect(bound).toEqual([]);
    expect(toolMap.drive_upload).toBeUndefined();
  });

  it("show drive_upload only when a connected drive is writable", () => {
    drives.list = [drive("docs")];
    expect(build().bound).toEqual(["drive_terminal", "drive_download"]);
    drives.list = [drive("docs"), drive("out", true)];
    expect(build().bound).toEqual(["drive_terminal", "drive_download", "drive_upload"]);
  });

  it("answer a drive_upload repeated on a read-only drive with why, not 'unknown tool'", async () => {
    drives.list = [drive("docs")];
    const upload = build().toolMap.drive_upload as unknown as { invoke(args: object): Promise<unknown> };
    const result = await upload.invoke({ source_path: "a.txt", drive_name: "docs" });
    expect(result).toBe('Error: drive "docs" is read-only for agents; nothing was uploaded.');
  });
});
