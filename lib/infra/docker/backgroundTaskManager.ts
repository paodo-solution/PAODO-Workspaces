// What runs in the background of a workspace, read from `ps`: every process group the agent detached
// (`&`, nohup, a daemon). The one list behind the UI badge, the agent's context and the idle stop.
import { createLogger } from "../logger";
import { broadcastToWorkspace } from "../realtime/wsHub";
import type { IDockerClient } from "./dockerClient";
import { AGENT_UID, PS_COLUMNS, detachedGroups, parsePs } from "./detachedProcesses";
import { containerName } from "./naming";

const log = createLogger("container");

// Nudges any open UI to refetch the list the instant it changes. No-op when nobody is connected.
function notifyTasksChanged(workspaceId: string): void {
  broadcastToWorkspace(workspaceId, JSON.stringify({ type: "background_tasks_changed" }));
}

// A group is killed once it has run this long, so no background process keeps a container up forever.
const CONTAINER_TASK_MAX_MS = 24 * 60 * 60 * 1000;

/** One detached process tree; killing each of its groups takes down the process and every child it spawned. */
export interface BackgroundTask {
  pgids: number[];
  command: string;
  startedAt: number;
}

export class BackgroundTaskManager {
  constructor(private docker: IDockerClient) {}

  // Last scan per workspace, read synchronously by the prompt; refreshed by every scan.
  private tasks = new Map<string, BackgroundTask[]>();
  // Workspaces scanned at least once in this process, so an app restart rebuilds the list on reattach.
  private scanned = new Set<string>();

  list(workspaceId: string): BackgroundTask[] {
    return this.tasks.get(workspaceId) ?? [];
  }

  // The container is stopping or removed: its processes die with it.
  clear(workspaceId: string): void {
    this.tasks.delete(workspaceId);
    this.scanned.delete(workspaceId);
  }

  /** Scans once per workspace after an app restart; best-effort, never throws. */
  async rehydrate(workspaceId: string): Promise<void> {
    if (this.scanned.has(workspaceId)) return;
    await this.listLive(workspaceId);
  }

  /** The last scan, scanning only if this process never has: a UI read costs no `ps`. */
  async known(workspaceId: string): Promise<BackgroundTask[]> {
    await this.rehydrate(workspaceId);
    return this.list(workspaceId);
  }

  /** Rescans without killing anything, so a UI read stays side-effect-free. */
  async listLive(workspaceId: string): Promise<BackgroundTask[]> {
    const live = await this.scan(workspaceId);
    if (!live) return this.list(workspaceId);
    this.replace(workspaceId, live);
    return live;
  }

  /** Rescans and kills every group past its cap (idle reaper, boot sweep); returns the survivors. */
  async reconcile(workspaceId: string): Promise<BackgroundTask[]> {
    const live = await this.scan(workspaceId);
    if (!live) return this.list(workspaceId);
    const now = Date.now();
    const survivors: BackgroundTask[] = [];
    for (const task of live) {
      if (now - task.startedAt < CONTAINER_TASK_MAX_MS) survivors.push(task);
      else await this.kill(workspaceId, task, now);
    }
    this.replace(workspaceId, survivors);
    return survivors;
  }

  private async kill(workspaceId: string, task: BackgroundTask, now: number): Promise<void> {
    const fields = { workspaceId, pgids: task.pgids, ranMs: now - task.startedAt };
    const groups = task.pgids.map((g) => `-${g}`).join(" ");
    const result = await this.docker
      .exec(containerName(workspaceId), ["/bin/bash", "-c", `kill -KILL ${groups} 2>/dev/null; true`])
      .catch((err) => ({ code: 1, stderr: String(err) }));
    if (result.code === 0) {
      log.info(
        { event: "background_task_max_window_reached", outcome: "background_task_killed", ...fields },
        "background process killed — max window reached",
      );
    } else {
      log.error(
        { event: "background_task_stop_failed", outcome: "background_task_may_still_be_running", ...fields },
        "failed to kill background process past its max window",
      );
    }
  }

  private replace(workspaceId: string, live: BackgroundTask[]): void {
    this.scanned.add(workspaceId);
    const key = (tasks: BackgroundTask[]) => tasks.map((t) => t.pgids.join("+")).join();
    const before = key(this.list(workspaceId));
    if (live.length) this.tasks.set(workspaceId, live);
    else this.tasks.delete(workspaceId);
    if (key(live) !== before) notifyTasksChanged(workspaceId);
  }

  // Null on any exec failure; a stopped or missing container has nothing running.
  private async scan(workspaceId: string): Promise<BackgroundTask[] | null> {
    const res = await this.docker
      .exec(containerName(workspaceId), ["ps", "-ww", "-eo", PS_COLUMNS], { trimStdout: true })
      .catch((err) => {
        log.warn({ err, workspaceId }, "failed to scan background processes");
        return null;
      });
    if (!res) return null;
    if (res.code !== 0) {
      if (/no such container|is not running/i.test(res.stderr)) return [];
      log.warn({ workspaceId, stderr: res.stderr }, "failed to scan background processes");
      return null;
    }
    const now = Date.now();
    return detachedGroups(parsePs(res.stdout), AGENT_UID).map((g) => ({
      pgids: g.pgids,
      command: g.command,
      startedAt: now - g.ageSec * 1000,
    }));
  }
}
