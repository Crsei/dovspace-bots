import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, realpath, rm, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { z } from "zod";
import { DEFAULT_CHANGE_THRESHOLD, type PersonalCode } from "../shared/code-profile";
import { redactSecrets } from "../shared/activity";
import { readRegularText, missingFile } from "./files";
import { gitSource } from "./code-source";
import { digest, sha } from "./code-events";
import type { PaseoApi } from "./host";
import type { CodeCheckpoint, CodeReading } from "./code-evidence";

export interface ChangeCounts {
  added: number;
  deleted: number;
  files: number;
}
const run = promisify(execFile);
const baselineSchema = z.object({ head: sha, dirty: z.array(z.tuple([z.string(), z.string()])) });
type Baseline = z.infer<typeof baselineSchema>;
type Git = Awaited<ReturnType<typeof gitSource>>["git"];
const MAX_BYTES = 1_500_000;

// Only line fingerprints for dirty files are retained. Committed files are read from the prior tree.
function checkpoint(state: Baseline, at: Date): CodeCheckpoint {
  const packed = gzipSync(JSON.stringify(state)).toString("base64");
  if (packed.length > 1_000_000)
    throw new Error("Change snapshot too large. Narrow the Git workspace.");
  return { baseline: packed, through: at.toISOString(), fingerprint: digest(state) };
}
function restore(previous: CodeCheckpoint | undefined, head: string): Baseline {
  if (!previous?.baseline) return { head, dirty: [] };
  const raw = gunzipSync(Buffer.from(previous.baseline, "base64"), { maxOutputLength: 4_000_000 });
  const saved = baselineSchema.parse(JSON.parse(raw.toString()));
  if (digest(saved) !== previous.fingerprint) throw new Error("Inconsistent code checkpoint.");
  return saved;
}
function sourceFile(path: string) {
  return (
    /\.(?:[cm]?[jt]sx?|py|go|rs|java|kts?|swift|rb|php|vue|svelte|css|scss|less|html|sql|sh|[ch](?:pp)?|cs)$/i.test(
      path,
    ) &&
    !/(?:^|\/)(?:\.|node_modules\/|vendor\/|dist\/|out\/|build\/|artifacts\/|coverage\/|generated\/|qa-evidence\/|__snapshots__\/)/i.test(
      path,
    ) &&
    !/(?:^|\/)(?:secrets?|credentials?|private[-_]key)(?:\.|\/)|\.(?:generated|min|bundle|snap)\.|[\\\r\n]/i.test(
      path,
    )
  );
}
function lines(text: string) {
  if (!text) return [];
  if (text.includes("\0") || text.includes("\ufffd"))
    throw new Error("Unsupported source encoding in Git snapshot.");
  return text.replaceAll("\r\n", "\n").replace(/\n$/, "").split("\n");
}
function signature(rows: string[]) {
  return rows.map((line) => digest(line).slice(0, 20) + "\n").join("");
}
async function currentFile(root: string, path: string) {
  const file = join(root, path);
  const info = await lstat(file).catch((e) => {
    if (!missingFile(e)) throw e;
    return null;
  });
  if (!info) return [];
  if (!info.isFile() || info.nlink !== 1 || (await realpath(file)) !== file)
    throw new Error("Unsafe source file skipped. Verify the workspace.");
  const text = await readRegularText(file, MAX_BYTES);
  if (text === null) throw new Error("The workspace changed during the scan.");
  return lines(text);
}
async function committedFile(git: Git, head: string, path: string) {
  const match = await git("ls-tree", "-z", head, "--", ":(literal)" + path);
  if (!match) return "";
  if (!/^100(?:644|755) blob /.test(match)) throw new Error("Unsupported Git entry.");
  return signature(lines(await git("cat-file", "blob", head + ":" + path)));
}

// Compare line IDs with Git's diff algorithm outside the user's checkout, including untracked files.
async function diffLines(before: string[], after: string[]) {
  const temp = await mkdtemp(join(tmpdir(), "bots-lines-"));
  try {
    for (const [dir, files] of [
      ["a", before],
      ["b", after],
    ] as const) {
      await mkdir(join(temp, dir));
      await Promise.all(
        files.map((text, index) =>
          writeFile(join(temp, dir, String(index)), text, { mode: 0o600 }),
        ),
      );
    }
    try {
      await run(
        "git",
        [
          "diff",
          "--no-index",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--no-renames",
          "--src-prefix=old/",
          "--dst-prefix=new/",
          "-U0",
          "a",
          "b",
        ],
        {
          cwd: temp,
          timeout: 10000,
          maxBuffer: 12_000_000,
          env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        },
      );
      return "";
    } catch (error) {
      const failure = error as { code?: number; stdout?: string };
      if (failure.code === 1 && typeof failure.stdout === "string") return failure.stdout;
      throw new Error("Unable to compare code snapshots.", { cause: error });
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// Keep only identifiers, never literal values or source lines.
function names(line: string) {
  const code = line.replace(/(["'`]).*?\1/g, "").trim();
  if (/^(?:\/\/|\*|\/\*|#|import )/.test(code)) return [];
  return Array.from(
    code.matchAll(
      /\b(?:class|interface|type|function|const|def|func|enum|struct|fn)\s+([A-Za-z_][\w$]{2,60})|\b([a-zA-Z_]\w{3,55})\s*\(/g,
    ),
    (m) => m[1] ?? m[2],
  ).filter(
    (name) =>
      !/(password|token|secret|credential|authorization|^gh[pousr]_|^github_pat_|^return$|^function$|^require$)/i.test(
        name,
      ),
  );
}
function summarize(diff: string, paths: string[], contents: string[][]) {
  const counts: ChangeCounts = { added: 0, deleted: 0, files: 0 };
  const details = [];
  for (const block of diff.split(/^diff --git /m).slice(1)) {
    const index = Number(/^old\/a\/(\d+) new\/b\/\1\n/.exec(block)?.[1]);
    if (!paths[index]) throw new Error("Unrecognized code diff.");
    const symbols = new Set<string>();
    let added = 0,
      deleted = 0,
      location = 0;
    for (const hunk of block.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(hunk[2]),
        length = Number(hunk[3] ?? 1);
      location ||= Math.max(1, start);
      added += length;
      deleted += Number(hunk[1] ?? 1);
      for (let i = start - 1; i < start - 1 + length && symbols.size < 6; i++) {
        for (const symbol of names(contents[index][i] ?? "")) symbols.add(symbol);
      }
    }
    if (!added && !deleted) throw new Error("Missing change counts.");
    counts.added += added;
    counts.deleted += deleted;
    counts.files++;
    details.push({
      file: paths[index],
      line: location,
      added,
      deleted,
      symbols: [...symbols].slice(0, 6),
    });
  }
  details.sort((a, b) => b.added + b.deleted - a.added - a.deleted);
  return { counts, details };
}
async function changesBetween(git: Git, directory: string, baseline: Baseline, head: string) {
  const changed = async (base: string) =>
    git(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--ignore-submodules=all",
      "--name-only",
      "-z",
      base,
      "--",
    );
  const dirty = new Set(
    ((await changed(head)) + (await git("ls-files", "--others", "--exclude-standard", "-z")))
      .split("\0")
      .filter(sourceFile),
  );
  const prior = new Map(baseline.dirty);
  const since =
    baseline.head === head ? [] : (await changed(baseline.head)).split("\0").filter(sourceFile);
  const paths = [...new Set([...dirty, ...prior.keys(), ...since])].sort();
  if (paths.length > 350)
    throw new Error("More than 350 source files changed. Review this workspace manually.");
  const before: string[] = [],
    after: string[] = [],
    contents: string[][] = [];
  const state: Baseline = { head, dirty: [] };
  let bytes = 0;
  for (const path of paths) {
    if (!sourceFile(path)) throw new Error("Invalid saved path.");
    const rows = await currentFile(directory, path);
    const current = signature(rows);
    const old = prior.get(path) ?? (await committedFile(git, baseline.head, path));
    if ((bytes += old.length + current.length) > 10_000_000)
      throw new Error("Too many source lines for a single scan.");
    contents.push(rows);
    before.push(old);
    after.push(current);
    if (dirty.has(path)) state.dirty.push([path, current]);
  }
  if ((await git("rev-parse", "HEAD")).trim() !== head)
    throw new Error("HEAD moved during the scan.");
  const diff = before.every((v, i) => v === after[i]) ? "" : await diffLines(before, after);
  return { ...summarize(diff, paths, contents), state };
}

export async function readCodeChanges(
  profile: PersonalCode,
  paseo: PaseoApi | undefined,
  previous: CodeCheckpoint | undefined,
  now: Date,
): Promise<CodeReading> {
  if (!profile.workspaceId) throw new Error("Select a Git workspace to track changes.");
  const { git, directory } = await gitSource(paseo, profile.workspaceId, profile.repository);
  const head = sha.parse((await git("rev-parse", "HEAD")).trim());
  const base = restore(previous, head);
  const { counts, details, state } = await changesBetween(git, directory, base, head);
  const threshold = profile.threshold ?? DEFAULT_CHANGE_THRESHOLD;
  const volume = counts.added + counts.deleted;
  if (volume <= threshold)
    return {
      changes: counts,
      skip: "unchanged",
      gaps: [],
      data: JSON.stringify({ threshold, volume }),
      checkpoint: previous ?? checkpoint(base, now),
    };
  const subjects =
    base.head === head
      ? []
      : (await git("log", "--no-show-signature", "--format=%h %s", "-20", base.head + ".." + head))
          .trim()
          .split("\n")
          .map((line) => line.slice(0, 140));
  const evidence = {
    base: base.head,
    head,
    since: previous?.through ?? "HEAD at first scan",
    threshold,
    netChangedLines: volume,
    ...counts,
    recentCommits: subjects,
    largestChanges: details.slice(0, 50),
    omitted: Math.max(0, details.length - 50),
    basis:
      "Net changes in source files including working tree. Only file paths, first changed lines, identifiers and commit subjects. No test or deployment receipts.",
  };
  return {
    data: redactSecrets(JSON.stringify(evidence)),
    changes: counts,
    gaps: [],
    checkpoint: checkpoint(state, now),
  };
}
