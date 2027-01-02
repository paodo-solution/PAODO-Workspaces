// The oldest Docker Engine PAODO is safe on: 28 added the `isolated` networks of sealedNetwork.ts. An older one
// may refuse that option or ignore it, and ignoring it would leave the host open to agents without a word.
const MIN_DOCKER_MAJOR = 28;

/** Why this engine cannot run PAODO, and what to do; null when it can, undefined when its version is unreadable. */
export function dockerVersionProblem(version: string): string | null | undefined {
  const major = /^v?(\d+)\.\d/.exec(version.trim())?.[1];
  if (!major) return undefined;
  if (Number(major) >= MIN_DOCKER_MAJOR) return null;
  return (
    `PAODO needs Docker Engine ${MIN_DOCKER_MAJOR} or newer; this server runs ${version.trim()}. ` +
    "Update Docker, then start PAODO again."
  );
}
