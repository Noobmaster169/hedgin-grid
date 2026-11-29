import { type Connection, PublicKey } from "@solana/web3.js";
import { DELEGATE_PHOENIX } from "../constants.js";
import { isTraderReady, phoenixTraderAddress } from "../phoenix/accounts.js";
import { delegatePda, getProgram, strategyPda } from "./program.js";

/** What the bot needs to know about the vault and its signer before it trades. */
export interface VaultAccess {
  signerIsAuthority: boolean;
  /** `expiresAt`: unix seconds, 0 = never. */
  delegate: { exists: boolean; permissions: bigint; expiresAt: number };
  /** The vault's Phoenix trader is registered and has its strategy account. */
  phoenixTraderReady: boolean;
}

/** One read (2 RPC calls) of the vault, its Phoenix trader and the signer's delegation. */
export async function readVaultAccess(conn: Connection, vault: PublicKey, signer: PublicKey): Promise<VaultAccess> {
  const program = getProgram(conn);
  const trader = phoenixTraderAddress(vault);
  const vaultAccount = await program.account.vault.fetch(vault);
  // a child vault's delegate may be registered on its parent
  const delegateKeys = [delegatePda(vault, signer)];
  if (!vaultAccount.parent.equals(PublicKey.default)) delegateKeys.push(delegatePda(vaultAccount.parent, signer));
  const [traderInfo, strategyInfo, ...delegateInfos] = await conn.getMultipleAccountsInfo([trader, strategyPda(vault, trader), ...delegateKeys], "confirmed");
  let delegate = { exists: false, permissions: 0n, expiresAt: 0 };
  for (const info of delegateInfos) {
    if (!info) continue;
    const d = program.coder.accounts.decode("delegate", info.data);
    delegate = { exists: true, permissions: BigInt(d.permissions.toString()), expiresAt: Number(d.expiresAt.toString()) };
    break;
  }
  return { signerIsAuthority: vaultAccount.authority.equals(signer), delegate, phoenixTraderReady: !!traderInfo && isTraderReady(traderInfo) && !!strategyInfo };
}

/** Why this signer cannot trade Phoenix from the vault, in the operator's words; null when it can. Pure. */
export function accessProblem(a: VaultAccess, nowMs: number): string | null {
  if (!a.phoenixTraderReady) return "the vault has no Phoenix trader account yet: the manager registers it once in the app";
  if (a.signerIsAuthority) return null;
  if (!a.delegate.exists) return "the signing key is neither the vault's authority nor one of its delegates";
  if ((a.delegate.permissions & DELEGATE_PHOENIX) === 0n) return "the delegate does not have the Phoenix permission";
  if (a.delegate.expiresAt !== 0 && a.delegate.expiresAt * 1000 <= nowMs) return `the delegation expired on ${new Date(a.delegate.expiresAt * 1000).toISOString()}`;
  return null;
}
