# PRD — Shared Drives

**Status:** Implemented  
**Author:** alxcls  
**Related:** [VISION.md](../VISION.md), [ADR](../../adr/accepted/platform/adr-shared-drives.md)

---

## Problem

Agents work in isolated workspaces and cannot exchange files. In a pipeline (one researches, one writes, one executes), users copy outputs between workspaces by hand.

## Goal

Shared drives that users connect to several workspaces, so agents exchange files through them, like SharePoint next to a local machine.

## Non-goals

- Agent-to-agent signaling ("the file is ready")
- Agent-created drives
- Access per connection: access is per drive, read-only for agents unless writable

## User stories

- As a user, I create, connect, disconnect and delete drives from the graph UI.
- As a user, I browse and edit a drive's files like a workspace's.
- As an agent, I explore a drive and read its files in place.
- As an agent, I pull drive files into my workspace to work on them.
- As an agent, I push my results to a writable drive, and I am told what I overwrote.

## Requirements

**UI**

- A drive has a name and an optional description.
- Drives are folder nodes in the graph; an edge connects one to a workspace. Clicking a drive opens the workspace file browser on it.

**Agent tool** — `drive_terminal`, injected only when a drive is connected; it runs a shell command on the drive in a throwaway sandbox:

| Mode      | What it does                                                  |
| --------- | ------------------------------------------------------------- |
| `explore` | Look around and search the drive (edit in place if writable)  |
| `pull`    | Copy files into the workspace, e.g. `downloads/<drive-name>/` |
| `push`    | Copy files from the workspace onto the drive (writable only)  |

**Conflicts** — a drive is a live disk: newest write wins, overwrites and deletes are final and unconfirmed. A `push` ends with the files it overwrote or deleted, so a clobber is never silent.

**System prompt** — list connected drives with their description and recent activity, framed as: "Your workspace is your local machine. Drives are shared spaces — pull files to work on them, push results back."

## Nice to have

- Drive activity log (who wrote what, when)
- Agent-to-agent signaling when a file is ready
- Version history for drive files, to roll back an overwrite or delete
