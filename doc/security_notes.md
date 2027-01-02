# Security Notes

## Threat model

This is a single-user, self-hosted app whose deployment should keep
administration, authenticated browser ingress, and the optional programmatic
gateway separate. Remaining threats:

- **Agent prompt injection** — a malicious page or file the agent fetches could instruct it to exfiltrate data or reach internal network services
- **Container escape / Docker daemon compromise** — workspace containers share the host kernel, so a kernel exploit from inside one is a host compromise; and an attacker who compromises the app container can still create containers through the socket proxy, which is enough to get root on the VPS
- **Supply chain** — a compromised dependency introduced via a PR or dependency update
- **Edge or credential misconfiguration** — an incorrect ingress policy, Caddy route, or leaked Bearer credential could expose more capability than intended

---

## Defense in depth

**Access**

- The app listener is bound to `127.0.0.1:<PORT>` on the host; the selected UI ingress publishes it without opening that port to the internet
- The UI ingress may add an outer identity layer; the origin still authenticates every request itself, with Basic Auth (`PAODO_AUTH_MODE=basic`) or by verifying the identity provider's signed JWT against its JWKS, issuer and audience (`PAODO_AUTH_MODE=iap`)
- SSH should use a private or tightly restricted administration path
- The DNS-direct Caddy gateway exposes only exact method/path combinations for authenticated programmatic API and Workspace MCP access; every other route returns `404`
- Each workspace container gets its own `--internal` bridge network, as does each MCP server with internet access — no traffic between workspaces, and the credproxy sidecar is the only egress path. Its gateway mode is `isolated` (`lib/infra/docker/sealedNetwork.ts`), so it cannot reach services listening on the host either; a network made without it is rebuilt at its next use
- Workspace container ports are not published to the host, so a local process cannot become a browser-facing app through the workspace

**Host**

- Unattended OS security upgrades — security packages install automatically; kernel patches require a manual reboot to take effect

**Process isolation**

- Each workspace runs in a dedicated Docker container — agents isolated from each other and the host filesystem, but sharing the host kernel
- The agent runs as non-root `dev` (uid 1000) with no `sudo`; root in the container is reserved for commands the app issues itself (`apt_install` with validated package names, reinstalling saved .deb files, relay start, CA install, ownership repair)
- Workspace containers drop all capabilities except the six those root commands need (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `SETGID`, `SETUID`); the non-root agent holds none of them
- App container runs as non-root user `node`
- Docker socket proxy (Tecnativa) — app accesses Docker through a restricted proxy, not the raw socket; only `CONTAINERS`, `IMAGES`, `NETWORKS`, `BUILD`, `INFO` and `EXEC` are enabled, with `POST` for write methods
- `cap_drop: ALL` + `no-new-privileges:true` on the app container
- `no-new-privileges:true` on every workspace container — setuid/setgid binaries cannot escalate privileges
- Shared drives are read-only for agents unless the drive is marked writable; the UI, API and CLI always write. `drive_terminal` runs each command in a throwaway container with that drive at `/drive` (`readonly` on the mount, so the kernel enforces it, not the app), `--network none`, a read-only root, uid 1000, no capabilities, `no-new-privileges` and a seccomp profile that refuses `link`, `linkat`, `symlink` and `symlinkat`. The caller's workspace is mounted at `/workspace` only in `pull` (writable, drive read-only) and `push` (read-only); nothing else of the host is
- An MCP server's code (`run.ts`) runs in a throwaway container with the same isolation (`lib/infra/docker/cage.ts`), never in the app or in a workspace. It sees its own folder at `/server`, read-only, and nothing else: no network, no key, no other server, no workspace. The app checks arguments and answers against `tools.json` itself, since that code could write anything on the stream; a caller gets the tool's error message, never the container's output or the server's paths
- A script that uses MCP servers runs in a container apart from theirs: it sees `/workspace` and its own throwaway copy of the tools' definitions, never a server's files. Its `mcp call` is a message on the container's stdout, with no network opened. The script can forge such messages, so the app takes the workspace's identity from the run, never from the message, and checks the graph's link, the tool, the arguments and the answer at every call

**Container limits**

- Memory cap on the PAODO app container (`APP_MEMORY_LIMIT`); on a full CPU it has priority over the other containers (`cpu_shares`), with an optional cap (`APP_CPUS`)
- Memory/CPU caps per workspace container (`CONTAINER_MEMORY`, `CONTAINER_CPUS`)
- Process/thread cap per workspace container (`CONTAINER_PIDS_LIMIT`, default 512) — a fork bomb exhausts only its own container, never the host's PIDs
- `pids_limit` on the app and credential-proxy containers as well
- MCP server containers: 256MB, 0.5 CPU, 128 processes, 64MB `/tmp`, 60s per tool call, 1MB per answer; at most three per script allowed at once (24 by default), a call waiting up to 30s for a free one. A call over its time stops the whole container. Orphans are removed at boot
- MCP terminal containers (a script that uses MCP servers): 256MB, 0.5 CPU, 128 processes, 64MB `/tmp`, 5 minutes and 500 `mcp` commands per script (help included), killed past 32MB of answers it has not read; at most `MAX_CONCURRENT_SCRIPTS` (default 8) at once, `drive_terminal` included and counted apart from the servers they call, a script waiting up to 2 min for a place. Refused or killed once under 1GB of disk is free, as `/workspace` is writable. Orphans are removed at boot
- `drive_terminal` containers: 256MB, 0.5 CPU, 128 processes, 64MB `/tmp` (a command that fills it is told so, not that the disk is full), 60s per command; a call stopped or overdue kills its `docker run` client at once, so a cage Docker has not started never starts, then removes the cage by name before its slot is freed; on a writable drive, refused or killed once under 1GB of disk is free, like `execute_command` (`lib/infra/limits.ts`); shares the `MAX_CONCURRENT_SCRIPTS` places and their 2 min wait. Orphans left by an app crash are removed at boot
- Containers auto-stop after a 2 min idle window once no run is active and no background task is live

**Execution capacity**

- One instance-wide ceiling (`MAX_CONCURRENT_AGENT_RUNS`, default 10) covers chat, API,
  scheduled, MCP, and nested agent-to-agent runs
- A run above the ceiling waits its turn, up to 2 min, then is refused with `CAPACITY_REACHED`. At most 50
  wait at once, since each holds its conversation in the app's memory; the next is refused immediately
- Under 1GB of free memory on the server no new run or script starts, except the first of each, so
  containers cannot push the host into killing processes
- Structured start, completion, refusal, and applied-limit events make the active load and selected
  guardrail profile visible in the existing Docker log stream

**App-side memory ceilings**

The container limits above bound the workspace, not memory held in the app, and an unbounded append
in the app takes the whole instance down: past V8's ~536M character limit, appending to a string
throws `RangeError` inside a stream handler, a callback Node invokes directly, so no `.catch()` sees
it. It reaches the process-level `uncaughtException` guard, which exits, taking every workspace,
socket and in-flight run with it. So every path that accumulates bytes in the app has a ceiling, and
the agent's tools keep bulk data out of the app altogether: its commands run in the workspace
container, and drive transfers copy inside the `drive_terminal` cage, so no file passes through the
app.

The app container also has a Docker memory wall (`APP_MEMORY_LIMIT`). The path-specific ceilings are
still required: they refuse or truncate one operation cleanly, while reaching the Docker wall can
kill and restart the entire control plane. The wall limits the blast radius to the PAODO deployment;
it is not the normal flow-control mechanism.

None of these is an env knob, deliberately. Unlike `CONTAINER_MEMORY`, none depends on the host:
every PAODO instance runs the same kinds of workloads, so each of these has one right answer and an
operator asked to pick would have nothing to base the choice on. A knob nobody has cause to turn is
surface area, not flexibility — one bad value breaks things quietly.

Every one of these numbers lives in `lib/infra/limits.ts`, with the reasoning for the value beside
it; the mechanism that enforces it stays at the call site. They are together because the question
that matters is a whole-system one, _does every accumulating path have a bound?_, and no single file
can answer it.

- Command output (`execute_command`): 30KB inline; the rest streams to a file in the container that
  the agent is given the path to — 20MB per file, 5 kept per container (`containerManager.ts`)
- Every docker and git subprocess: 8MB, one shared ceiling in `lib/infra/spawnCapture.ts`, so no
  spawner can keep an unbounded append of its own
- Live console sockets: 2MB buffered, 30s pinned (`wsHub.ts`) — `ws.send()` never blocks, so a tab
  that stopped reading queues its bytes in the app's heap, once per tab; past the ceiling messages
  are dropped (and reported to that tab) rather than queued
- Drive commands (`drive_terminal`): 30KB of stdout and 2KB of stderr held, the rest counted and
  reported, so `cat` on a large file costs the app nothing. The command runs in its own container, not
  in the app, and Docker's log driver is off so its output never lands in the daemon's log either
- Drive transfers (`pull`, `push`): copied inside the cage, so nothing passes through the app. No
  per-file cap: the disk reserve bounds them, and a cage stopped by it says its last file may be incomplete
- Every one of these reports when it cut something. A silently truncated result is the failure mode
  these ceilings introduce, and it is the one that makes an agent act on a false picture

**Filesystem**

- The agent can plant symlinks in its workspace, and the app shares its uid, so the app never follows one. Every host-side file operation on a workspace or drive (file panel, uploads, the upload sweeper, ZIP and tar transfers, moves) goes through `lib/files/rootedFs.ts`, which opens each directory on the path with `O_NOFOLLOW` and reaches the next one through that descriptor (`/proc/self/fd`), so swapping a component for a link mid-operation cannot redirect it. A link is refused or skipped wherever it points, inside the workspace included; deleting a link removes the link. The overwrite check after a `push` only lists the drive, with `find -P` where find has `-printf` (the app's image) and a `rootedFs.ts` walk elsewhere: it never follows a link nor opens a file. A walk holds one descriptor per level, so nothing is opened more than 100 directories deep. This guarantee is Linux-only: on macOS dev a link is still refused, but a swap can race
- No link can be created on a drive: the cage's seccomp profile refuses the syscalls, so a link left on a drive cannot lead another agent's cage, or the app, elsewhere. Cage mounts are volume subpaths named by app-made ids only, because Docker follows links inside a subpath
- `AGENTS.md` and `.skills/*.json` are read as regular files only, checked on the opened descriptor
- The file watcher does not follow symlinks
- The agent works on files through its shell, inside the container as `dev`: it can reach nothing that user cannot. `workspace_history` rejects paths outside `/workspace` lexically

**Agent**

- SSRF protection in the credential proxy (`lib/infra/proxy/destinationGuard.ts`): DNS-resolved IP validation blocks private, loopback, CGNAT, cloud-metadata, and IPv6 local ranges (including IPv4-mapped forms) before any request is made. All container egress, including the agent's `curl`, goes through it
- Agent-to-agent calls require an explicit graph edge

**Auth**

- The configured UI authenticator (Basic, IAP, or local) covers browser UI routes and WebSocket upgrades after any outer ingress policy
- Timing-safe comparison (`crypto.timingSafeEqual`) for username and password
- Brute-force lockout: 5 failures / 60 s → 429 + `Retry-After`; counter resets on success
- Per-workspace Bearer tokens protect Agent API and MCP routes

**Rate limiting**

- In-memory token buckets per minute (`lib/infra/security/rateLimit.ts`): 600 global per client on every `/api` request, then 300 control-plane reads, 120 writes, 30 destructive operations, and 30 UI agent runs
- Public agent API: 60 per IP and 20 per workspace; Workspace MCP: 120 per IP and 60 per workspace
- Uploads skip the global bucket and burst to 3,000 (one request per file), then refill at 50/s

**Browser**

- Security headers: `X-Content-Type-Options`, `X-Frame-Options: DENY`, CSP, `Referrer-Policy`, `Permissions-Policy`
- No workspace-generated HTML is rendered by the app; web applications must be deployed before they are used in a browser
- CSRF guard: state-changing requests to `/api/*` are rejected when `Sec-Fetch-Site` is cross-site (`isCsrf` in `lib/infra/security/httpAuth.ts`, applied by `lib/infra/server/requestGate.ts`). Non-browser clients without `Sec-Fetch-Site` (for example, the Bearer-authenticated agent API) remain supported

**Operational**

- Explicit audit events (auth failures, rate-limit trips, credential lifecycle changes, and MCP servers created, deleted, linked to a workspace or given internet access) are logged with an `audit: true` tag, alongside operational logs on container stdout. Docker's `json-file` driver stores, bounds, and rotates them in managed files on the host; they do not survive container replacement.
- Server refuses to start without a valid `PAODO_AUTH_MODE` and that mode's credentials — `USERNAME`/`PASSWORD` for `basic`, the `PAODO_IAP_*` settings for `iap`. The one mode without a credential, `local` (quick start), admits only loopback and the Docker gateway, and refuses to start when a public hostname is configured. Authentication never depends on `NODE_ENV`, so switching a container to debug logging cannot open a route.
