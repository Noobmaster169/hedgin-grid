/**
 * Writes nobody waits for (log lines, RPC usage): run one at a time in the order pushed. `push` never waits
 * and never throws; a failed write is logged and the next one runs. While the store is down writes pile
 * up, so beyond `max` waiting they are dropped (said once until the queue drains).
 */
export class WriteQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;
  private dropping = false;

  constructor(
    private readonly log: (msg: string) => void,
    private readonly max = 1_000,
  ) {}

  push(what: string, write: () => Promise<void>): void {
    if (this.pending >= this.max) {
      if (!this.dropping) this.log(`store writes are backed up (${this.pending} waiting): ${what} and later writes are dropped until they drain`);
      this.dropping = true;
      return;
    }
    this.pending++;
    this.tail = this.tail.then(async () => {
      try {
        await write();
      } catch (e) {
        this.log(`could not write ${what}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        if (--this.pending === 0) this.dropping = false;
      }
    });
  }

  /** Resolves once every write pushed so far has finished. */
  idle(): Promise<void> {
    return this.tail;
  }
}
