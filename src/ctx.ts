import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { type ChainIo, type TxOutcome, type TxRequest, connectionIo, sendTx } from "./copied/chain/send.js";
import type { IxCtx } from "./copied/ix/common.js";
import type { PhoenixExchange } from "./copied/ix/phoenix.js";
import { type Env, parsePrivateKey, readEnvFile } from "./copied/env.js";
import { delegatePda, getProgram } from "./copied/vault/program.js";
import { readVaultSnapshot } from "./copied/vault/read.js";
import { loadPhoenixExchange } from "./copied/venues/phoenix/exchange.js";
import { type Config, ConfigError, loadConfig } from "./config.js";
import { Meter, type Purpose } from "./meter.js";

/** How a sent transaction is metered: cancels apart from order placements. */
export const purposeOf = (label: string): Purpose => (label === "cancel" ? "cancel" : label === "close" ? "close" : "place-order");

/** Everything the service works with, built once at startup. Every Triton HTTP call goes through `meter.fetch`. */
export interface Ctx {
  config: Config;
  meter: Meter;
  conn: Connection;
  /** The vault's delegate. Held in memory only; never logged. */
  signer: Keypair;
  vault: PublicKey;
  ix(): Promise<IxCtx>;
  exchange(): Promise<PhoenixExchange>;
  /** Simulates, signs, sends and confirms one transaction (purpose from its label, its polls `confirm`). */
  send(req: TxRequest): Promise<TxOutcome>;
}

function loadSigner(config: Config, env: Env): Keypair {
  if (env.DELEGATE_PRIVATE_KEY) return parsePrivateKey(env.DELEGATE_PRIVATE_KEY);
  if (config.keypairPath) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(config.keypairPath, "utf8"));
    } catch (e) {
      throw new ConfigError(`Cannot read keypair file ${config.keypairPath}: ${(e as NodeJS.ErrnoException).code ?? "invalid JSON"}`);
    }
    if (!Array.isArray(raw) || raw.length !== 64) throw new ConfigError(`Keypair file ${config.keypairPath} is not a Solana JSON keypair`);
    return Keypair.fromSecretKey(Uint8Array.from(raw as number[]));
  }
  throw new ConfigError("No signing key: set DELEGATE_PRIVATE_KEY in .env");
}

export function createCtx(configPath: string, envPath: string): Ctx {
  const env = readEnvFile(envPath, process.env);
  const config = loadConfig(configPath, env);
  const meter = new Meter({ file: join(config.dataDir, "rpc-usage.jsonl"), pricing: config.pricing });
  // the only Connection: no websocket is ever opened (confirmations poll getSignatureStatuses)
  const conn = new Connection(config.rpcUrl, { commitment: "confirmed", fetch: meter.fetch });
  const signer = loadSigner(config, env);
  const vault = new PublicKey(config.vault);
  const base = connectionIo(conn, config.priorityFee);
  const io: ChainIo = {
    ...base,
    status: (s) => meter.withPurpose("confirm", () => base.status(s)),
    blockHeight: () => meter.withPurpose("confirm", () => base.blockHeight()),
  };
  let ix: Promise<IxCtx> | null = null;
  let exchange: Promise<PhoenixExchange> | null = null;
  return {
    config,
    meter,
    conn,
    signer,
    vault,
    ix: () =>
      (ix ??= meter.withPurpose("startup", () => readVaultSnapshot(conn, vault, signer.publicKey)).then((s) => ({
        program: getProgram(conn),
        vault,
        depositMint: s.depositMint,
        signer: signer.publicKey,
        delegate: s.signerIsAuthority ? null : delegatePda(vault, signer.publicKey),
      }))),
    exchange: () => (exchange ??= meter.withPurpose("startup", () => loadPhoenixExchange(conn))),
    send: (req) => meter.withPurpose(purposeOf(req.label), () => sendTx({ io, signer, dryRun: false }, req)),
  };
}
