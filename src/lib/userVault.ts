import { invoke } from "@tauri-apps/api/core";
import { isTauriEnvironment } from "./tauriBridge";

/** The user's own vault (src-tauri/src/user_vault.rs): logins with 2FA, API keys and secure notes. */

export type VaultKind = "login" | "apiKey" | "note";

export interface UserVaultItem {
  id: string;
  kind: VaultKind;
  name: string;
  url: string;
  username: string;
  envName: string;
  hasSecret: boolean;
  hasTotp: boolean;
  updatedAt: number;
}

export interface UserVaultInput {
  id?: string;
  kind: VaultKind;
  name: string;
  url: string;
  username: string;
  envName: string;
  /** undefined keeps what is saved, "" removes it */
  secret?: string;
  totp?: string;
}

export type LockKind = "pin" | "password";
export interface VaultStatus { configured: boolean; locked: boolean; kind: LockKind | ""; minutes: number; secondsLeft: number; retryIn: number }
export interface TotpCode { code: string; remaining: number }

const native = () => isTauriEnvironment();

export const vaultStatus = () => (native() ? invoke<VaultStatus>("uvault_status") : Promise.resolve<VaultStatus>({ configured: false, locked: true, kind: "", minutes: 5, secondsLeft: 0, retryIn: 0 }));
export const vaultSetup = (kind: LockKind, secret: string) => invoke<VaultStatus>("uvault_setup", { kind, secret });
/** true when the PIN or password was right; an error while it must wait after too many wrong ones */
export const vaultUnlock = (secret: string) => invoke<boolean>("uvault_unlock", { secret });
export const vaultChangeSecret = (current: string, kind: LockKind, secret: string) => invoke<void>("uvault_change_secret", { current, kind, secret });
export const vaultSetMinutes = (minutes: number) => invoke<void>("uvault_set_minutes", { minutes });
/** Forgotten PIN: deletes everything in the vault */
export const vaultReset = () => invoke<void>("uvault_reset");
export const vaultLock = () => (native() ? invoke<void>("uvault_lock") : Promise.resolve());
export const vaultList = () => (native() ? invoke<UserVaultItem[]>("uvault_list") : Promise.resolve([] as UserVaultItem[]));
export const vaultSave = (input: UserVaultInput) => invoke<UserVaultItem>("uvault_save", { input: { ...input, id: input.id ?? null, secret: input.secret ?? null, totp: input.totp ?? null } });
export const vaultDelete = (id: string) => invoke<void>("uvault_delete", { id });
export const vaultReveal = (id: string) => invoke<string>("uvault_reveal", { id });
export const vaultTotp = (ids: string[]) => (ids.length ? invoke<Record<string, TotpCode>>("uvault_totp", { ids }) : Promise.resolve({} as Record<string, TotpCode>));

export { searchText, siteOf, openableUrl, suggestEnvName, formatCode } from "./userVaultFormat.ts";
