// Turns versioning data and raw diffs into the agent's compact text. Pins overview vs detail mode, paging, the
// path and sha guards, diff boilerplate stripping, and the restore ack the runner acts on.

import { describe, it, expect } from "vitest";
import { WorkspaceHistoryTool } from "./workspaceHistory";
import type { IWorkspaceVersioning, VersionStat } from "../../infra/interfaces";

const ID = "ws-1";
const DIR = "/tmp/ws";

// Minimal fake: only versionStats/versionDiff are exercised; the rest throw if touched.
function fakeVersioning(over: Partial<IWorkspaceVersioning>): IWorkspaceVersioning {
  const notUsed = () => {
    throw new Error("not used");
  };
  return {
    initRepo: notUsed,
    commitBaseline: notUsed,
    commitResult: notUsed,
    history: notUsed,
    diff: notUsed,
    restore: notUsed,
    deleteRepo: notUsed,
    isGitAvailable: notUsed as IWorkspaceVersioning["isGitAvailable"],
    versionStats: notUsed as IWorkspaceVersioning["versionStats"],
    versionDiff: notUsed as IWorkspaceVersioning["versionDiff"],
    head: notUsed as IWorkspaceVersioning["head"],
    ...over,
  };
}

function tool(over: Partial<IWorkspaceVersioning>): WorkspaceHistoryTool {
  return new WorkspaceHistoryTool(ID, DIR, fakeVersioning(over));
}

describe("WorkspaceHistoryTool — overview (no sha)", () => {
  const versions: VersionStat[] = [
    {
      sha: "deadbee",
      age: "2 hours ago",
      subject: "run 2 (user prompt): edits",
      files: [{ path: "src/a.ts", add: 10, del: 4 }],
      totalAdd: 10,
      totalDel: 4,
      current: true,
    },
    {
      sha: "abad1de",
      age: "3 hours ago",
      subject: "run 1 (user prompt): init",
      files: [{ path: "logo.png", add: -1, del: -1 }],
      totalAdd: 0,
      totalDel: 0,
    },
  ];

  it("renders one block per version with numeric churn, binary marker, and the (current) tag on the sha", async () => {
    const out = await tool({ versionStats: async () => versions }).invoke({});
    expect(out).toBe(
      // (current) rides on the sha of the snapshot the work-tree is on, not the newest by default.
      "deadbee (current)  2 hours ago  1 file +10/-4  run 2 (user prompt): edits\n" +
        "  src/a.ts  +10/-4\n\n" +
        // Binary files contribute 0 to the header totals; only the per-file line marks "binary".
        "abad1de  3 hours ago  1 file +0/-0  run 1 (user prompt): init\n" +
        "  logo.png  binary",
    );
  });

  it("caps the file list at 6 and notes the remainder", async () => {
    const files = Array.from({ length: 9 }, (_, i) => ({ path: `f${i}.ts`, add: 1, del: 0 }));
    const big: VersionStat[] = [{ sha: "s", age: "now", subject: "many", files, totalAdd: 9, totalDel: 0 }];
    const out = await tool({ versionStats: async () => big }).invoke({});
    expect(out).toContain("9 files +9/-0");
    expect(out.match(/^ {2}f\d\.ts/gm)).toHaveLength(6);
    expect(out).toContain("…+3 more files");
  });

  it("lists all snapshots by default and reports empty history", async () => {
    let seen: number | undefined = -1;
    const t = tool({
      versionStats: async (_id, _dir, n) => {
        seen = n;
        return [];
      },
    });
    expect(await t.invoke({})).toBe("No snapshots yet.");
    expect(seen).toBeUndefined();
  });

  const many: VersionStat[] = Array.from({ length: 25 }, (_, i) => ({
    sha: `abc${String(i).padStart(4, "0")}`,
    age: `${i} hours ago`,
    subject: `run ${25 - i}`,
    files: [],
    totalAdd: 0,
    totalDel: 0,
  }));

  it("shows the newest 20 and names the offset of the next page", async () => {
    const out = await tool({ versionStats: async () => many }).invoke({});
    expect(out).toContain("abc0000");
    expect(out).toContain("abc0019");
    expect(out).not.toContain("abc0020");
    expect(out).toContain("… 5 older snapshots: offset 20");
  });

  it("pages the list with offset, without a footer on the last page", async () => {
    const out = await tool({ versionStats: async () => many }).invoke({ offset: 20 });
    expect(out).not.toContain("abc0019");
    expect(out).toContain("abc0020");
    expect(out).toContain("abc0024");
    expect(out).not.toContain("older snapshot");
  });

  it("reports an offset past the end of the list", async () => {
    const out = await tool({ versionStats: async () => many }).invoke({ offset: 30 });
    expect(out).toBe("No snapshots at offset 30: there are 25.");
  });

  it("filters the overview to a path and drops versions that don't touch it", async () => {
    const out = await tool({ versionStats: async () => versions }).invoke({ path: "src" });
    expect(out).toContain("deadbee");
    expect(out).toContain("src/a.ts");
    expect(out).not.toContain("abad1de"); // only touched logo.png
  });

  it("rejects a path outside the workspace", async () => {
    const out = await tool({ versionStats: async () => versions }).invoke({ path: "../etc" });
    expect(out).toBe("Error: path is outside the workspace");
  });
});

describe("WorkspaceHistoryTool — detail (sha given)", () => {
  const rawDiff =
    "commit deadbee\n" +
    "Author: x\n\n" +
    "diff --git a/README.md b/README.md\n" +
    "index aabf31d..a26fd3b 100644\n" +
    "--- a/README.md\n" +
    "+++ b/README.md\n" +
    "@@ -98,7 +98,7 @@\n" +
    "-old line\n" +
    "+new line\n";

  it("strips git boilerplate but keeps @@ hunks and +/- lines", async () => {
    let opts: unknown;
    const t = tool({
      versionDiff: async (_i, _d, _s, o) => {
        opts = o;
        return rawDiff;
      },
    });
    const out = await t.invoke({ sha: "deadbee" });
    expect(out).toContain("README.md");
    expect(out).toContain("@@ -98,7 +98,7 @@");
    expect(out).toContain("-old line");
    expect(out).toContain("+new line");
    expect(out).not.toContain("diff --git");
    expect(out).not.toContain("index aabf31d");
    expect(out).not.toContain("--- a/README.md");
    expect(opts).toEqual({ path: undefined });
  });

  it("forwards path scope to the service", async () => {
    let opts: unknown;
    const t = tool({
      versionDiff: async (_i, _d, _s, o) => {
        opts = o;
        return rawDiff;
      },
    });
    await t.invoke({ sha: "deadbee", path: "README.md" });
    expect(opts).toEqual({ path: "README.md" });
  });

  it("rejects a non-hex sha before calling the service", async () => {
    let called = false;
    const t = tool({
      versionDiff: async () => {
        called = true;
        return "";
      },
    });
    const out = await t.invoke({ sha: "not a sha!" });
    expect(out).toContain("invalid sha");
    expect(called).toBe(false);
  });

  it("reports an empty diff gracefully", async () => {
    const t = tool({ versionDiff: async () => "" });
    expect(await t.invoke({ sha: "deadbee" })).toContain("No changes in this snapshot");
  });

  // A diff with 6 stripped content lines (1 file header + @@ + 4 +/- lines) for paging assertions.
  const longDiff = "diff --git a/f.ts b/f.ts\n" + "@@ -1,4 +1,4 @@\n" + "-a\n+b\n-c\n+d\n";

  // 452 stripped lines (file header, @@, 450 additions): more than one 400-line page.
  const hugeDiff =
    "diff --git a/f.ts b/f.ts\n@@ -0,0 +1,450 @@\n" + Array.from({ length: 450 }, (_, i) => `+l${i}`).join("\n");

  it("quantifies truncation: footer reports the visible range and total line count", async () => {
    const out = await tool({ versionDiff: async () => hugeDiff }).invoke({ sha: "deadbee" });
    expect(out).toContain("f.ts");
    expect(out).toContain("+l397");
    expect(out).not.toContain("+l398");
    expect(out).toContain("showing lines 1-400 of 452. Page with offset, or narrow with path.");
  });

  it("pages with offset: a later window reports its own range", async () => {
    const out = await tool({ versionDiff: async () => hugeDiff }).invoke({ sha: "deadbee", offset: 400 });
    expect(out).toContain("+l398");
    expect(out).toContain("+l449");
    expect(out).toContain("showing lines 401-452 of 452");
    expect(out).not.toContain("f.ts"); // line 1 is before the window
  });

  it("omits the footer when the whole diff fits", async () => {
    const t = tool({ versionDiff: async () => longDiff });
    const out = await t.invoke({ sha: "deadbee" }); // default limit 400 > 6 lines
    expect(out).not.toContain("showing lines");
    expect(out).toContain("+d");
  });
});

describe("WorkspaceHistoryTool — restore (sha + restore)", () => {
  // Signal only: the ack is what the runner's handler checks before restoring (runner.test.ts).
  const noVersioning = () => tool({});

  it("acks a restore to the given snapshot without touching the versioning service", async () => {
    const out = await noVersioning().invoke({ sha: "deadbee", restore: true });
    expect(out).toContain("deadbee");
    expect(out).toContain("Files only");
  });

  it("refuses a restore without a sha", async () => {
    expect(await noVersioning().invoke({ restore: true })).toBe("Error: restore needs a sha from the list.");
  });

  it("refuses a restore scoped to a path, since it rolls back every file", async () => {
    const out = await noVersioning().invoke({ sha: "deadbee", restore: true, path: "src" });
    expect(out).toContain("takes no path");
  });

  it("rejects a non-hex sha before signalling a restore", async () => {
    expect(await noVersioning().invoke({ sha: "not a sha!", restore: true })).toContain("invalid sha");
  });
});
