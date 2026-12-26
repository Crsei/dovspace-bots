import { createHash } from "node:crypto";
import type { z } from "zod";
import { z as schema } from "zod";
import { SKILL_MAX_BYTES, SkillDraftSchema, type GitHubSkillInputSchema, type SkillDraft, type SkillSourceSchema } from "../shared/skill-library";

type Input = z.input<typeof GitHubSkillInputSchema>;
type GitHubSource = Extract<z.infer<typeof SkillSourceSchema>, { kind: "github" }>;
type Location = Pick<GitHubSource, "repo" | "ref" | "path">;
export interface GitHubSkillImport {
  source: GitHubSource;
  draft: SkillDraft;
}
const API = "https://api.github.com";
const MAX_API_BYTES = 1024 * 1024;
const MAX_PATH_PARTS = 8;
const CONTROL = /[\x00-\x1f\x7f]/;
const gitSha = schema.string().regex(/^[0-9a-f]{40}$/);
const commitSchema = schema.object({ sha: gitSha, commit: schema.object({ tree: schema.object({ sha: gitSha }) }) });
const treeSchema = schema.object({
  sha: gitSha,
  truncated: schema.literal(false),
  tree: schema.array(schema.object({ path: schema.string(), mode: schema.string(), type: schema.string(), sha: gitSha })),
});
const blobSchema = schema.object({
  sha: gitSha, size: schema.number().int().min(1).max(SKILL_MAX_BYTES), encoding: schema.literal("base64"), content: schema.string(),
});

function invalidSource(): never {
  throw new Error("Use a public GitHub owner/repository, a GitHub file link, or a raw GitHub SKILL.md link.");
}

function filePath(parts: string[]): string {
  if (parts.at(-1) !== "SKILL.md") parts.push("SKILL.md");
  if (parts.length > MAX_PATH_PARTS || parts.some((part) =>
    !part || part === "." || part === ".." || /[\\/:]/.test(part) || CONTROL.test(part),
  )) invalidSource();
  const path = parts.join("/");
  if (path.length > 400) invalidSource();
  return path;
}

/** Parse without URL pathname normalization, which would hide traversal segments. */
export function githubSkillLocation({ repo, path, ref }: Input): Location {
  let parts: string[];
  let kind: "repository" | "blob" | "tree" | "raw" = "repository";
  if (repo.includes("://")) {
    const match = /^https:\/\/(github\.com|raw\.githubusercontent\.com)\/([^?#\\]+)$/i.exec(repo);
    if (!match || CONTROL.test(repo)) return invalidSource();
    const segments = match[2]!.replace(/\/$/, "").split("/");
    try {
      parts = segments.map((segment) => decodeURIComponent(segment));
    } catch {
      return invalidSource();
    }
    if (match[1]!.toLowerCase() === "raw.githubusercontent.com") kind = "raw";
    else if (parts.length > 2) {
      if (parts[2] !== "blob" && parts[2] !== "tree") return invalidSource();
      kind = parts[2];
      parts.splice(2, 1);
    }
  } else {
    parts = repo.replace(/\/$/, "").split("/");
  }
  const [owner, name, ...rest] = parts;
  if (!owner || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(owner) ||
    !name || !/^[a-z\d_.-]{1,100}$/i.test(name) || name === "." || name === "..") return invalidSource();
  if (kind !== "repository") {
    if (path || ref) return invalidSource();
    ref = rest.shift();
    if (!ref || ((kind === "raw" || kind === "blob") && rest.at(-1) !== "SKILL.md")) return invalidSource();
  } else if (path && rest.length) return invalidSource();
  if (ref && (!/^[a-z\d_][a-z\d_.\/-]{0,199}$/i.test(ref) || ref.includes("..") ||
    ref.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock")))) {
    return invalidSource();
  }
  return { repo: `${owner.toLowerCase()}/${name.toLowerCase()}`, path: filePath(path ? path.split("/") : rest), ref: ref || null };
}

async function getJson(fetcher: typeof fetch, path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetcher(`${API}${path}`, {
    redirect: "error", signal, headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_API_BYTES) {
    await response.body?.cancel();
    throw new Error(`Could not load a bounded GitHub response (HTTP ${response.status}).`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_API_BYTES) throw new Error("GitHub response is too large.");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    try { await reader.cancel(); }
    finally { reader.releaseLock(); }
  }
}

export async function importGitHubSkill(input: Input, fetcher = fetch): Promise<GitHubSkillImport> {
  const location = githubSkillLocation(input);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  return readGitHubSkill(location, fetcher, controller.signal).finally(() => clearTimeout(timeout));
}

async function readGitHubSkill(location: Location, fetcher: typeof fetch, signal: AbortSignal): Promise<GitHubSkillImport> {
  const base = `/repos/${location.repo}`;
  const get = (path: string) => getJson(fetcher, `${base}${path}`, signal);
  const result = location.ref
    ? commitSchema.parse(await get(`/commits/${encodeURIComponent(location.ref)}`))
    : schema.tuple([commitSchema]).parse(await get("/commits?per_page=1"))[0];
  const commit = result.sha;
  if (location.ref && /^[0-9a-f]{40}$/i.test(location.ref) && commit !== location.ref.toLowerCase()) {
    throw new Error("GitHub returned a different commit than the pinned SHA.");
  }
  let sha = result.commit.tree.sha;
  const parts = location.path.split("/");
  for (let index = 0; index < parts.length; index++) {
    const tree = treeSchema.parse(await get(`/git/trees/${sha}`));
    if (tree.sha !== sha) throw new Error("GitHub returned a different tree.");
    const entry = tree.tree.find((node) => node.path === parts[index]);
    const isDirectory = index < parts.length - 1;
    if (!entry || (isDirectory ? entry.type !== "tree" || entry.mode !== "040000" :
      entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755"))) {
      throw new Error("GitHub SKILL.md must be a regular file, not a symlink or submodule.");
    }
    sha = entry.sha;
  }
  const blob = blobSchema.parse(await get(`/git/blobs/${sha}`));
  const encoded = blob.content.replace(/[\r\n]/g, "");
  const bytes = Buffer.from(encoded, "base64");
  if (blob.sha !== sha || bytes.length !== blob.size || bytes.toString("base64") !== encoded ||
    createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== sha) {
    throw new Error("GitHub SKILL.md bytes do not match the linked blob SHA.");
  }
  const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const frontmatter = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1];
  const field = (name: string) => {
    const match = new RegExp(`^${name}:[ \\t]*([^\\r\\n]*)(?:\\r?\\n((?:[ \\t]+[^\\r\\n]+(?:\\r?\\n|$))*))?`, "m").exec(frontmatter ?? "");
    const value = match?.[1]?.trim();
    if (!value) return "";
    if (/^[>|][-+]?$/.test(value)) return match?.[2]?.trim().replace(/\s+/g, " ") ?? "";
    return value.replace(/^(['"])(.*)\1$/, "$2");
  };
  const name = field("name") || parts.at(-2) || location.repo.split("/")[1]!;
  const description = field("description") || `SKILL.md from ${location.repo}`;
  const source: GitHubSource = { kind: "github", ...location, commit, blob: sha };
  return { source, draft: SkillDraftSchema.parse({ name: name.slice(0, 120), description: description.slice(0, 500), content }) };
}
