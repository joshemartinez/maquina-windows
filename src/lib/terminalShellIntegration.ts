export type ShellInputPhase = "direct" | "prompt" | "running";

export interface ShellCommandBlock {
  id: number;
  command: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number;
  output?: string;
}

export interface ShellIntegrationState {
  phase: ShellInputPhase;
  integrated: boolean;
  blocks: ShellCommandBlock[];
}

/** OSC metadata is presentation only; it never authorizes running a command. */
export class ShellIntegrationController {
  private sequence = 0;
  private pending: ShellCommandBlock | undefined;
  private readonly clock: () => number;
  readonly state: ShellIntegrationState = { phase: "direct", integrated: false, blocks: [] };

  constructor(clock: () => number = Date.now) { this.clock = clock; }

  restore(state: ShellIntegrationState): void {
    this.state.phase = state.phase;
    this.state.integrated = state.integrated;
    this.state.blocks = state.blocks.slice(-100);
    this.sequence = Math.max(0, ...this.state.blocks.map((block) => block.id));
    this.pending = [...this.state.blocks].reverse().find((block) => block.finishedAt === undefined);
  }

  submit(command: string): boolean {
    if (this.state.phase !== "prompt" || !command.trim()) return false;
    this.pending = { id: ++this.sequence, command, startedAt: this.clock() };
    this.state.blocks = [...this.state.blocks.slice(-99), this.pending];
    this.state.phase = "running";
    return true;
  }

  /** Direct keyboard input resumes terminal ownership immediately. */
  directInput(data: string): void {
    if (/[\r\n\x03]/.test(data)) this.state.phase = "direct";
  }

  /** Accept the data of OSC 133, as supplied by xterm's OSC handler. */
  consumeOSC(data: string): boolean {
    const [kind, code] = data.split(";");
    switch (kind) {
      case "A":
        this.state.integrated = true;
        this.state.phase = "direct";
        return true;
      case "B":
        this.state.integrated = true;
        this.state.phase = "prompt";
        return true;
      case "C":
        this.state.phase = "running";
        return true;
      case "D": {
        if (this.pending) {
          const exitCode = code && /^-?\d+$/.test(code) ? Number(code) : undefined;
          const completed = { ...this.pending, finishedAt: this.clock(),
            exitCode: exitCode !== undefined && Number.isSafeInteger(exitCode) ? exitCode : undefined };
          this.state.blocks = this.state.blocks.map((block) => block.id === completed.id ? completed : block);
          this.pending = undefined;
        }
        this.state.phase = "direct";
        return true;
      }
      default: return false;
    }
  }
}

/** Folder reported by OSC 7 (file://host/path) as a native path, or null. */
export function parseOsc7Cwd(data: string): string | null {
  const match = /^file:\/\/[^/]*(\/.*)$/.exec(data.trim());
  if (!match) return null;
  let path = match[1];
  try { path = decodeURIComponent(path); } catch { /* raw paths may hold a literal % */ }
  path = path.replace(/^\/\/+/, "/");
  // "/D:/a/b" is a Windows drive path; MSYS "/d/a/b" too
  const drive = /^\/([A-Za-z]):?(\/.*)?$/.exec(path);
  if (drive && (path[2] === ":" || /^\/[A-Za-z](\/|$)/.test(path))) return `${drive[1].toUpperCase()}:${(drive[2] || "/").replace(/\//g, "\\")}`;
  return path;
}

/** Install process-local hooks only; no profile files or execution policies are changed. */
export function integrationCommand(shell: string): string | null {
  const name = shell.toLowerCase().replace(/.*[\\/]/, "").replace(/\.exe$/, "");
  if (name === "powershell" || name === "pwsh") {
    return String.raw`if (-not $global:__MaquinaOriginalPrompt) { $global:__MaquinaOriginalPrompt = $function:prompt; function global:prompt { $ok = $?; $ec = $global:LASTEXITCODE; if ($ok) { $status = 0 } elseif ($null -ne $ec -and $ec -ne 0) { $status = $ec } else { $status = 1 }; $esc = [char]27; [Console]::Write("$esc]133;D;$status$([char]7)$esc]133;A$([char]7)"); $loc = $executionContext.SessionState.Path.CurrentLocation; if ($loc.Provider.Name -eq 'FileSystem') { [Console]::Write("$esc]7;file://localhost/$($loc.ProviderPath -replace '\\','/')$([char]7)") }; $p = if ($global:__MaquinaOriginalPrompt) { & $global:__MaquinaOriginalPrompt } else { "PS $($executionContext.SessionState.Path.CurrentLocation)> " }; $global:LASTEXITCODE = $ec; "$p$esc]133;B$([char]7)" } }`;
  }
  if (name === "git-bash" || name === "bash") {
    return "if [[ -z \"${__MAQUINA_INTEGRATED:-}\" ]]; then __MAQUINA_INTEGRATED=1; PROMPT_COMMAND=('__maquina_status=$?; printf \"\\033]133;D;%s\\007\\033]7;file://localhost/%s\\007\" \"$__maquina_status\" \"$(pwd -W 2>/dev/null || pwd)\"' \"${PROMPT_COMMAND[@]}\"); PS1=$'\\033]133;A\\007'\"$PS1\"$'\\033]133;B\\007'; PS0=$'\\033]133;C\\007'\"$PS0\"; fi";
  }
  return null;
}
