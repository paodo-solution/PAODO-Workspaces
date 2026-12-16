// Rows modelled on a real workspace container's `ps` (tini as PID 1, `docker exec` entries with ppid 0).
import { describe, it, expect } from "vitest";
import { AGENT_UID, detachedGroups, parsePs } from "./detachedProcesses";

const BASE = `
    1     0     1  1000 Ss       600 /sbin/docker-init -- sleep infinity
    7     1     7  1000 S        600 sleep infinity
  523     0   523  1000 Rs         0 ps -ww -eo pid=,ppid=,pgid=,uid=,stat=,etimes=,args=
`;

const find = (listing: string, minAgeSec = 5, skipPgids?: Set<number>) =>
  detachedGroups(parsePs(BASE + listing), { uid: AGENT_UID, minAgeSec, skipPgids });

describe("parsePs", () => {
  it("reads every column and keeps the full command line", () => {
    expect(parsePs("  177   175     8  1000 S          10 python3 -m http.server 8765 --bind 0.0.0.0\n")).toEqual([
      {
        pid: 177,
        ppid: 175,
        pgid: 8,
        uid: 1000,
        stat: "S",
        etimes: 10,
        args: "python3 -m http.server 8765 --bind 0.0.0.0",
      },
    ]);
  });

  it("skips lines that are not ps rows", () => {
    expect(parsePs("garbage\n\n--paodo-ps--\n")).toEqual([]);
  });
});

describe("detachedGroups", () => {
  it("counts nothing in a container with only tini, its sleep and the scan", () => {
    expect(find("")).toEqual([]);
  });

  it("adopts a server left behind with `&` once its command ended, named by the program and not its shell", () => {
    const groups = find(`
  175     1     8  1000 S         40 bash -c cd /tmp && nohup python3 -m http.server 8765 >/tmp/s.log 2>&1 & sleep 0.2
  177   175     8  1000 S         40 python3 -m http.server 8765
`);
    expect(groups).toEqual([{ pgid: 8, command: "python3 -m http.server 8765", ageSec: 40 }]);
  });

  it("counts a server and its workers once", () => {
    const groups = find(`
  300     1   300  1000 Sl        90 node server.js
  301   300   300  1000 Sl        89 node worker.js
  302   300   300  1000 Sl        89 node worker.js
`);
    expect(groups).toEqual([{ pgid: 300, command: "node server.js", ageSec: 90 }]);
  });

  it("adopts a program that detached itself into its own group (pg_ctl, setsid)", () => {
    const groups = find(`
  345     1   345  1000 Ss        80 /usr/lib/postgresql/16/bin/postgres -D /workspace/pgdata
  346   345   345  1000 Ss        80 postgres: checkpointer
  350     1   350  1000 Ss        20 sleep 600
`);
    expect(groups).toEqual([
      { pgid: 345, command: "/usr/lib/postgresql/16/bin/postgres -D /workspace/pgdata", ageSec: 80 },
      { pgid: 350, command: "sleep 600", ageSec: 20 },
    ]);
  });

  it("ignores a foreground command still running, children included", () => {
    expect(
      find(`
  347     0   347  1000 Ss        30 setsid --wait /bin/bash -c echo $$ > /tmp/paodo-exec-x.pid; exec "$0" "$@" bash -c npm test
  353   347   353  1000 Ss        30 bash -c npm test
  521   353   353  1000 S         29 node jest
`),
    ).toEqual([]);
  });

  it("waits for a command to end before adopting a process it detached but that shares its group", () => {
    const listing = `
  521     1   353  1000 S         29 python3 server.py
`;
    const stillRunning = `
  347     0   347  1000 Ss        30 setsid --wait /bin/bash -c launcher bash -c (python3 server.py &); sleep 60
  353   347   353  1000 Ss        30 bash -c (python3 server.py &); sleep 60
`;
    expect(find(listing + stillRunning)).toEqual([]);
    expect(find(listing)).toEqual([{ pgid: 353, command: "python3 server.py", ageSec: 29 }]);
  });

  it("ignores root and nobody, zombies, and groups younger than the minimum age", () => {
    expect(
      find(`
  390     0   390     0 Ss        50 sleep 50
  400     1   400     0 S         50 apt-get install -y jq
  410     1   410 65534 S        500 tinyproxy -c /etc/paodo-relay/tinyproxy.conf
  420     1   420  1000 Z         60 [python3] <defunct>
  430     1   430  1000 S          2 python3 just_started.py
`),
    ).toEqual([]);
  });

  it("keeps an agent's own `sleep infinity` started later than the container", () => {
    expect(find(`  500     1   500  1000 S         30 sleep infinity\n`)).toEqual([
      { pgid: 500, command: "sleep infinity", ageSec: 30 },
    ]);
  });

  it("leaves out groups already tracked by a pidfile", () => {
    expect(find(`  600     1   600  1000 S         30 npm run dev\n`, 5, new Set([600]))).toEqual([]);
  });

  it("truncates a very long command line", () => {
    const [group] = find(`  700     1   700  1000 S         30 python3 ${"x".repeat(400)}\n`);
    expect(group.command).toHaveLength(200);
  });
});
