// Finds the programs left running in a workspace container from one `ps` listing, however the agent detached
// them (`&`, nohup, setsid, a daemon): one entry per detached process tree, so the UI and the agent agree.

/** The columns the scan asks `ps -eo` for, in the order parsePs reads them. */
export const PS_COLUMNS = "pid=,ppid=,pgid=,uid=,stat=,etimes=,args=";

/** The agent's user (`dev`); root (apt_install) and nobody (the egress relay) are the platform's. */
export const AGENT_UID = 1000;

export interface PsRow {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  stat: string;
  etimes: number;
  args: string;
}

/** A detached process tree, named by its oldest non-shell member and dated by its oldest member. */
export interface DetachedGroup {
  /** Every process group in the tree: a `setsid` inside it starts a new one. */
  pgids: number[];
  command: string;
  ageSec: number;
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s(.*)$/;
const SHELLS = new Set(["bash", "sh", "dash", "zsh", "ash"]);
const MAX_COMMAND_CHARS = 200;

export function parsePs(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split("\n")) {
    const m = ROW.exec(line);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      uid: Number(m[4]),
      stat: m[5],
      etimes: Number(m[6]),
      args: m[7].trim(),
    });
  }
  return rows;
}

function program(args: string): string {
  return (args.split(/\s/, 1)[0] ?? "").split("/").pop() ?? "";
}

// A tree is rooted at a process tini adopted (ppid 1), not at a live `docker exec` (ppid 0). A tree sharing a
// group with a command still in progress doesn't count until that command ends.
export function detachedGroups(rows: PsRow[], opts: { uid: number; minAgeSec: number }): DetachedGroup[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const init = byPid.get(1);
  const rootOf = (row: PsRow): number | undefined => {
    const seen = new Set<number>();
    for (let cur: PsRow | undefined = row; cur && !seen.has(cur.pid); cur = byPid.get(cur.ppid)) {
      seen.add(cur.pid);
      if (cur.ppid === 1) return cur.pid;
      if (cur.ppid === 0) return undefined;
    }
    return undefined;
  };
  // The container's own `sleep infinity`, started by tini with the container.
  const isKeepAlive = (row: PsRow) =>
    row.ppid === 1 && row.args === "sleep infinity" && init !== undefined && init.etimes - row.etimes <= 2;

  const trees = new Map<number, PsRow[]>();
  const attached = new Set<number>();
  for (const row of rows) {
    if (row.pid === 1 || row.uid !== opts.uid || row.stat.startsWith("Z") || isKeepAlive(row)) continue;
    const root = rootOf(row);
    if (root === undefined) {
      attached.add(row.pgid);
      continue;
    }
    const members = trees.get(root);
    if (members) members.push(row);
    else trees.set(root, [row]);
  }

  const found: DetachedGroup[] = [];
  for (const members of trees.values()) {
    const pgids = [...new Set(members.map((r) => r.pgid))].sort((a, b) => a - b);
    if (pgids.some((g) => attached.has(g))) continue;
    const oldestFirst = [...members].sort((a, b) => b.etimes - a.etimes || a.pid - b.pid);
    const ageSec = oldestFirst[0].etimes;
    if (ageSec < opts.minAgeSec) continue;
    const named = oldestFirst.find((r) => !SHELLS.has(program(r.args))) ?? oldestFirst[0];
    found.push({ pgids, command: named.args.slice(0, MAX_COMMAND_CHARS), ageSec });
  }
  return found.sort((a, b) => b.ageSec - a.ageSec || a.pgids[0] - b.pgids[0]);
}
