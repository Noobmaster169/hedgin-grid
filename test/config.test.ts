import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const VAULT = "11111111111111111111111111111112";
const ENV = { VAULT_ADDRESS: VAULT, RPC_URL: "https://rpc", GRPC_URL: "https://grpc", GRPC_TOKEN: "t" };
const none = join(mkdtempSync(join(tmpdir(), "cfg-")), "config.json");

describe("loadConfig", () => {
  it("config requires the grpc settings", () => {
    expect(() => loadConfig(none, { ...ENV, GRPC_URL: undefined })).toThrow(/GRPC_URL/);
    expect(() => loadConfig(none, { ...ENV, GRPC_TOKEN: undefined })).toThrow(/GRPC_TOKEN/);
    expect(() => loadConfig(none, { ...ENV, RPC_URL: undefined })).toThrow(/RPC_URL/);
  });

  it("config has the spec defaults", () => {
    expect(loadConfig(none, ENV)).toMatchObject({
      vault: VAULT, rpcUrl: "https://rpc", grpcUrl: "https://grpc", grpcToken: "t",
      priorityFee: "high", bookCheckSeconds: 60, port: 8787, pricing: { perMillionCalls: 10, perGb: 0.08 }, dataDir: "./data",
    });
  });

  it("config.json overrides defaults", () => {
    const p = join(mkdtempSync(join(tmpdir(), "cfg-")), "config.json");
    writeFileSync(p, JSON.stringify({ bookCheckSeconds: 30, pricing: { perMillionCalls: 8, perGb: 0.1 } }));
    expect(loadConfig(p, ENV)).toMatchObject({ bookCheckSeconds: 30, pricing: { perMillionCalls: 8, perGb: 0.1 } });
  });
});
