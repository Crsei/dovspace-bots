import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  isSharedSkillId, SKILL_MAX_BYTES, SharedSkillIdSchema, SkillDraftSchema, SkillEntrySchema, SkillLearningCardSchema,
  skillLearningRpc, skillLibraryListRpc, skillLibraryManageRpc, skillLibraryReadRpc,
  type SkillDraft, type SkillEntry, type SkillLearningCardData, type SkillSummary,
} from "../shared/skill-library";
import { pluginDataPath } from "./bot-home";
import { ensureRealDirectory, missingFile, readJsonFile, writeJsonFile } from "./files";
import type { BotsHost } from "./host";
import { importGitHubSkill, type GitHubSkillImport } from "./skill-github";

const MAX_RECORDS = 128;
const draftRecord = SkillLearningCardSchema.extend({ draft: SkillDraftSchema });
const storageRecord = z.discriminatedUnion("type", [
  z.object({ type: z.literal("skill"), skill: SkillEntrySchema }),
  z.object({ type: z.literal("proposal"), proposal: draftRecord }),
]);
type Record = z.infer<typeof storageRecord>;
type Manage = RpcInput<typeof skillLibraryManageRpc>;
type Learning = RpcInput<typeof skillLearningRpc>;
type LearningState = RpcOutput<typeof skillLearningRpc>;

function validateDraft(input: SkillDraft): SkillDraft {
  const draft = SkillDraftSchema.parse(input);
  if (!draft.content.trim() || draft.content.includes("\0") || Buffer.byteLength(draft.content) > SKILL_MAX_BYTES) {
    throw new Error("Skill instructions must be nonempty UTF-8 text within 48 KB.");
  }
  return draft;
}

function versionOf(draft: SkillDraft, source: SkillEntry["source"]): string {
  const origin = source.kind === "github" ? [source.kind, source.repo, source.path, source.ref, source.commit, source.blob]
    : source.kind === "learned" ? [source.kind, source.botId, source.agentId] : [source.kind];
  return createHash("sha256").update(JSON.stringify([draft.name, draft.description, draft.content, origin])).digest("hex");
}

function learnedSource(proposal: SkillLearningCardData) {
  return { kind: "learned", botId: proposal.botId, agentId: proposal.agentId } as const;
}

function newSkill(id: string, draft: SkillDraft, source: SkillEntry["source"]): SkillEntry {
  const now = new Date().toISOString();
  return {
    id, ...draft, source, sha: versionOf(draft, source), enabled: false, reviewedSha: null,
    revision: randomUUID(), createdAt: now, updatedAt: now,
  };
}

function recordFilename(id: string): string {
  return `${SharedSkillIdSchema.parse(id).slice("shared:".length)}.json`;
}

function isApproved(skill: SkillEntry): boolean {
  return skill.enabled && skill.reviewedSha === skill.sha;
}

/** Shared files stay outside bot workspaces; only an approved version is exposed via the relay. */
export class SkillLibrary {
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly root = pluginDataPath(), private readonly fetchGitHub = importGitHubSkill) {}

  private async directory(): Promise<string> {
    const dir = join(this.root, "skill-library-v1");
    await ensureRealDirectory(dirname(this.root), dir);
    return dir;
  }

  private change<T>(apply: () => Promise<T>): Promise<T> {
    const next = this.writing.then(apply);
    this.writing = next.catch(() => undefined);
    return next;
  }

  private async load(dir: string, id: string): Promise<Record | null> {
    const path = join(dir, recordFilename(id));
    const info = await lstat(path).catch((error: unknown) => {
      if (missingFile(error)) return null;
      throw error;
    });
    if (!info) return null;
    if (!info.isFile() || info.nlink !== 1 || info.size > SKILL_MAX_BYTES * 6 + 4096) {
      throw new Error("The saved skill is not a valid regular file.");
    }
    const data = await readJsonFile<unknown>(path, null);
    if (!data) return null;
    const record = storageRecord.parse(data);
    if (record.type === "proposal") {
      if (record.proposal.proposalId !== id) throw new Error("The saved skill proposal has a different ID.");
      validateDraft(record.proposal.draft);
    } else {
      const { skill } = record;
      validateDraft(skill);
      if (skill.id !== id || skill.sha !== versionOf(skill, skill.source)) throw new Error("Saved skill content does not match its SHA.");
    }
    return record;
  }

  private save(dir: string, id: string, record: Record): Promise<void> {
    return writeJsonFile(join(dir, recordFilename(id)), record);
  }

  private async ids(dir: string): Promise<string[]> {
    return (await readdir(dir)).flatMap((name) => {
      if (!name.endsWith(".json")) return [];
      const id = `shared:${name.slice(0, -5)}`;
      return isSharedSkillId(id) ? [id] : [];
    });
  }

  private async reserveId(dir: string): Promise<string> {
    if ((await this.ids(dir)).length >= MAX_RECORDS) throw new Error("The skill library is full. Delete unused skills or discard old proposals.");
    return `shared:${randomUUID()}`;
  }

  async read(id: string): Promise<SkillEntry | null> {
    const record = await this.load(await this.directory(), id);
    return record?.type === "skill" ? record.skill : null;
  }

  async list(): Promise<SkillSummary[]> {
    const dir = await this.directory();
    const skills: SkillSummary[] = [];
    for (const id of await this.ids(dir)) {
      const record = await this.load(dir, id);
      if (record?.type !== "skill") continue;
      const { content: _body, ...summary } = record.skill;
      skills.push(summary);
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  async readAssigned(skillIds: readonly string[], id: string): Promise<SkillEntry | null> {
    if (!isSharedSkillId(id) || !skillIds.includes(id)) return null;
    const skill = await this.read(id);
    return skill && isApproved(skill) ? skill : null;
  }

  async assigned(skillIds: readonly string[]): Promise<Pick<SkillEntry, "id" | "name" | "description">[]> {
    const result: Pick<SkillEntry, "id" | "name" | "description">[] = [];
    const ids = new Set(skillIds.filter(isSharedSkillId));
    if (!ids.size) return result;
    const dir = await this.directory();
    for (const id of ids) {
      const entry = await this.load(dir, id);
      if (entry?.type === "skill" && isApproved(entry.skill)) {
        const { name, description } = entry.skill;
        result.push({ id, name, description });
      }
    }
    return result;
  }

  private async current(dir: string, args: { id: string; revision: string }): Promise<SkillEntry> {
    const record = await this.load(dir, args.id);
    if (record?.type !== "skill" || record.skill.revision !== args.revision) throw new Error("Skills changed. Refresh and try again.");
    return record.skill;
  }

  async manage(args: Manage): Promise<SkillEntry | null> {
    const dir = await this.directory();
    if (args.action === "create" || args.action === "import") {
      const input = args.action === "create" ? { draft: args.draft, source: { kind: "manual" } as const } : await this.fetchGitHub(args.source);
      const draft = validateDraft(input.draft);
      return this.change(async () => {
        const id = await this.reserveId(dir);
        const skill = newSkill(id, draft, input.source);
        await this.save(dir, id, { type: "skill", skill });
        return skill;
      });
    }
    let refreshed: GitHubSkillImport | null = null;
    if (args.action === "refresh") {
      const { source } = await this.current(dir, args);
      if (source.kind !== "github") throw new Error("Only GitHub skills can be refreshed.");
      refreshed = await this.fetchGitHub({ repo: source.repo, path: source.path, ref: source.ref ?? undefined });
    }
    return this.change(async () => {
      const skill = await this.current(dir, args);
      if (args.action === "delete") {
        await unlink(join(dir, recordFilename(skill.id)));
        return null;
      }
      let updated = skill;
      if (args.action === "enable") {
        if (args.sha !== skill.sha) throw new Error("Review the current skill SHA before enabling it.");
        updated = { ...skill, enabled: true, reviewedSha: skill.sha };
      } else if (args.action === "disable") {
        updated = { ...skill, enabled: false };
      } else {
        if (args.action === "edit" && skill.source.kind === "github") throw new Error("Refresh this linked skill from GitHub instead of editing it.");
        const draft = validateDraft(args.action === "edit" ? args.draft : refreshed!.draft);
        const source = refreshed?.source ?? skill.source;
        const sha = versionOf(draft, source);
        if (sha === skill.sha) return skill;
        updated = { ...skill, ...draft, source, sha, reviewedSha: null, enabled: false };
      }
      updated = { ...updated, revision: randomUUID(), updatedAt: new Date().toISOString() };
      await this.save(dir, skill.id, { type: "skill", skill: updated });
      return updated;
    });
  }

  async propose(botId: string, agentId: string, input: SkillDraft): Promise<SkillLearningCardData> {
    const draft = validateDraft(input);
    const dir = await this.directory();
    return this.change(async () => {
      const proposal = SkillLearningCardSchema.parse({ botId, agentId, proposalId: await this.reserveId(dir) });
      await this.save(dir, proposal.proposalId, { type: "proposal", proposal: { ...proposal, draft } });
      return proposal;
    });
  }

  async learning({ proposal, ...args }: Learning): Promise<LearningState> {
    const dir = await this.directory();
    const id = proposal.proposalId;
    const readOrWrite = async (): Promise<LearningState> => {
      const record = await this.load(dir, id);
      if (!record) return { status: "missing" };
      // Once saved, the same record protects against replay, including after the skill is deleted.
      const source = record.type === "skill" ? record.skill.source : learnedSource(record.proposal);
      if (source.kind !== "learned" || source.botId !== proposal.botId || source.agentId !== proposal.agentId) return { status: "missing" };
      if (record.type === "skill") return { status: "saved" };
      const { draft } = record.proposal;
      const sha = versionOf(draft, source);
      if (args.action === "read") return { status: "pending", draft, sha };
      if (args.action === "discard") {
        await unlink(join(dir, recordFilename(id)));
        return { status: "missing" };
      }
      if (args.sha !== sha) throw new Error("Review the exact proposal before saving it.");
      await this.save(dir, id, { type: "skill", skill: newSkill(id, draft, source) });
      return { status: "saved" };
    };
    return args.action === "read" ? readOrWrite() : this.change(readOrWrite);
  }
}

let library: SkillLibrary | undefined;
export function sharedSkillLibrary(): SkillLibrary {
  return library ??= new SkillLibrary();
}

export function registerSkillLibrary(server: PluginServerContext, host: BotsHost): void {
  server.handle(skillLibraryListRpc, () => sharedSkillLibrary().list());
  server.handle(skillLibraryReadRpc, ({ id }) => sharedSkillLibrary().read(id));
  server.handle(skillLibraryManageRpc, (args) => sharedSkillLibrary().manage(args));
  server.handle(skillLearningRpc, async (args, { paseo }): Promise<LearningState> => {
    host.attach(paseo);
    if (await host.botIdOf(args.proposal.agentId) !== args.proposal.botId) return { status: "missing" };
    return sharedSkillLibrary().learning(args);
  });
}
