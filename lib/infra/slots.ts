import { ROOM_RECHECK_MS } from "./limits";

// Places for work that runs at once across the app. Waiters are served in arrival order; one that gives up
// (wait over, or its call aborted) leaves the queue so a release never wakes a caller that is gone.
export class Slots {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  private recheck: NodeJS.Timeout | undefined;

  // `hasRoom` holds back new work while the server is short of something. It never applies to the first one,
  // so a small server always makes progress.
  constructor(
    readonly max: number,
    private readonly hasRoom?: () => boolean,
  ) {}

  /** Takes a place now, or answers false. Never overtakes a caller already waiting. */
  tryAcquire(): boolean {
    if (this.waiters.length > 0 || !this.canStart()) return false;
    this.active += 1;
    return true;
  }

  acquire(waitMs: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.tryAcquire()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", giveUp);
        const index = this.waiters.indexOf(grant);
        if (index >= 0) this.waiters.splice(index, 1);
        if (this.waiters.length === 0) this.stopRechecking();
      };
      const grant = () => {
        leave();
        this.active += 1;
        resolve(true);
      };
      const giveUp = () => {
        leave();
        resolve(false);
      };
      const timer = setTimeout(giveUp, waitMs);
      signal?.addEventListener("abort", giveUp, { once: true });
      this.waiters.push(grant);
      this.startRechecking();
    });
  }

  release(): void {
    this.active -= 1;
    this.startNext();
  }

  get inUse(): number {
    return this.active;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  private canStart(): boolean {
    if (this.active >= this.max) return false;
    return this.active === 0 || !this.hasRoom || this.hasRoom();
  }

  private startNext(): void {
    if (this.waiters.length > 0 && this.canStart()) this.waiters[0]();
  }

  // Room can come back without a release here. One start per check, so its own cost shows before the next.
  private startRechecking(): void {
    if (!this.hasRoom || this.recheck) return;
    this.recheck = setInterval(() => this.startNext(), ROOM_RECHECK_MS);
  }

  private stopRechecking(): void {
    clearInterval(this.recheck);
    this.recheck = undefined;
  }
}
