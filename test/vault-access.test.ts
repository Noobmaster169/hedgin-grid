import { describe, expect, it } from "vitest";
import { accessProblem } from "../src/vault/read.js";

describe("accessProblem", () => {
  const ok = { signerIsAuthority: false, delegate: { exists: true, permissions: 4n, expiresAt: 0 }, phoenixTraderReady: true };
  const now = 1_800_000_000_000;
  it("a delegate with the Phoenix permission and no expiry may trade", () => expect(accessProblem(ok, now)).toBeNull());
  it("the authority needs no delegation", () => expect(accessProblem({ ...ok, signerIsAuthority: true, delegate: { exists: false, permissions: 0n, expiresAt: 0 } }, now)).toBeNull());
  it("names a missing delegation, a missing permission, an expiry and a missing trader", () => {
    expect(accessProblem({ ...ok, delegate: { exists: false, permissions: 0n, expiresAt: 0 } }, now)).toMatch(/neither/);
    expect(accessProblem({ ...ok, delegate: { ...ok.delegate, permissions: 3n } }, now)).toMatch(/Phoenix permission/);
    expect(accessProblem({ ...ok, delegate: { ...ok.delegate, expiresAt: 1_700_000_000 } }, now)).toMatch(/expired/);
    expect(accessProblem({ ...ok, phoenixTraderReady: false }, now)).toMatch(/no Phoenix trader/);
  });
});
