import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentTimelineItem, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { foldText, redactSecrets } from "../shared/activity";
import type { WorkEvidence } from "../shared/autonomy";
import type { Bot } from "../shared/bot";
import { botHome } from "./chat";
import { safeFileParts } from "./files";

const MAX_FILES = 48;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const sensitive = /(?:\b(?:Bearer|Basic)\s|(?:token|api[-_]?key|cookie|authorization|password|passwd|secret|pm_v4_session)["']?\s*[:=]|--(?:password|token|api-key|secret)\s|:\/\/[^\s/]*@|https?:\/\/\S{0,2048}[?#]|-----BEGIN [\w ]*PRIVATE KEY)/i;
class CandidateError extends Error {}

function candidatePath(root: string, label: string, index: number): string {
  const invalid = () => new CandidateError(`Candidate ${index} needs a workspace-relative file path without links, credentials or traversal.`);
  if (label.length > 1024 || label !== label.trim() || /[:\p{Cc}]/u.test(label) || sensitive.test(label) || redactSecrets(label) !== label) throw invalid();
  try { return join(root, ...safeFileParts(label)); }
  catch { throw invalid(); } // safeFileParts includes its untrusted argument in the error.
}

async function hashFile(path: string, index: number, remaining: number, buffer: Buffer) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || await realpath(path) !== path) {
    throw new CandidateError(`Candidate ${index} must be a regular file in the workspace, without links.`);
  }
  const size = Number(before.size);
  if (size > MAX_FILE_BYTES || size > remaining) {
    throw new CandidateError(`Candidate ${index} exceeds the limit of 8 MiB per file or 32 MiB per delivery.`);
  }
  const changed = () => new CandidateError(`Candidate ${index} changed while being read. Capture the finished version again.`);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat({ bigint: true });
    if (current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs) throw changed();
    // O_NOFOLLOW only protects the last component. Check the opened object too if a parent was swapped.
    if (process.platform === "linux" && await readlink(`/proc/self/fd/${file.fd}`) !== path) throw changed();
    const hash = createHash("sha256");
    let bytes = 0;
    while (bytes < size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(size - bytes, buffer.length));
      if (!bytesRead) throw changed();
      hash.update(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
    }
    const after = await lstat(path, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs || await realpath(path) !== path) throw changed();
    return { size, revision: hash.digest("hex") };
  } finally { await file.close(); }
}

/** Use the same local target as startBotChat, including for local work by a remote-private bot. */
export async function captureFiles(bot: Bot, files: readonly string[]): Promise<WorkEvidence[]> {
  const configured = bot.execution?.mode === "remote-private" ? bot.execution.localDirectory : bot.execution?.directory;
  const directory = configured ?? botHome(bot.id);
  return captureWorkspaceFiles(directory, files);
}

export async function captureWorkspaceFiles(directory: string, files: readonly string[]): Promise<WorkEvidence[]> {
  if (!files.length || files.length > MAX_FILES) throw new CandidateError(`List between 1 and ${MAX_FILES} candidate files.`);
  if (new Set(files).size !== files.length) throw new CandidateError("List each candidate file only once.");
  const root = resolve(directory);
  if (!isAbsolute(directory) || (directory !== root && directory.replace(/[/\\]+$/, "") !== root)) {
    throw new CandidateError("Choose the exact absolute execution directory before capturing files.");
  }
  // A reviewer with an identical copy in a different workspace did not inspect this candidate.
  const detail = `workspace:${createHash("sha256").update(root).digest("hex")}`;
  const evidence: WorkEvidence[] = [];
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let remaining = MAX_TOTAL_BYTES;
  for (const [i, label] of files.entries()) {
    const path = candidatePath(root, label, i + 1);
    try {
      const { size, revision } = await hashFile(path, i + 1, remaining, buffer);
      remaining -= size;
      evidence.push({ kind: "file", label, revision, detail });
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) throw error;
      throw new CandidateError(`Cannot read candidate ${i + 1}. Check the execution directory, file and permissions.`);
    }
  }
  return evidence;
}

export async function verifyFiles(bot: Bot, evidence: readonly WorkEvidence[]): Promise<boolean> {
  const candidates = evidence.filter(item => item.kind === "file");
  if (!candidates.length || candidates.length > MAX_FILES || candidates.some(item => !item.revision || !item.detail)) return false;
  try {
    const actual = await captureFiles(bot, candidates.map(item => item.label));
    return actual.every((file, i) => file.revision === candidates[i]!.revision && file.detail === candidates[i]!.detail);
  } catch (error) {
    if (error instanceof CandidateError) return false;
    throw error;
  }
}

const MAX_COMMANDS = 12;
const MAX_SOURCES = 8;
const COMPLETED = "Completed · ";

function brief(value: string, limit: number): string {
  if (sensitive.test(value)) return "[redacted]";
  return foldText(redactSecrets(value).replace(/\p{Cc}/gu, " "), limit);
}

// OpenCode v2 projects the shell's text into detail.output, not a second raw result.
// A completed tool can still report a failed process in metadata or at the end of its output.
function shellReceipt(item: ToolCallTimelineItem): WorkEvidence | undefined {
  const d = item.detail;
  if (d.type !== "shell" || !/^(?:shell|bash|exec_command|powershell)$/i.test(item.name) ||
      d.command.length > 8192 || !d.command.trim() || !d.output || d.output.length > 65536) return;
  const output = stripVTControlCharacters(d.output).replace(/[^\P{Cc}\t\n\r]/gu, "").trim();
  if (!output || /^(?:\(no output\)|\[image\])$/i.test(output)) return;
  const meta = item.metadata;
  let exit: number | undefined;
  let failed = !!(meta?.error || meta?.signal || meta?.timedOut || meta?.timed_out || meta?.interrupted || meta?.success === false);
  function observe(code: unknown) {
    if (code == null) return;
    const number = typeof code === "string" && /^[+-]?\d+$/.test(code) ? Number(code) : code;
    if (typeof number !== "number" || !Number.isSafeInteger(number)) { failed = true; return; }
    if (number !== 0) failed = true;
    if (!exit) exit = number;
  }
  observe(d.exitCode);
  observe(meta?.exit);
  observe(meta?.exitCode);
  observe(meta?.exit_code);
  for (const match of output.matchAll(/\b(?:exit(?:ed)?(?:\s+with)?(?:[\s_-]*(?:code|status))?|return[_ -]?code)[\s"':=>(]*([+-]?\d+)\b/gi)) observe(match[1]);
  // A labelled counter belongs to the number after it: "passed=14 failed=0".
  if (/\b(?:[1-9]\d* (?:tests? )?failed\b(?!\s*[:=])|failed\s*[:=]\s*[1-9]\d*\b)/i.test(output)) failed = true;
  if (/\b(?:non[- ]?zero (?:exit|status|return)|timed out|killed by signal|exited with signal|command failed)\b|^(?:FAIL(?:ED)?\b(?!\s*[:=]\s*0\b)|Error:)|…\[truncated /im.test(output)) failed = true;
  const status = failed ? "Failed · " : COMPLETED;
  const detail = `${status}${exit === undefined ? "" : `exit ${exit} · `}${brief(output, 300)}`;
  const revision = createHash("sha256").update(d.command).update("\0").update(d.output).digest("hex");
  return { kind: "command", label: brief(d.command, 160), revision, detail };
}

/** Read the server-generated outcome, never a success claim in the command or its output. */
export function commandPassed(evidence: WorkEvidence): boolean {
  return evidence.kind === "command" && !!evidence.label && /^[a-f0-9]{64}$/.test(evidence.revision ?? "") &&
    !!evidence.detail?.startsWith(COMPLETED) && evidence.detail.length > COMPLETED.length;
}

function sourceUrl(value: string): string | undefined {
  if (value.length > 2048) return;
  let url: URL;
  try { url = new URL(value); } catch { return; }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return;
  const label = url.origin + url.pathname;
  if (label.length <= 400 && !sensitive.test(label) && redactSecrets(label) === label) return label;
}

/** Receipts come only from the latest projected tool state, never messages or tool inputs alone. */
export function collectToolEvidence(items: readonly AgentTimelineItem[]): WorkEvidence[] {
  const evidence: WorkEvidence[] = [];
  const calls = new Set<string>();
  const sources = new Set<string>();
  let commands = 0;
  function source(url: string, title?: string) {
    const label = sourceUrl(url);
    if (!label || sources.has(label)) return;
    sources.add(label);
    evidence.push({ kind: "source", label, ...(title ? { detail: brief(title.slice(0, 2048), 160) } : {}) });
  }
  const first = Math.max(0, items.length - 256);
  for (let i = items.length - 1; i >= first; i--) {
    const item = items[i]!;
    if (item.type === "user_message") break;
    if (item.type !== "tool_call" || item.callId.length > 512 || !item.callId.trim() || calls.has(item.callId)) continue;
    calls.add(item.callId);
    if (item.status !== "completed" || item.error !== null) continue;
    const d = item.detail;
    if (d.type === "shell" && commands < MAX_COMMANDS) {
      const receipt = shellReceipt(item);
      if (receipt) { evidence.push(receipt); commands++; }
    } else if (d.type === "fetch" && sources.size < MAX_SOURCES && (d.code === undefined || (d.code >= 200 && d.code < 300)) &&
        (d.result?.slice(0, 4096).trim() || (d.bytes ?? 0) > 0)) {
      source(d.url);
    } else if (d.type === "unknown" && /^web_?fetch$/i.test(item.name) && sources.size < MAX_SOURCES &&
        typeof d.output === "string" && d.output.slice(0, 4096).trim() &&
        d.input && typeof d.input === "object" && "url" in d.input && typeof d.input.url === "string") {
      // The OpenCode projection preserves input and output for fetches without a canonical detail.
      source(d.input.url);
    } else if (d.type === "search" && d.webResults) {
      for (let n = 0; n < Math.min(d.webResults.length, 16) && sources.size < MAX_SOURCES; n++) {
        const { url, title } = d.webResults[n]!;
        source(url, title);
      }
    }
    if (commands === MAX_COMMANDS && sources.size === MAX_SOURCES) break;
  }
  return evidence.reverse();
}
