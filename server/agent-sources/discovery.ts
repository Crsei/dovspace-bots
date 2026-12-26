import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import type { ImportKind, Source } from "../agent-sources";
import { sourceCatalog } from "../../shared/agent-catalog";
import { component, type SourceFiles } from "./files";
import { object } from "./privacy";

export interface Candidate {
  id: string;
  parts: string[];
  kind: ImportKind;
  info: Stats;
}

const market = ["plugins", "marketplaces", "my-experts"];

async function recentAccount(files: SourceFiles, root: string[]): Promise<string[] | null> {
  let recent: string[] | null = null;
  let latest = -1;
  // Signed-out accounts remain on disk. Compare metadata only, including writes
  // inside existing skill directories which don't change the parent mtime.
  const accounts = (await files.directory(root)).filter(dir => dir.isDirectory() && dir.name.startsWith("user-"));
  if (accounts.length > 32) {
    files.warnings.add("limited");
    return null;
  }
  for (const { name } of accounts) {
    const account = [...root, name];
    const paths = [account, [...account, ...market], [...account, ...market, ".codebuddy-plugin", "marketplace.json"]];
    for (const entry of await files.directory(account)) paths.push([...account, entry.name]);
    for (const entry of await files.directory([...account, "skills"])) {
      if (!entry.isDirectory()) continue;
      const folder = [...account, "skills", entry.name];
      paths.push(folder, [...folder, "SKILL.md"]);
    }
    for (const path of paths) {
      const changed = (await files.stat(path))?.mtimeMs;
      if (changed !== undefined && changed > latest) {
        recent = account;
        latest = changed;
      }
    }
  }
  return files.warnings.has("limited") ? null : recent;
}

function manifestPath(value: unknown): string[] | null {
  if (typeof value !== "string" || value.length > 512) return null;
  const parts = value.replace(/^\.\//, "").replace(/\/$/, "").split("/");
  return parts.length <= 6 && parts.every(component) ? parts : null;
}

export async function discover(source: Source, files: SourceFiles): Promise<Candidate[]> {
  const candidates = new Map<string, Candidate>();
  const spec = sourceCatalog[source];
  async function add(parts: string[], kind: ImportKind) {
    const info = await files.stat(parts);
    if (!info?.isFile() || !info.size) return;
    const id = createHash("sha256").update(source).update("\0").update(parts.join("/")).digest("hex");
    candidates.set(id, { id, parts, kind, info });
  }

  async function skills(path: string[]) {
    for (const entry of await files.directory(path)) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) await add([...path, entry.name, "SKILL.md"], "skill");
    }
  }

  async function experts(home: string[]) {
    const base = [...home, ...market];
    const manifest = await files.manifest([...base, ".codebuddy-plugin", "marketplace.json"]);
    if (!object(manifest) || !Array.isArray(manifest.plugins)) return;
    if (manifest.plugins.length > 128) files.warnings.add("limited");
    for (const plugin of manifest.plugins.slice(0, 128)) {
      if (!object(plugin)) continue;
      const location = manifestPath(plugin.source ?? (typeof plugin.name === "string" ? `plugins/${plugin.name}` : null));
      if (!location || location.length < 2 || location[0] !== "plugins") {
        files.warnings.add("unreadable");
        continue;
      }
      const directory = [...base, ...location];
      const meta = await files.manifest([...directory, ".codebuddy-plugin", "plugin.json"])
        ?? await files.manifest([...directory, ".workbuddy-plugin", "plugin.json"]);
      if (!object(meta) || !Array.isArray(meta.skills)) continue;
      if (meta.skills.length > 128) files.warnings.add("limited");
      for (const value of meta.skills.slice(0, 128)) {
        const folder = manifestPath(value);
        if (folder) await add([...directory, ...folder, "SKILL.md"], "skill");
        else files.warnings.add("unreadable");
      }
    }
  }

  async function rollouts(path: string[], depth: number) {
    for (const entry of await files.directory(path)) {
      if (entry.isDirectory() && depth < 3 && /^\d{1,4}$/.test(entry.name)) await rollouts([...path, entry.name], depth + 1);
      if (entry.isFile() && /^[^.].*\.jsonl(?:\.zst)?$/.test(entry.name)) await add([...path, entry.name], "history");
    }
  }

  for (const file of spec.settings ?? []) await add(file.split("/"), "settings");
  for (const file of spec.connectors ?? []) {
    // A settings file may carry both a model and an MCP section. Parse it once.
    if (!spec.settings?.includes(file)) await add(file.split("/"), "connector");
  }
  for (const file of spec.rules ?? []) {
    if (!file.endsWith("/")) { await add(file.split("/"), "settings"); continue; }
    const directory = file.slice(0, -1).split("/");
    for (const entry of await files.directory(directory)) {
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      const allowed = source === "cursor" ? /\.mdc$/i : source === "auggie" ? /\.mdc?$/i
        : source === "cline" ? /\.(md|markdown|txt)$/i : /\.md$/i;
      if (allowed.test(entry.name)) await add([...directory, entry.name], "settings");
    }
  }
  for (const folder of spec.skills ?? []) await skills(folder.slice(0, -1).split("/"));
  if (spec.bundle) {
    for (const entry of await files.directory(["Downloads"])) {
      if (entry.isFile() && /^grok-bot-export[^/\\]*\.(json|md|txt)$/i.test(entry.name)) await add(["Downloads", entry.name], "skill");
    }
  }
  if (spec.history === "sessions") {
    await rollouts([".codex", "sessions"], 0);
    await rollouts([".codex", "archived_sessions"], 0);
  } else if (spec.history === "projects") {
    for (const project of await files.directory([".claude", "projects"])) {
      if (!project.isDirectory()) continue;
      const folder = [".claude", "projects", project.name];
      for (const session of await files.directory(folder)) {
        if (session.isFile() && !session.name.startsWith("agent-") && /^[^.].*\.jsonl$/.test(session.name)) {
          await add([...folder, session.name], "history");
        }
      }
    }
  } else if (spec.history === "exports") {
    const root = [".workbuddy"];
    const active = await recentAccount(files, root);
    if (active) {
      await skills([...active, "skills"]);
      await add([...active, "mcp.json"], "connector");
    }
    for (const home of active ? [root, active] : [root]) {
      await experts(home);
      for (const entry of await files.directory([...home, "exports"])) {
        if (entry.isFile() && /^[^.].*\.jsonl?$/.test(entry.name)) await add([...home, "exports", entry.name], "history");
      }
    }
  }
  const sorted = [...candidates.values()].sort((a, b) => Number(a.kind === "history") - Number(b.kind === "history")
    || b.info.mtimeMs - a.info.mtimeMs || a.id.localeCompare(b.id));
  if (sorted.length > 2048) files.warnings.add("limited");
  return sorted.slice(0, 2048);
}
