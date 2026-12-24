import { invoke } from "@tauri-apps/api/core";
import { isTauriEnvironment } from "../tauriBridge";
import type { UsageSlice } from "./usage";
import type { PanePort } from "./ports";

/** Typed calls to the agent tools' backend (src-tauri/src/agent_pilot.rs and usage_ops.rs). */

export interface CheckRun { code: number | null; output: string; duration_ms: number; timed_out: boolean }

export async function runCheck(cwd: string, command: string, timeoutSecs: number): Promise<CheckRun> {
  if (!isTauriEnvironment()) throw new Error("Las comprobaciones se ejecutan en la app de escritorio");
  return invoke<CheckRun>("pilot_run_check", { cwd, command, timeoutSecs });
}

export async function usageBetween(agent: string, cwd: string, fromMs: number, toMs: number): Promise<UsageSlice[]> {
  if (!isTauriEnvironment()) return [];
  return invoke<UsageSlice[]>("usage_between", { agent, cwd, fromMs: Math.round(fromMs), toMs: Math.round(toMs) });
}

export interface TerminalPorts { supported: boolean; ports: PanePort[] }

export async function terminalPorts(): Promise<TerminalPorts> {
  if (!isTauriEnvironment()) return { supported: true, ports: [] };
  return invoke<TerminalPorts>("terminal_ports");
}

export async function sshConfigRead(): Promise<string | null> {
  if (!isTauriEnvironment()) return null;
  return invoke<string | null>("ssh_config_read");
}

export interface PublicKey { path: string; text: string }

export async function sshPublicKeys(): Promise<PublicKey[]> {
  if (!isTauriEnvironment()) return [];
  return invoke<PublicKey[]>("ssh_public_keys");
}

export async function envSecretSet(workspace: string, name: string, value: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("env_secret_set", { workspace, name, value });
}

export async function envSecretGetMany(workspace: string, names: string[]): Promise<Record<string, string>> {
  if (!isTauriEnvironment() || !names.length) return {};
  return invoke<Record<string, string>>("env_secret_get_many", { workspace, names });
}

export async function envSecretDelete(workspace: string, name: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("env_secret_delete", { workspace, name });
}
