<div align="center">

<img src="public/paodo-logo.svg" alt="PAODO" width="80" height="80">

# PAODO Workspaces

**The open platform for building your agentic org chart.**

[Website](https://paodo-solution.com/workspaces) ·
[Demo video](https://www.youtube.com/watch?v=fxoLx7u8wSE) ·
[Quick start](#quick-start) ·
[Docs](doc/) ·
[Deploy](deploy/README.md)

</div>

---

Every agent gets a real machine: a filesystem, a terminal, and the tools for the job to carry a unit
of work from start to finish.

Each _workspace_ is an isolated Docker container running its own ReAct loop coding agent. Give it
scripts to run and instructions to follow, then call it through the workspace chat interface or an
external API / MCP. Workspaces can be wired into a graph, so agents discover each other and delegate
tasks. Think of it as multiple instances of VS Code + Claude Code, each in its own sandbox
environment, wired together for collaboration.

![PAODO Workspaces demo: three agents process a week of supplier invoices](doc/images/demo-invoice-run.gif)

## Features

- **Isolated workspaces** — one Docker container per workspace, with its own agent and `AGENTS.md` instructions, running as a restricted non-root user

- **Internet access** — sealed by default: a workspace only reaches the network once you enable it, and can then be restricted to an allowlist of exact domains that the proxy enforces, per workspace

- **ReAct agent** — one bash tool for files, search, code and the web, plus only what a shell cannot do (`apt_install`, history, context compaction, agent calls, drives); streams progress live and is interruptible (press escape to kill the running command)

- **File browser** — view, edit, upload, and download files from the UI, with syntax highlighting

- **HTTP API** — call any workspace's agent externally with a per-workspace API key

- **Workspace MCP** — expose a workspace's skills as MCP tools through a per-workspace, independently revocable access key

- **Scheduled triggers** — run a workspace agent on a recurring schedule

- **Live console** — shell output and file changes stream to the UI in real time

- **Per-workspace secrets** — give each workspace its own third-party API keys; a credential proxy injects the real values into outbound requests so the keys never reach the agent or its container

- **Agent graph** — connect specialist workspaces so one agent can call another through defined, validated skills

- **Shared drives** — connect shared storage to selected workspaces so agents can exchange files and collaborate on the same materials.

- **CLI access** — Access the app directly through console, optimized for coding agents.

## Quick start

To try PAODO: prebuilt images, nothing to build. To change its code, see [Development](#development).

Requires [Docker](https://docs.docker.com/get-docker/) 28 or newer.

```bash
mkdir paodo && cd paodo   # PAODO's own folder: compose.yaml and an optional .env live here
curl -fsSL https://raw.githubusercontent.com/paodo-solution/PAODO-Workspaces/main/docker-compose.quickstart.yml -o compose.yaml
docker compose up -d
```

Open [http://localhost:7373](http://localhost:7373) and add your model provider's API key under the gear icon → **Settings → Provider API keys**.

> No password, listens on `127.0.0.1` only. Don't expose it: to run PAODO on a server, follow the [deploy guide](deploy/README.md).

To update: rerun the `curl` above, then `docker compose pull && docker compose up -d`

## Development

Only want to try PAODO? Use the [Quick start](#quick-start) instead: this section builds everything from source.

To work on PAODO itself, you need Docker and Node.js 24 or newer (`nvm use` reads `.nvmrc`):

```bash
git clone https://github.com/paodo-solution/PAODO-Workspaces.git
cd PAODO-Workspaces
npm install                   # host tooling only: tests, lint, editor
cp .env.example .env          # set USERNAME and PASSWORD, or PAODO_AUTH_MODE=local
npm run dev
```

`npm run dev` builds the images from your working tree and runs the whole stack in Docker, with its own Node 24, so
the app itself does not depend on your local Node. The first run takes a few minutes while it builds the images,
including the workspace sandbox; later runs start in seconds.

Open [http://localhost:3000](http://localhost:3000), sign in with the `USERNAME` and `PASSWORD` from `.env`, and add your provider API key under the gear icon → **Settings → Provider API keys**.

For VPS deployment, see the [deploy guide](deploy/README.md).

## How it works

Each workspace runs in its own Docker sandbox and is accessible via the chat UI, external API,
or MCP server. Agents in connected workspaces and MCP clients can invoke skills
using defined input/output contracts.

![Architectural representation of the main functionality](doc/images/loop.png)

`server.ts` boots a Node.js HTTP server that mounts Next.js plus a WebSocket server on one port, so shell output and file events stream over `/ws` without a separate process. Requests hit Next.js API routes, which run the ReAct loop in [`lib/agent/runner.ts`](lib/agent/runner.ts) and stream events back over SSE.

Every sandboxed tool call runs inside a per-workspace Docker container (`ws_<id>`) as a restricted non-root user, with only that workspace's directory mounted.

For the full architecture, see [`doc/`](doc/).

The agent runs a ReAct loop around one general tool, `execute_command` (bash). Reading, writing and editing
files, searching, fetching web pages and stopping background tasks all go through it. A tool exists only
for what a shell inside the container cannot do:

- **System** — `apt_install` (the one root channel; only with internet access)
- **Session** — `compact_context` · `workspace_history`, which also restores a snapshot (the conversation and the snapshots live outside the container)
- **Agent graph** — `external_agent`, which lists the connected workspaces or calls one of their skills
- **Shared drives** — `drive_terminal` (a separate sandbox with the drive mounted)
- **MCP servers** — `mcp_terminal` (a separate sandbox where a script explores and calls the connected servers' tools)

## Agent graph

Workspaces can call each other. The graph page connects them into a directed acyclic graph; an edge **A → B** lets A's agent invoke B's. Agents find their neighbors with `external_agent` `list` and call them with `external_agent` `call`.

Calls are **contract-first**: each workspace publishes typed _skills_ (`.skills/*.json`), and the platform validates the caller's input and the callee's output against the skill's schema. The callee runs in a fresh, isolated conversation. No graph edge, no call.

## Workspace API access

Enable API access from the workspace panel to generate a key, then:

```bash
curl -X POST http://localhost:<port>/api/workspaces/<id>/agent \
  -H "Authorization: Bearer <api-key>" \
  -d '{"message": "list all files and summarize what this workspace does"}'
```

The response is a Server-Sent Events stream. Each `data:` frame has a `type`:

- `token` / `reasoning` — the answer and the agent's thinking, streamed as they are produced
- `tool_start` / `tool_result` — each tool call with its `args` and output (`id` pairs them)
- `error` — the run failed, with a `code`
- `response` — terminal aggregate: the final answer in one frame, for non-streaming clients (text the agent wrote before a tool call is only in the `token` frames)
- `done` — end of stream, carrying the `conversationId`

Each call starts its own conversation, visible in the workspace UI. To thread calls together
instead, pass the `conversationId` returned in the `X-Conversation-Id` header back in the next
request body. Stop an in-flight run with that id:

```bash
curl -X POST http://localhost:<port>/api/workspaces/<id>/agent/stop \
  -H "Authorization: Bearer <api-key>" \
  -d '{"conversationId": "<id>"}'
```

## Workspace MCP access

Enable MCP access from the workspace panel to mint a bearer secret, then point any MCP client at the
workspace:

```json
{
  "mcpServers": {
    "paodo-<id>": {
      "type": "http",
      "url": "http://localhost:<port>/api/workspaces/<id>/mcp",
      "headers": { "Authorization": "Bearer <mcp-secret>" }
    }
  }
}
```

The client sees the workspace's declared skills and nothing else — no agent tools, no filesystem, no
graph. Each skill's `.skills/*.json` contract becomes the tool's input and output schema, and calls
run through the same validated path the agent network uses. The secret is stored hashed, shown once,
and revoked independently of the API key.

There is no publication step: the endpoint reads `.skills/` fresh on every request, so a skill the
agent adds is immediately callable and one it deletes is gone. Handing out the secret is therefore
the authorization decision — the workspace panel lists the currently exposed tools.

Unlike the chat API, skill calls are one-shot: each runs in a fresh, isolated conversation with no
`conversationId` to continue. Those conversations are still persisted in the workspace UI and
dashboard for auditing.

## Known limitations

- **No automatic compaction** — the agent compacts context on demand via `compact_context`, but never automatically by size.

- **Parallel conversations share files** — two conversations of one agent can run at the same time, which can lead to write-write conflicts.

- **No image reading** — the agent handles images as raw files but can't see their content.

## License

MIT — see [LICENSE](LICENSE).

---

<div align="center">

**[paodo-solution.com/workspaces](https://paodo-solution.com/workspaces)** · Built by [PAODO](https://paodo-solution.com)

</div>
