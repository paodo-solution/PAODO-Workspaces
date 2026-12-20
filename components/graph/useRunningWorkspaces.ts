"use client";

// Follows app/api/workspace-graph/running while the tab is visible; a hidden tab holds no connection.
// Purely decorative: whenever the stream is down the graph shows no dots, never stale ones.
import { useEffect, useState } from "react";
import { followRunning, NO_RUNNING, runningIds, type RunningRuns } from "./runningWorkspaces";

const STREAM_URL = "/api/workspace-graph/running";
/** Many runs starting together re-render the canvas once, not once each. */
const FLUSH_MS = 250;

export function useRunningWorkspaces(): ReadonlySet<string> {
  const [running, setRunning] = useState<ReadonlySet<string>>(NO_RUNNING);

  useEffect(() => {
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const onChange = (runs: RunningRuns) => {
      flushTimer ??= setTimeout(() => {
        flushTimer = null;
        setRunning((previous) => runningIds(previous, runs));
      }, FLUSH_MS);
    };
    const feed = followRunning(() => new EventSource(STREAM_URL), onChange);
    const onVisibility = () => (document.hidden ? feed.stop() : feed.start());

    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      feed.stop();
      if (flushTimer) clearTimeout(flushTimer);
    };
  }, []);

  return running;
}
