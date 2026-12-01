import { existsSync, readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import type { Env } from "./env.js";
import { ConfigError } from "./errors.js";

export { ConfigError };

const pubkey = z.string().refine((v) => {
  try {
    new PublicKey(v);
    return true;
  } catch {
    return false;
  }
}, "not a valid public key");

const configSchema = z
  .object({
    vault: pubkey,
    rpcUrl: z.string().min(1),
    grpcUrl: z.string().min(1),
    grpcToken: z.string().min(1),
    /** A Solana keypair file. Not needed when DELEGATE_PRIVATE_KEY is set. */
    keypairPath: z.string().min(1).nullable().default(null),
    dataDir: z.string().min(1).default("./data"),
    priorityFee: z.enum(["low", "medium", "high"]).default("high"),
    bookCheckSeconds: z.number().int().min(5).default(300),
    port: z.number().int().min(1).max(65_535).default(8787),
    /** Orders placed per transaction at Start and after a book check (about 300k compute units each). */
    ordersPerTx: z.number().int().min(1).max(4).default(4),
    /** Postgres, where the grids, their orders and fills are kept. */
    databaseUrl: z.string().min(1),
    /** The most grids that may be live at once, so a mistake can't start twenty. */
    maxGrids: z.number().int().min(1).max(20).default(5),
    /** A long or short grid's opening order may fill at most this many ticks past the best price (0 = only at it). */
    openMaxTicks: z.number().int().min(0).default(3),
    /** Triton's published rates; the RPC page's cost is an estimate from these. */
    pricing: z.object({ perMillionCalls: z.number().nonnegative(), perGb: z.number().nonnegative() }).default({ perMillionCalls: 10, perGb: 0.08 }),
  })
  .strip();

export type Config = z.infer<typeof configSchema>;

const HINTS: Record<string, string> = {
  vault: "set VAULT_ADDRESS in .env",
  rpcUrl: "set RPC_URL in .env",
  grpcUrl: "set RPC_URL (Triton link) or GRPC_URL in .env",
  grpcToken: "the RPC_URL has no token path: set GRPC_TOKEN in .env",
  databaseUrl: "set DATABASE_URL in .env",
};

function readRaw(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new ConfigError(`Config ${path} is not valid JSON: ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError(`Config ${path} must be a JSON object`);
  return raw as Record<string, unknown>;
}

/** gRPC url and token from a Triton RPC link `https://<host>/<token>`; null when it isn't a URL. */
export function tritonGrpc(rpcUrl: string | undefined): { url: string; token: string | null } | null {
  if (!rpcUrl) return null;
  try {
    const u = new URL(rpcUrl);
    const token = u.pathname.split("/").filter(Boolean)[0] ?? null;
    return { url: `https://${u.hostname}:443`, token };
  } catch {
    return null;
  }
}

/** Settings from `config.json`; the vault, endpoints and key location from the environment, which wins. */
export function loadConfig(path: string, env: Env = {}): Config {
  const raw = { ...readRaw(path) };
  if (env.VAULT_ADDRESS) raw.vault = env.VAULT_ADDRESS;
  if (env.RPC_URL) raw.rpcUrl = env.RPC_URL;
  // Triton serves gRPC (Dragon's Mouth) on the RPC link's host, port 443, with the link's token as x-token
  const fromRpc = tritonGrpc(typeof raw.rpcUrl === "string" ? raw.rpcUrl : undefined);
  if (env.GRPC_URL) raw.grpcUrl = env.GRPC_URL;
  else if (raw.grpcUrl === undefined && fromRpc) raw.grpcUrl = fromRpc.url;
  if (env.GRPC_TOKEN) raw.grpcToken = env.GRPC_TOKEN;
  else if (raw.grpcToken === undefined && fromRpc?.token) raw.grpcToken = fromRpc.token;
  if (env.DATABASE_URL) raw.databaseUrl = env.DATABASE_URL;
  if (env.DELEGATE_KEYPAIR_PATH) raw.keypairPath = env.DELEGATE_KEYPAIR_PATH;
  const r = configSchema.safeParse(raw);
  if (!r.success) {
    const lines = r.error.issues.map((i) => {
      const at = i.path.join(".") || "(root)";
      return `  ${at}: ${i.message === "Required" && HINTS[at] ? `missing: ${HINTS[at]}` : i.message}`;
    });
    throw new ConfigError(`Invalid config:\n${lines.join("\n")}`);
  }
  return r.data;
}
