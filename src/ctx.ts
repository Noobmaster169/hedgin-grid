import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { type ChainIo, HotPath, type TxOutcome, type TxRequest, connectionIo, sendTx } from "./chain/send.js";
import type { IxCtx } from "./vault/ix.js";
import type { PhoenixExchange } from "./phoenix/ix.js";
import { type Env, parsePrivateKey, readEnvFile } from "./env.js";
import { delegatePda, getProgram } from "./vault/program.js";
import { accessProblem, readVaultAccess } from "./vault/read.js";
import { loadPhoenixExchange } from "./phoenix/exchange.js";
import { type Config, ConfigError, loadConfig } from "./config.js";
import { Meter, type Purpose, type UsageSink } from "./meter.js";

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
  /** The blockhash, fees and compute units already known, so a counter order is sent with no call first. */
  hot: HotPath;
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

/** Builds everything without a network call; `usage` is where the meter writes finished minutes. */
export function createCtx(configPath: string, envPath: string, usage: UsageSink): Ctx {
  const env = readEnvFile(envPath, process.env);
  const config = loadConfig(configPath, env);
  const meter = new Meter({ sink: usage, pricing: config.pricing });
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
  const hot = new HotPath();
  let ix: Promise<IxCtx> | null = null;
  let exchange: Promise<PhoenixExchange> | null = null;
  return {
    config,
    meter,
    conn,
    signer,
    vault,
    hot,
    ix: () =>
      (ix ??= meter.withPurpose("startup", () => readVaultAccess(conn, vault, signer.publicKey)).then((a) => {
        // refuse to trade with a key the vault won't accept, instead of failing on the first order
        const problem = accessProblem(a, Date.now());
        if (problem) throw new ConfigError(`Cannot trade vault ${vault.toBase58()}: ${problem}`);
        return { program: getProgram(conn), vault, signer: signer.publicKey, delegate: a.signerIsAuthority ? null : delegatePda(vault, signer.publicKey) };
      })),
    exchange: () => (exchange ??= meter.withPurpose("startup", () => loadPhoenixExchange(conn))),
    send: (req) => meter.withPurpose(purposeOf(req.label), () => sendTx({ io, signer, dryRun: false, hot }, req)),
  };
}
