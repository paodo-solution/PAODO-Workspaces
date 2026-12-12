# ADR — Shared drives across workspaces

Status: Accepted

## Context

Each workspace is an isolated container, and agent-to-agent calls carry text, not files. Agents in a pipeline had nowhere to pass files to each other, so users copied outputs by hand. We need a shared file space that does not weaken container isolation.

## Decision

**A drive is host storage, never mounted into a workspace container.** It lives in `<root>/.drives/<driveId>/`, keyed by UUID so a rename never moves files. Its registry and connections are stored apart from the agent-call graph.

**A connection is the access grant.** A workspace reaches only the drives connected to it. Access is per drive: read-only for agents unless the drive is `writable`. The UI, API and CLI always write, through the workspace file layer.

**Agents use one tool, `drive_terminal`.** It is registered only when a drive is connected and runs one shell command in a throwaway container, with no network and the drive at `/drive`. The mode decides what the cage mounts, and the kernel enforces each `readonly`:

| Mode                | Drive                     | Workspace at `/workspace` | Use                                |
| ------------------- | ------------------------- | ------------------------- | ---------------------------------- |
| `explore` (default) | read-only unless writable | not mounted               | look, search, edit in place        |
| `pull`              | read-only                 | writable                  | copy or extract into the workspace |
| `push`              | read-only unless writable | read-only                 | copy results onto the drive        |

No link can be created on a drive, so one cannot lead another agent's cage elsewhere. Agents hand each other a drive id and a path, not file contents.

**A drive is a plain filesystem.** Newest write wins, with no locking and no history. The app compares the drive before and after each `push` and lists what it overwrote or deleted, so an overwrite is never silent.

## Consequences

- Workspace isolation holds: a cage sees one drive and, in `pull` or `push`, only the caller's own workspace.
- Drives are plain directories: easy to inspect, browse in the UI and back up.
- Local copies use workspace disk and can go stale; the prompt asks agents to clean them up, nothing enforces it.
- Agents can overwrite each other's work for good. `push` reports it (without saying who), `explore` does not.
- Scoping is per drive: any connected workspace can read all of it and, if writable, change all of it.
- The JSON registry assumes a single app instance (`adr-single-instance-in-process-state`).

## Alternatives considered

- **Host-side `drive_ls`, `drive_read`, `drive_delete`** (v1): file-by-file exploration.
- **Host-side `drive_download`, `drive_upload`** (v2): copies went through the app's memory, a file at a time, with no partial extraction.
- **One long-lived cage per drive**: shared state between calls, and a lifecycle to manage.
- **Bind-mounting drives into workspace containers**: recreate containers on every connect, and a shared host path across sandboxes.
- **File contents in agent messages**: fills the context, no binaries, lost after the call.
- **Object storage (S3)**: not needed on a single VPS.
- **Git history on drives**: would add rollback, at a commit per push. Deferred to its own project.

## Notes

- PRD: `doc/prd/accepted/prd-shared-drives.md`. Security details: `doc/security_notes.md`. Limits: `lib/infra/limits.ts`.
- Code: `lib/drives/`, `lib/agent/tools/driveTerminal.ts`, `lib/infra/docker/driveSandbox.ts`.
- Related: `adr-container-per-workspace-sandbox`, `adr-upload-folder-file-architecture`, `adr-backup-set-restic-offsite`.
