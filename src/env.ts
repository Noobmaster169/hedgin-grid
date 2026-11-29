import { existsSync, readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { ConfigError } from "./errors.js";

/** The settings that come from the environment: the secrets and what differs per deployment. */
export const ENV_KEYS = ["VAULT_ADDRESS", "RPC_URL", "DELEGATE_PRIVATE_KEY", "DELEGATE_KEYPAIR_PATH", "GRPC_URL", "GRPC_TOKEN", "DATABASE_URL"] as const;
export type Env = Partial<Record<(typeof ENV_KEYS)[number], string>> & Record<string, string | undefined>;

/** `KEY=value` lines; `#` comments, blank lines, optional `export`, optional quotes. Anything else is skipped. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    let value = m[2]!.trim();
    const quoted = /^(['"])(.*)\1/.exec(value);
    if (quoted) value = quoted[2]!;
    else value = value.replace(/\s+#.*$/, "");
    out[m[1]!] = value;
  }
  return out;
}

/** The `.env` file (if there is one), with real environment variables taking precedence for the bot's own keys. */
export function readEnvFile(path: string, processEnv: Record<string, string | undefined>): Env {
  const env: Env = existsSync(path) ? parseEnvFile(readFileSync(path, "utf8")) : {};
  for (const key of ENV_KEYS) {
    const v = processEnv[key];
    if (v !== undefined && v !== "") env[key] = v;
  }
  return env;
}

const secrets = new Set<string>();
/** Strings that must never appear in a log, bundle or message. */
export const knownSecrets = (): string[] => [...secrets];

const BAD_KEY = "DELEGATE_PRIVATE_KEY is not a Solana private key. Paste the base58 key your wallet exports, or the JSON byte array from a keypair file.";

/**
 * A private key as wallets export it (base58, 64 bytes) or as `solana-keygen` writes it (JSON array of
 * 64 numbers). The error never repeats what was pasted.
 */
export function parsePrivateKey(text: string): Keypair {
  const value = text.trim().replace(/^(['"])(.*)\1$/, "$2").trim();
  let bytes: Uint8Array | null = null;
  if (value.startsWith("[")) {
    try {
      const arr = JSON.parse(value) as unknown;
      if (Array.isArray(arr) && arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) bytes = Uint8Array.from(arr as number[]);
    } catch {
      // falls through to the error below
    }
  } else {
    try {
      bytes = bs58.decode(value);
    } catch {
      // not base58
    }
  }
  if (!bytes || bytes.length !== 64) throw new ConfigError(BAD_KEY);
  let keypair: Keypair;
  try {
    keypair = Keypair.fromSecretKey(bytes);
  } catch {
    throw new ConfigError(BAD_KEY);
  }
  // every form the key could be printed in is remembered, so redaction can strip it
  secrets.add(value);
  secrets.add(bs58.encode(keypair.secretKey));
  secrets.add(JSON.stringify([...keypair.secretKey]));
  return keypair;
}
