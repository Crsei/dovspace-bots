import { relative, resolve } from "node:path";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { CodingWork } from "../shared/coding";
import { captureWorkspaceFiles, collectToolEvidence, commandPassed } from "./autonomy-evidence";

// Show failed checks too, but only the most recent shell outcome following the
// last edit can support manual review. Never parse claims from assistant text.
export async function codingEvidence(work: CodingWork, items: AgentTimelineItem[], idle: boolean) {
  const lastEdit = items.findLastIndex(item => item.type === "tool_call" &&
    (item.detail.type === "edit" || item.detail.type === "write"));
  const receipts = collectToolEvidence(items.slice(lastEdit + 1)).slice(-6);
  // Keep file contents and raw console output in the original session.
  const evidence = receipts.map(e => {
    if (e.kind !== "command") return e.label;
    const outcome = e.detail?.match(/^(?:Completed|Failed)(?: · exit -?\d+)?/)?.[0];
    return [e.label, outcome].filter(Boolean).join(" · ");
  });
  const touched = new Set<string>();
  let checked = false;
  const shell = items.slice(lastEdit + 1).findLast(item => item.type === "tool_call" && item.detail.type === "shell");
  if (shell?.type === "tool_call" && shell.detail.type === "shell") {
    const receipt = collectToolEvidence([shell])[0];
    const codes = [shell.detail.exitCode, shell.metadata?.exit, shell.metadata?.exitCode, shell.metadata?.exit_code];
    checked = !!receipt && commandPassed(receipt) && codes.some(code => code === 0 || code === "0");
  }
  for (const item of items) {
    if (item.type !== "tool_call" || item.status !== "completed" || item.error !== null) continue;
    const d = item.detail;
    if (d.type === "edit" || d.type === "write" || (d.type === "read" && work.target.mode === "inspect")) {
      const path = relative(work.target.directory, resolve(work.target.directory, d.filePath));
      // OpenCode also emits a read for a directory listing.
      if (d.type !== "read" || path) touched.add(path);
    }
  }
  const previous = work.files ?? [];
  let files = previous;
  let changed = work.changed ?? false;
  if (idle && (previous.length || touched.size)) {
    const paths = [...new Set([...previous.map(file => file.path), ...touched])];
    try {
      const captured = await captureWorkspaceFiles(work.target.directory, paths);
      const current = captured.map(e => ({ path: e.label, revision: e.revision! }));
      // A confirmed follow-up can change the files it actually edited.
      // Freeze the result at the first idle observation of that turn.
      changed ||= previous.some((file, i) => file.revision !== current[i]?.revision &&
        (work.state === "review" || !touched.has(file.path)));
      if (!changed) files = current;
    } catch {
      changed = true;
    }
  }
  const reviewable = idle && !changed && (work.target.mode === "inspect"
    ? files.length > 0 || receipts.some(e => e.kind === "source")
    : checked);
  return { evidence, files, changed, reviewable };
}
