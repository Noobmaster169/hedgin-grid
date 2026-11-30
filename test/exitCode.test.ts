import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/config.js";
import { EXIT, exitCodeFor, lockLostLine } from "../src/exitCode.js";
import { AccountLocked, DatabaseUnreachable } from "../src/store/open.js";

describe("the bot's exit codes (what scripts/supervise.sh decides on)", () => {
  it("2 for what a restart cannot fix: configuration, vault access, another process on the vault", () => {
    expect(exitCodeFor(new ConfigError("Invalid config: databaseUrl: missing"))).toBe(2);
    expect(exitCodeFor(new ConfigError("Cannot trade vault V: the delegation has expired"))).toBe(2);
    expect(exitCodeFor(new AccountLocked("V"))).toBe(2);
    expect(EXIT.refused).toBe(2);
  });

  it("3 for a database unreachable at startup: the supervisor tries again", () => {
    expect(exitCodeFor(new DatabaseUnreachable("connect ECONNREFUSED 127.0.0.1:5433"))).toBe(3);
    expect(EXIT.databaseDown).toBe(3);
  });

  it("1 for anything else (a crash, Phoenix's API down at startup); 0 is only a requested stop", () => {
    expect(exitCodeFor(new Error("fetch failed"))).toBe(1);
    expect(exitCodeFor("weird")).toBe(1);
    expect([EXIT.stopped, EXIT.failed, EXIT.lockLost]).toEqual([0, 1, 1]);
  });

  it("losing the vault's lock says so in plain words: the orders stay on the book, and the supervisor starts the bot again", () => {
    expect(lockLostLine("V", new Error("Connection terminated unexpectedly"))).toBe(
      "lost the lock on vault V (Connection terminated unexpectedly): exiting, so that two processes never trade it. Every grid's orders stay on the book, unmanaged until a bot runs again: fills are not countered and stop prices are not watched meanwhile. Run under the supervisor (npm run supervise), the bot is started again in a few seconds; otherwise start it yourself.",
    );
  });
});
