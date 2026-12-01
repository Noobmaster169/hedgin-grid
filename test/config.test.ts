import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const VAULT = "11111111111111111111111111111112";
const DB = "postgres://u:p@localhost:5432/grid";
const ENV = { VAULT_ADDRESS: VAULT, RPC_URL: "https://rpc", GRPC_URL: "https://grpc", GRPC_TOKEN: "t", DATABASE_URL: DB };
const none = join(mkdtempSync(join(tmpdir(), "cfg-")), "config.json");

describe("loadConfig", () => {
  it("config requires the grpc settings", () => {
    expect(() => loadConfig(none, { ...ENV, RPC_URL: "https://rpc.example.com", GRPC_TOKEN: undefined })).toThrow(/GRPC_TOKEN/);
    expect(() => loadConfig(none, { ...ENV, RPC_URL: undefined })).toThrow(/RPC_URL/);
  });

  it("config has the spec defaults", () => {
    expect(loadConfig(none, ENV)).toMatchObject({
      vault: VAULT, rpcUrl: "https://rpc", grpcUrl: "https://grpc", grpcToken: "t",
      priorityFee: "high", bookCheckSeconds: 300, port: 8787, pricing: { perMillionCalls: 10, perGb: 0.08 }, dataDir: "./data",
      databaseUrl: DB, maxGrids: 5,
    });
  });

  it("config requires DATABASE_URL", () => {
    expect(() => loadConfig(none, { ...ENV, DATABASE_URL: undefined })).toThrow(/databaseUrl: missing: set DATABASE_URL in \.env/);
  });

  it("maxGrids is between 1 and 20", () => {
    const at = (maxGrids: number) => {
      const p = join(mkdtempSync(join(tmpdir(), "cfg-")), "config.json");
      writeFileSync(p, JSON.stringify({ maxGrids }));
      return () => loadConfig(p, ENV);
    };
    expect(at(20)()).toMatchObject({ maxGrids: 20 });
    expect(at(0)).toThrow(/maxGrids/);
    expect(at(21)).toThrow(/maxGrids/);
  });

  it("config.json overrides defaults", () => {
    const p = join(mkdtempSync(join(tmpdir(), "cfg-")), "config.json");
    writeFileSync(p, JSON.stringify({ bookCheckSeconds: 30, pricing: { perMillionCalls: 8, perGb: 0.1 } }));
    expect(loadConfig(p, ENV)).toMatchObject({ bookCheckSeconds: 30, pricing: { perMillionCalls: 8, perGb: 0.1 } });
  });
});

describe("grpc settings from the Triton RPC link", () => {
  it("derives the gRPC url and token from RPC_URL when they aren't set", () => {
    const c = loadConfig(none, { VAULT_ADDRESS: VAULT, RPC_URL: "https://abc123.mainnet.rpcpool.com/s3cr3t-token", DATABASE_URL: DB });
    expect(c.grpcUrl).toBe("https://abc123.mainnet.rpcpool.com:443");
    expect(c.grpcToken).toBe("s3cr3t-token");
  });

  it("explicit GRPC_URL / GRPC_TOKEN win", () => {
    const c = loadConfig(none, { VAULT_ADDRESS: VAULT, RPC_URL: "https://abc123.mainnet.rpcpool.com/s3cr3t", GRPC_URL: "https://riptide.rpcpool.com:443", GRPC_TOKEN: "other", DATABASE_URL: DB });
    expect(c).toMatchObject({ grpcUrl: "https://riptide.rpcpool.com:443", grpcToken: "other" });
  });

  it("an RPC url without a token path still asks for GRPC_TOKEN", () => {
    expect(() => loadConfig(none, { VAULT_ADDRESS: VAULT, RPC_URL: "https://rpc.example.com" })).toThrow(/GRPC_TOKEN/);
  });
});

describe("openMaxTicks", () => {
  const at = (openMaxTicks: unknown) => {
    const p = join(mkdtempSync(join(tmpdir(), "cfg-")), "config.json");
    writeFileSync(p, JSON.stringify({ openMaxTicks }));
    return () => loadConfig(p, ENV);
  };
  it("defaults to 3", () => expect(loadConfig(none, ENV).openMaxTicks).toBe(3));
  it("takes a whole number from 0", () => {
    expect(at(0)()).toMatchObject({ openMaxTicks: 0 });
    expect(at(-1)).toThrow(/openMaxTicks/);
    expect(at(1.5)).toThrow(/openMaxTicks/);
  });
});
