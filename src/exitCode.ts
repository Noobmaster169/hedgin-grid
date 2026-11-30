import { ConfigError } from "./config.js";
import { AccountLocked, DatabaseUnreachable } from "./store/open.js";

/**
 * How `node dist/main.js` exits, which `scripts/supervise.sh` decides on: 0 and 2 stop it, anything else is
 * started again. `refused` is only for what a restart cannot fix by itself.
 */
export const EXIT = {
  /** Asked to stop (SIGTERM, SIGINT). */
  stopped: 0,
  /** A crash, or anything at startup a moment later may not repeat (Phoenix's API down). */
  failed: 1,
  /** The configuration, the vault's delegation or Phoenix trader, or another process holding the vault's lock. */
  refused: 2,
  /** The database could not be reached at startup. */
  databaseDown: 3,
  /** The vault's lock was lost and could not be taken back (the database went away while running). */
  lockLost: 1,
} as const;

/** The exit code for an error that ended startup. */
export function exitCodeFor(e: unknown): number {
  if (e instanceof ConfigError || e instanceof AccountLocked) return EXIT.refused;
  if (e instanceof DatabaseUnreachable) return EXIT.databaseDown;
  return EXIT.failed;
}

/** The bot's last line when it exits because it lost the vault's lock. */
export function lockLostLine(vault: string, e: Error): string {
  return `lost the lock on vault ${vault} (${e.message}): exiting, so that two processes never trade it. Every grid's orders stay on the book, unmanaged until a bot runs again: fills are not countered and stop prices are not watched meanwhile. Run under the supervisor (npm run supervise), the bot is started again in a few seconds; otherwise start it yourself.`;
}
