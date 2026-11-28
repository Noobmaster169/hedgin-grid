export const HEDGE_VAULT_PROGRAM_ID = "r2ahBQ6gbPCJ9FxBymYcXuwXi8NmenRry7SE7QR7FAt";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDC_DECIMALS = 6;
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const CBBTC_MINT = "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij";

/** Delegate permission bits, hedge_vault `constants.rs`. Bit 3 is the rescue delegate. */
export const DELEGATE_JUPITER = 1n;
export const DELEGATE_METEORA_DLMM = 2n;
export const DELEGATE_PHOENIX = 4n;
export const DELEGATE_RESCUE = 8n;
export const DELEGATE_KAMINO = 16n;
export const REQUIRED_DELEGATE_PERMISSIONS =
  DELEGATE_JUPITER | DELEGATE_METEORA_DLMM | DELEGATE_PHOENIX | DELEGATE_KAMINO;
export const DELEGATE_PERMISSION_NAMES: [bigint, string][] = [
  [DELEGATE_JUPITER, "JUPITER"],
  [DELEGATE_METEORA_DLMM, "METEORA_DLMM"],
  [DELEGATE_PHOENIX, "PHOENIX"],
  [DELEGATE_KAMINO, "KAMINO"],
];

export const PHOENIX_API = "https://perp-api.phoenix.trade";
export const METEORA_DLMM_API = "https://dlmm.datapi.meteora.ag";
export const JUPITER_API = "https://lite-api.jup.ag";
/** Jupiter's keyless tier allows about one request a second. */
export const JUPITER_MIN_GAP_MS = 1_100;

export const FUNDING_SAMPLE_KEEP_DAYS = 30;
export const LOW_SOL_LAMPORTS = 50_000_000n;
export const DELEGATE_EXPIRY_WARN_SEC = 7 * 86_400;
