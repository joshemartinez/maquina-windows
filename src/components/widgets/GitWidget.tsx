import React, { useEffect, useRef, useState } from "react";
import {
  GitBranch,
  GitCommit,
  GitFork,
  GitMerge,
  RefreshCw,
  Plus,
  Minus,
  Check,
  Sparkles,
  FolderGit2,
  Eye,
  Trash2,
  Layers,
  Copy,
  FolderOpen,
  Search,
  X,
} from "lucide-react";
import { WorkspaceNode } from "../../types/workspace";
import {
  getGitFileDiff,
  getGitRepoOverview,
  gitBranchDiff,
  gitCheckoutBranch,
  gitCommitChanges,
  GitFileStatus,
  gitInitRepo,
  gitMergeBranch,
  GitRepoOverview,
  gitWorktreeAdd,
  gitWorktreeRemove,
  gitWorktreeStats,
  WorktreeStats,
  gitStageAll,
  gitStageFile,
  gitUnstageFile,
} from "../../lib/tauriBridge";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { registerWorkspaceDiff } from "../../store/useWorkspaceDirectorStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { defaultChatConfig } from "../../lib/aiProviders";
import { currentLocale, t } from "../../lib/i18n";
import { toast } from "../../lib/toast";
import { ActionButton, EmptyHint, Segmented, Toolbar, ToolButton } from "../ui/kit";

interface Props {
  node: WorkspaceNode;
  workspaceRoot: string;
  onOpenFile?: (path: string) => void;
  onRevealCanvas?: () => void;
  active?: boolean;
}

const COMMIT_PREFIXES = ["feat:", "fix:", "refactor:", "chore:", "docs:"];

/** "hace 5 minutos" / "5 minutes ago" in the interface language (git's own %ar is always English). */
function relativeTime(ms: number): string {
  const diff = (ms - Date.now()) / 1000;
  const fmt = new Intl.RelativeTimeFormat(currentLocale(), { numeric: "auto" });
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ["second", 60],
    ["minute", 60],
    ["hour", 24],
    ["day", 7],
    ["week", 4.35],
    ["month", 12],
    ["year", Infinity],
  ];
  let value = diff;
  for (const [unit, size] of steps) {
    if (Math.abs(value) < size) return fmt.format(Math.round(value), unit);
    value /= size;
  }
  return "";
}

export const GitWidget: React.FC<Props> = ({ node, workspaceRoot, onOpenFile, onRevealCanvas, active = true }) => {
  const requestedPath = node.config.repoPath || workspaceRoot;
  const [overview, setOverview] = useState<GitRepoOverview | null>(null);
  // A subfolder resolves to its repository's top folder, where every git action must run
  const repoPath = overview?.root || requestedPath;
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<"changes" | "commits" | "worktrees">(
    "changes"
  );
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileFilter, setFileFilter] = useState("");
  const [diffText, setDiffText] = useState<string>("");
  const [commitMsg, setCommitMsg] = useState("");
  const [newBranchName, setNewBranchName] = useState("");
  const [newWorktreeBranch, setNewWorktreeBranch] = useState("");
  const [expandedCommit, setExpandedCommit] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [wtStats, setWtStats] = useState<Record<string, WorktreeStats>>({});
  const [reviewBranch, setReviewBranch] = useState<string | null>(null);
  const [reviewDiff, setReviewDiff] = useState("");
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // loadGit runs from async handlers: it must see the current selection, not the one captured at render time
  const selectedFileRef = useRef<string | null>(null);
  selectedFileRef.current = selectedFile;

  const createWorkspace = useWorkspaceStore((s) => s.createWorkspace);
  const addNode = useWorkspaceStore((s) => s.addNode);
  const addConnection = useWorkspaceStore((s) => s.addConnection);

  useEffect(() => {
    if (!active) return;
    const file = tab === "changes" && overview?.files.find((item) => item.path === selectedFile);
    const branch = tab === "worktrees" && reviewBranch;
    if (!file && !branch) return;
    return registerWorkspaceDiff(node.id, async () => {
      const text = branch
        ? await gitBranchDiff(repoPath, branch)
        : file ? await getGitFileDiff(repoPath, file.path, file.staged) : "";
      return text.trim() ? { title: `Git · ${branch || (file && file.path)}`, text } : undefined;
    });
  }, [active, node.id, overview, repoPath, reviewBranch, selectedFile, tab]);

  const loadGit = async () => {
    setLoading(true);
    try {
      const data = await getGitRepoOverview(requestedPath);
      setOverview(data);
      // Keep the selected file and refresh its diff (staging/committing changes it); fall back to the first
      const target =
        data.files.find((f) => f.path === selectedFileRef.current) ||
        data.files[0];
      if (target) {
        setSelectedFile(target.path);
        const d = await getGitFileDiff(data.root || requestedPath, target.path, target.staged);
        setDiffText(d);
      } else {
        setSelectedFile(null);
        setDiffText("");
      }
    } catch (err) {
      setStatusBanner(`Error Git: ${String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (active) void loadGit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedPath, active]);

  const handleSelectFile = async (filePath: string, staged: boolean) => {
    setSelectedFile(filePath);
    try {
      const d = await getGitFileDiff(repoPath, filePath, staged);
      setDiffText(d);
    } catch (err) {
      setDiffText(`Error cargando diff: ${String(err)}`);
    }
  };

  const handleToggleStage = async (
    filePath: string,
    currentlyStaged: boolean,
    e: React.MouseEvent
  ) => {
    e.stopPropagation();
    try {
      if (currentlyStaged) {
        await gitUnstageFile(repoPath, filePath);
      } else {
        await gitStageFile(repoPath, filePath);
      }
      await loadGit();
    } catch (err) {
      setStatusBanner(String(err));
    }
  };

  const handleStageAll = async () => {
    try {
      await gitStageAll(repoPath);
      await loadGit();
    } catch (err) {
      setStatusBanner(String(err));
    }
  };

  const handleCommit = async () => {
    if (!commitMsg.trim()) return;
    try {
      await gitCommitChanges(repoPath, commitMsg.trim());
      setCommitMsg("");
      setStatusBanner("Commit creado correctamente");
      setTimeout(() => setStatusBanner(null), 2500);
      await loadGit();
    } catch (err) {
      setStatusBanner(String(err));
    }
  };

  const applyCommitPrefix = (prefix: string) => {
    setCommitMsg((prev) => {
      const stripped = prev.replace(/^(feat|fix|refactor|chore|docs|style|test)(\([^)]+\))?:\s*/i, "");
      return `${prefix} ${stripped}`;
    });
  };

  const handleInitRepo = async () => {
    try {
      await gitInitRepo(repoPath);
      await loadGit();
    } catch (err) {
      setStatusBanner(String(err));
    }
  };

  const handleSwitchBranch = async (branch: string, create = false) => {
    if (!branch.trim()) return;
    try {
      await gitCheckoutBranch(repoPath, branch.trim(), create);
      setNewBranchName("");
      await loadGit();
    } catch (err) {
      setStatusBanner(String(err));
    }
  };

  const handleCreateWorktree = async (openWorkspaceAfter = false) => {
    const branch = newWorktreeBranch.trim();
    if (!branch) return;
    try {
      const wtPath = await gitWorktreeAdd(repoPath, branch);
      setNewWorktreeBranch("");
      flash(`Worktree creado en ${wtPath}`);
      await loadGit();
      if (openWorkspaceAfter) {
        createWorkspace(branch, wtPath, "git");
      }
    } catch (err) {
      setStatusBanner(String(err));
    }
  };

  // What every agent's branch has produced; refreshed whenever the list of worktrees changes or the tab opens
  const worktreeKey = overview?.worktrees.map((w) => `${w.path}|${w.branch}|${w.head}`).join(";") ?? "";
  useEffect(() => {
    if (tab !== "worktrees" || !overview || overview.worktrees.length < 2) return;
    let cancelled = false;
    gitWorktreeStats(
      repoPath,
      overview.worktrees.slice(1).map((w) => ({ path: w.path, branch: w.branch }))
    )
      .then((list) => {
        if (!cancelled) setWtStats(Object.fromEntries(list.map((st) => [st.path, st])));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, worktreeKey, repoPath]);

  const flash = (msg: string) => {
    setStatusBanner(msg);
    setTimeout(() => setStatusBanner(null), 3500);
  };

  const handleReview = async (branch: string) => {
    if (reviewBranch === branch) {
      setReviewBranch(null);
      return;
    }
    setReviewBranch(branch);
    setReviewDiff("Cargando…");
    try {
      setReviewDiff((await gitBranchDiff(repoPath, branch)) || "Esta rama no añade cambios respecto a la actual.");
    } catch (err) {
      setReviewDiff(`Error cargando diff: ${String(err)}`);
    }
  };

  const handleMerge = async (branch: string) => {
    try {
      await gitMergeBranch(repoPath, branch);
      flash(`${branch} fusionada en ${overview?.branch ?? "la rama actual"}`);
      setReviewBranch(null);
      await loadGit();
    } catch (err) {
      setStatusBanner(String(err));
    }
  };

  const handleRemoveWorktree = async (wt: { path: string; branch: string }) => {
    if (confirmRemove !== wt.path) {
      setConfirmRemove(wt.path);
      setTimeout(() => setConfirmRemove((cur) => (cur === wt.path ? null : cur)), 3500);
      return;
    }
    setConfirmRemove(null);
    try {
      // The first attempt is the safe one (keeps an unmerged branch); force only when git refuses
      let note: string;
      try {
        note = await gitWorktreeRemove(repoPath, wt.path, wt.branch, false);
      } catch {
        note = await gitWorktreeRemove(repoPath, wt.path, wt.branch, true);
      }
      flash(note);
      if (reviewBranch === wt.branch) setReviewBranch(null);
      await loadGit();
    } catch (err) {
      setStatusBanner(String(err));
    }
  };

  const sendDiffToAi = () => {
    const aiId = addNode("ai-agent", {
      title: "Revisor de Git IA",
      x: node.x + node.width + 24,
      y: node.y,
      config: {
        agentMode: "api",
        ...defaultChatConfig(useSettingsStore.getState().providers),
        chatHistory: [],
      },
    });
    if (onRevealCanvas) onRevealCanvas();
    else addConnection(node.id, aiId, "git-diff");
    const prompt = `${t("Revisa este diff de Git y sugiere un mensaje de commit (Conventional Commits) además de posibles mejoras:")}\n\`\`\`diff\n${(
      diffText || t("Sin cambios seleccionados")
    ).slice(0, 3000)}\n\`\`\``;
    // sent as soon as the new chat mounts, with the provider chosen in Ajustes
    useWorkspaceStore.getState().dispatchTextToAi(prompt, true, aiId);
  };

  const openFileInWidget = (relPath: string) => {
    const cleanRepo = repoPath.replace(/[\\/]+$/, "");
    const fullPath = `${cleanRepo}/${relPath}`;
    if (onOpenFile) { onOpenFile(fullPath); return; }
    addNode("files", {
      title: relPath.split("/").pop() || "Archivos",
      x: node.x + node.width + 24,
      y: node.y,
      config: {
        currentPath: repoPath,
        selectedFile: fullPath,
      },
    });
  };

  const copyText = async (text: string, msg = "Copiado") => {
    try {
      await navigator.clipboard.writeText(text);
      toast(msg, "info", 1400);
    } catch {
      // clipboard unavailable
    }
  };

  const statusLetter = (f: GitFileStatus) => {
    const s = f.index_status !== " " ? f.index_status : f.worktree_status;
    return s || "M";
  };

  const statusTone = (letter: string) => {
    if (letter === "A" || letter === "?") return "text-emerald-400";
    if (letter === "D") return "text-red-400";
    return "text-amber-400";
  };

  if (overview && !overview.is_repo) {
    return (
      <div className="flex flex-col h-full w-full bg-black">
        <EmptyHint
          icon={<FolderGit2 className="w-7 h-7" strokeWidth={1.4} />}
          title="Esta carpeta no tiene un repositorio Git"
        >
          <span className="font-mono text-neutral-400">{repoPath}</span>
        </EmptyHint>
        <div className="pb-6 flex justify-center">
          <ActionButton onClick={handleInitRepo}>Inicializar repositorio</ActionButton>
        </div>
      </div>
    );
  }

  const filteredFiles = (overview?.files ?? []).filter((f) =>
    !fileFilter.trim()
      ? true
      : f.path.toLowerCase().includes(fileFilter.trim().toLowerCase())
  );

  return (
    <div className="flex flex-col h-full w-full bg-black text-white text-xs">
      <Toolbar>
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5 font-mono text-xs text-neutral-200 truncate">
            <GitBranch className="w-3 h-3 text-neutral-500" />
            {overview?.branch || "main"}
          </span>

          <Segmented
            value={tab}
            onChange={setTab}
            options={[
              { value: "changes", label: `Cambios${overview?.files.length ? ` ${overview.files.length}` : ""}` },
              { value: "commits", label: "Historial" },
              { value: "worktrees", label: "Ramas" },
            ]}
          />
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <ToolButton
            onClick={sendDiffToAi}
            icon={<Sparkles className="w-3.5 h-3.5" />}
            title="Pedir a un agente IA que revise el diff y proponga un mensaje de commit"
          />
          <ToolButton
            onClick={loadGit}
            icon={<RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />}
            title="Actualizar"
          />
        </div>
      </Toolbar>

      {statusBanner && (
        <div className="px-3 py-1.5 bg-neutral-900 border-b border-neutral-800 text-neutral-200 text-[11px] flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 truncate">
            <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span className="truncate">{statusBanner}</span>
          </span>
          <button
            onClick={() => setStatusBanner(null)}
            className="text-neutral-500 hover:text-white cursor-pointer"
            aria-label="Descartar"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {tab === "changes" && (
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <div className="w-[44%] min-w-[170px] border-r border-neutral-800 flex flex-col min-h-0">
            <div className="flex items-center justify-between px-2.5 h-8 shrink-0 border-b border-neutral-800">
              <span className="text-[11px] text-neutral-500">Modificados</span>
              <button
                onClick={handleStageAll}
                className="text-[11px] text-neutral-400 hover:text-white flex items-center gap-1 cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-3 h-3" /> Añadir todo
              </button>
            </div>

            {(overview?.files.length ?? 0) > 3 && (
              <div className="flex items-center gap-1.5 px-2.5 h-7 border-b border-neutral-900 bg-neutral-950/60">
                <Search className="w-3 h-3 text-neutral-600 shrink-0" />
                <input
                  type="text"
                  value={fileFilter}
                  onChange={(e) => setFileFilter(e.target.value)}
                  placeholder="Filtrar archivos…"
                  onMouseDown={(e) => e.stopPropagation()}
                  className="w-full bg-transparent text-[11px] text-white focus:outline-none placeholder:text-neutral-600"
                />
                {fileFilter && (
                  <button
                    type="button"
                    onClick={() => setFileFilter("")}
                    className="text-neutral-500 hover:text-white cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            )}

            <div className="flex-1 overflow-y-auto p-1">
              {filteredFiles.map((f) => {
                const active = selectedFile === f.path;
                const letter = statusLetter(f);
                return (
                  <div
                    key={f.path}
                    onClick={() => handleSelectFile(f.path, f.staged)}
                    className={`group flex items-center justify-between gap-1.5 px-2 h-7 rounded cursor-pointer ${
                      active ? "bg-neutral-800 text-white" : "hover:bg-neutral-900 text-neutral-300"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`w-3 text-center font-mono text-[11px] ${statusTone(letter)}`}>{letter}</span>
                      <span className="truncate text-xs" title={f.path}>
                        {f.path}
                      </span>
                      {f.staged && <span className="text-[10px] text-neutral-500 shrink-0">listo</span>}
                    </div>

                    <div className="hidden group-hover:flex items-center gap-0.5 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void copyText(f.path, "Ruta copiada");
                        }}
                        className="w-5 h-5 flex items-center justify-center rounded text-neutral-400 hover:text-white hover:bg-neutral-700/60 cursor-pointer"
                        title="Copiar ruta del archivo"
                      >
                        <Copy className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openFileInWidget(f.path);
                        }}
                        className="w-5 h-5 flex items-center justify-center rounded text-neutral-400 hover:text-white hover:bg-neutral-700/60 cursor-pointer"
                        title="Abrir archivo en visor de archivos"
                      >
                        <FolderOpen className="w-3 h-3" />
                      </button>
                      <button
                        onClick={(e) => handleToggleStage(f.path, f.staged, e)}
                        className="w-5 h-5 flex items-center justify-center rounded text-neutral-400 hover:text-white hover:bg-neutral-700/60 cursor-pointer"
                        title={f.staged ? "Quitar de la preparación" : "Preparar para commit"}
                      >
                        {f.staged ? <Minus className="w-3 h-3" /> : <Plus className="w-3 h-3" />}
                      </button>
                    </div>
                  </div>
                );
              })}

              {overview?.files.length === 0 && (
                <div className="p-6 text-center text-neutral-600 text-[11px]">Sin cambios pendientes</div>
              )}
            </div>

            <div className="p-2 border-t border-neutral-800 flex flex-col gap-1.5">
              <div className="flex flex-wrap gap-1">
                {COMMIT_PREFIXES.map((prefix) => (
                  <button
                    key={prefix}
                    type="button"
                    onClick={() => applyCommitPrefix(prefix)}
                    className="h-5 rounded border border-neutral-800 bg-neutral-950 px-1.5 font-mono text-[10px] text-neutral-400 hover:border-neutral-600 hover:text-white cursor-pointer"
                  >
                    {prefix}
                  </button>
                ))}
              </div>
              <input
                type="text"
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    handleCommit();
                  }
                }}
                onMouseDown={(e) => e.stopPropagation()}
                placeholder="Mensaje del commit"
                className="w-full h-7 bg-black border border-neutral-800 focus:border-neutral-600 rounded px-2 text-xs text-white focus:outline-none placeholder:text-neutral-600"
              />
              <ActionButton onClick={handleCommit} disabled={!commitMsg.trim()} icon={<Check className="w-3.5 h-3.5" />}>
                Commit
              </ActionButton>
            </div>
          </div>

          <div className="flex-1 flex flex-col min-w-0 bg-black" onMouseDown={(e) => e.stopPropagation()}>
            {selectedFile && (
              <div className="flex items-center justify-between gap-2 px-3 h-8 shrink-0 border-b border-neutral-800 bg-neutral-950/60">
                <span className="font-mono text-[11px] text-neutral-300 truncate">{selectedFile}</span>
                <div className="flex items-center gap-1 shrink-0">
                  <ToolButton
                    onClick={() => void copyText(selectedFile, "Ruta copiada")}
                    icon={<Copy className="w-3 h-3" />}
                    title="Copiar ruta"
                  />
                  <ToolButton
                    onClick={() => openFileInWidget(selectedFile)}
                    icon={<FolderOpen className="w-3 h-3" />}
                    title="Abrir archivo"
                  >
                    Abrir archivo
                  </ToolButton>
                </div>
              </div>
            )}
            <div className="flex-1 overflow-auto py-1.5 font-mono text-[11px]">
              {diffText ? (
                diffText.split("\n").map((line, i) => {
                  let cls = "text-neutral-400";
                  if (line.startsWith("+") && !line.startsWith("+++")) {
                    cls = "bg-emerald-500/10 text-[var(--terminal-ansi-green,#2f9e5f)]";
                  } else if (line.startsWith("-") && !line.startsWith("---")) {
                    cls = "bg-red-500/10 text-[var(--terminal-ansi-red,#d04a3a)]";
                  } else if (line.startsWith("@@")) {
                    cls = "text-neutral-500 bg-neutral-900/70";
                  } else if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ")) {
                    cls = "text-neutral-500";
                  }
                  return (
                    <div key={i} className={`px-3 whitespace-pre leading-[1.55] ${cls}`}>
                      {line || " "}
                    </div>
                  );
                })
              ) : (
                <EmptyHint title="Elige un archivo">Verás aquí los cambios línea por línea.</EmptyHint>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === "commits" && (
        <div className="flex-1 overflow-y-auto p-1.5 bg-black space-y-1">
          {overview?.commits.map((c) => {
            const expanded = expandedCommit === c.hash;
            return (
              <div
                key={c.hash}
                className={`rounded border transition-colors ${
                  expanded ? "border-neutral-700 bg-neutral-950" : "border-transparent hover:bg-neutral-900/70"
                }`}
              >
                <div
                  onClick={() => setExpandedCommit(expanded ? null : c.hash)}
                  className="flex items-start gap-3 px-2.5 py-1.5 cursor-pointer"
                >
                  <GitCommit className="w-3.5 h-3.5 mt-0.5 text-neutral-600 shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`text-xs text-neutral-100 ${expanded ? "" : "truncate"}`}>{c.subject}</span>
                      {c.refs && (
                        <span className="font-mono text-[10px] px-1.5 h-4 inline-flex items-center rounded bg-neutral-900 border border-neutral-800 text-neutral-400 shrink-0">
                          {c.refs}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-neutral-500 mt-0.5">
                      <span className="font-mono">{c.short_hash}</span> · {c.author} · {c.timestamp ? relativeTime(c.timestamp * 1000) : c.date}
                    </div>
                  </div>
                </div>

                {expanded && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-neutral-800 px-3 py-2 text-[11px]">
                    <span className="font-mono text-neutral-400 truncate">{c.hash}</span>
                    <div className="flex items-center gap-1">
                      <ToolButton
                        onClick={() => void copyText(c.hash, "Hash copiado")}
                        icon={<Copy className="w-3 h-3" />}
                        className="border border-neutral-800"
                      >
                        Copiar hash
                      </ToolButton>
                      <ToolButton
                        onClick={() => handleSwitchBranch(c.hash, false)}
                        icon={<GitBranch className="w-3 h-3" />}
                        className="border border-neutral-800"
                        title="Hacer checkout a este commit"
                      >
                        Checkout
                      </ToolButton>
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {overview?.commits.length === 0 && <EmptyHint title="Aún no hay commits" />}
        </div>
      )}

      {tab === "worktrees" && (
        <div className="flex-1 overflow-y-auto p-3 space-y-5 bg-black">
          <section className="space-y-2">
            <h4 className="text-[11px] text-neutral-500 flex items-center gap-1.5">
              <GitBranch className="w-3 h-3" /> Ramas locales
            </h4>

            <div className="flex gap-1.5">
              <input
                type="text"
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleSwitchBranch(newBranchName, true)}
                placeholder="nombre-de-la-rama"
                className="flex-1 h-7 bg-neutral-950 border border-neutral-800 rounded px-2 font-mono text-xs text-white focus:outline-none focus:border-neutral-600 placeholder:text-neutral-600"
              />
              <ToolButton
                onClick={() => handleSwitchBranch(newBranchName, true)}
                disabled={!newBranchName.trim()}
                className="!h-7 border border-neutral-800"
              >
                Crear rama
              </ToolButton>
            </div>

            <div className="flex flex-wrap gap-1">
              {overview?.branches.map((b) => (
                <button
                  key={b}
                  onClick={() => handleSwitchBranch(b, false)}
                  className={`h-6 px-2 rounded font-mono text-[11px] border cursor-pointer ${
                    overview.branch === b
                      ? "bg-neutral-800 border-neutral-600 text-white"
                      : "border-neutral-800 text-neutral-400 hover:text-white hover:bg-neutral-900"
                  }`}
                >
                  {b}
                </button>
              ))}
            </div>
          </section>

          <section className="space-y-2">
            <h4 className="text-[11px] text-neutral-500 flex items-center gap-1.5">
              <GitFork className="w-3 h-3" /> Worktrees para agentes en paralelo
            </h4>

            <div className="flex gap-1.5">
              <input
                type="text"
                value={newWorktreeBranch}
                onChange={(e) => setNewWorktreeBranch(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleCreateWorktree(false)}
                placeholder="agente/nueva-tarea"
                className="flex-1 h-7 bg-neutral-950 border border-neutral-800 rounded px-2 font-mono text-xs text-white focus:outline-none focus:border-neutral-600 placeholder:text-neutral-600"
              />
              <ToolButton
                onClick={() => handleCreateWorktree(false)}
                disabled={!newWorktreeBranch.trim()}
                icon={<Plus className="w-3 h-3" />}
                className="!h-7 border border-neutral-800"
              >
                Crear worktree
              </ToolButton>
              <ToolButton
                onClick={() => handleCreateWorktree(true)}
                disabled={!newWorktreeBranch.trim()}
                icon={<Layers className="w-3 h-3" />}
                className="!h-7 border border-neutral-800"
                title="Crear worktree y abrirlo en un espacio de trabajo nuevo"
              >
                Crear y abrir
              </ToolButton>
            </div>

            <div className="space-y-1.5">
              {overview?.worktrees.map((wt, index) => {
                const st = wtStats[wt.path];
                const isMain = index === 0;
                const reviewing = reviewBranch === wt.branch;
                return (
                  <div key={wt.path} className="rounded-md bg-neutral-950 border border-neutral-800">
                    <div className="flex items-center justify-between gap-3 px-3 py-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs text-neutral-100">{wt.branch}</span>
                          <span className="font-mono text-[11px] text-neutral-600">{wt.head}</span>
                          {isMain && <span className="text-[10px] text-neutral-500">principal</span>}
                        </div>
                        <div className="font-mono text-[11px] text-neutral-500 truncate mt-0.5">{wt.path}</div>
                        {!isMain && st && (
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] text-neutral-500">
                            <span>
                              {st.ahead} {st.ahead === 1 ? "commit" : "commits"}
                            </span>
                            <span>
                              {st.files} {st.files === 1 ? "archivo" : "archivos"}
                            </span>
                            <span className="text-emerald-400">+{st.insertions}</span>
                            <span className="text-red-400">−{st.deletions}</span>
                            {st.dirty > 0 && <span className="text-amber-400">{`${st.dirty} sin commit`}</span>}
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {!isMain && (
                          <>
                            <ToolButton
                              onClick={() => handleReview(wt.branch)}
                              icon={<Eye className="w-3.5 h-3.5" />}
                              className={`border border-neutral-800 ${reviewing ? "!bg-neutral-800 !text-white" : ""}`}
                              title="Ver lo que esta rama añade"
                            >
                              Revisar
                            </ToolButton>
                            <ToolButton
                              onClick={() => handleMerge(wt.branch)}
                              icon={<GitMerge className="w-3.5 h-3.5" />}
                              className="border border-neutral-800"
                              title={`Fusionar en ${overview?.branch ?? "la rama actual"}`}
                              disabled={!!st && st.ahead === 0}
                            >
                              Fusionar
                            </ToolButton>
                          </>
                        )}
                        <ToolButton
                          onClick={() => createWorkspace(wt.branch, wt.path, "git")}
                          icon={<Layers className="w-3.5 h-3.5" />}
                          className="border border-neutral-800"
                          title="Abrir este worktree en un workspace nuevo"
                        >
                          Abrir
                        </ToolButton>
                        {!isMain && (
                          <ToolButton
                            onClick={() => handleRemoveWorktree(wt)}
                            icon={<Trash2 className="w-3.5 h-3.5" />}
                            className={`border ${
                              confirmRemove === wt.path ? "border-red-500/60 !text-red-400" : "border-neutral-800"
                            }`}
                            title="Eliminar el worktree y su rama"
                          >
                            {confirmRemove === wt.path ? "¿Seguro?" : ""}
                          </ToolButton>
                        )}
                      </div>
                    </div>
                    {reviewing && (
                      <pre className="max-h-56 overflow-auto border-t border-neutral-800 px-3 py-2 font-mono text-[11px] leading-snug">
                        {reviewDiff.split("\n").map((line, i) => (
                          <div
                            key={i}
                            className={
                              line.startsWith("+") && !line.startsWith("+++")
                                ? "text-[var(--terminal-ansi-green,#2f9e5f)]"
                                : line.startsWith("-") && !line.startsWith("---")
                                ? "text-[var(--terminal-ansi-red,#d04a3a)]"
                                : line.startsWith("@@")
                                ? "text-[var(--terminal-ansi-blue,#3f82d4)]"
                                : "text-neutral-400"
                            }
                          >
                            {line || " "}
                          </div>
                        ))}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
