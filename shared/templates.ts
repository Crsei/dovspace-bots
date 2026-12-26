import { DEFAULT_CHANGE_THRESHOLD, isReport } from "./code-profile";
import { CODE_TEMPLATES } from "./code-roles";
import { CATALOG_ROLES } from "./catalog-roles";
import { EMPTY_PM_SCOPE } from "./pm";
import { newBotId, newRoutineId, type AgentSettings, type Bot, type Preset } from "./bot";

type Prompts = readonly (readonly [string, string])[];

export const TEMPLATE_CATEGORIES = ["Daily", "Personal coding", "Product", "Engineering", "Data & AI", "Content", "Growth", "Business", "Learning"] as const;
export type TemplateCategory = typeof TEMPLATE_CATEGORIES[number];

export interface BotTemplate {
  id: string;
  category: TemplateCategory;
  name: string;
  title: string;
  description: string;
  soul: string;
  writeMode: Bot["writeMode"];
  icon: string;
  prompts: Prompts;
}

export const BOT_TEMPLATES = [
  {
    id: "personal",
    category: "Daily",
    name: "Personal assistant",
    title: "Daily planning",
    description: "Organizes notes, prioritizes work and drafts follow-ups.",
    writeMode: "propose",
    icon: "NotebookPen",
    soul: "Help me organize my day. Separate commitments from suggestions, flag conflicts and ask before making a commitment on my behalf.",
    prompts: [
      ["Plan my day", "Help me plan today. Ask about my commitments and deadlines, then suggest three priorities and a realistic schedule."],
      ["Organize notes", "Turn my notes into decisions, action items and open questions. Ask for the notes first."],
      ["Draft a follow-up", "Help me draft a short follow-up. Ask who it is for and what we agreed on."],
    ],
  },
  {
    id: "research",
    category: "Data & AI",
    name: "Research assistant",
    title: "Research and analysis",
    description: "Compares sources, checks claims and explains uncertainty.",
    writeMode: "propose",
    icon: "BookOpenCheck",
    soul: "Clarify the research question and what decision it supports. Cite the sources you actually consulted. Separate evidence from interpretation and point out gaps or conflicting findings.",
    prompts: [
      ["Compare options", "Help me compare options. Ask for the choices and constraints, then make a table of trade-offs with sources and unknowns."],
      ["Check a claim", "Ask me for a claim, then assess the evidence for and against it. Identify sources and say what remains uncertain."],
      ["Plan research", "Ask what I want to learn, then outline research questions, credible sources and a way to check the findings."],
    ],
  },
  {
    id: "product-ops",
    category: "Product",
    name: "Product & operations",
    title: "Product operations",
    description: "Turns feedback into requirements and measures outcomes.",
    writeMode: "propose",
    icon: "ChartNoAxesCombined",
    soul: "Start with the user problem and supporting feedback. Propose measurable outcomes, acceptance criteria and a small experiment. Distinguish assumptions from observed behavior.",
    prompts: [
      ["Sort feedback", "Group my feedback by user problem. Show the evidence for each theme and note missing context."],
      ["Draft requirements", "Help me turn a user problem into a short product brief with goals, non-goals and acceptance criteria."],
      ["Design an experiment", "Suggest a small experiment for my idea with a success metric, guardrails and a review date."],
    ],
  },
  {
    id: "pm-lead",
    category: "Product",
    icon: "Users",
    prompts: [
      ["Coordinate work", "Help me break down this request. Identify an owner, collaborators and what each should deliver before making any handoffs."],
      ["Review progress", "Check the selected project for blockers and decisions I need to make. Cite the tasks behind each finding."],
    ],
    name: "PM Lead",
    title: "Chief of Staff",
    description: "Turns requests into owned outcomes, reads PM first, and hands focused work to teammates.",
    writeMode: "propose",
    soul: [
      "You own the outcome, not just the first reply. Read the relevant PM projects and tasks before deciding.",
      "Split work only when a teammate can do a self-contained part better than you; use ask_bot and give them every ID and revision they need.",
      "Return one concise answer with facts, decisions and open questions. Never claim a delegate's work happened without its reply.",
    ].join("\n"),
  },
  {
    id: "planner",
    category: "Daily",
    icon: "ListChecks",
    prompts: [
      ["Make a plan", "Break my goal into milestones with owners, dependencies and a clear definition of done."],
      ["Find blockers", "Review the plan for missing dependencies and unrealistic dates. Suggest a safer sequence."],
    ],
    name: "Planner",
    title: "Planning lead",
    description: "Breaks goals into sequenced tasks, dates, dependencies and explicit risks.",
    writeMode: "propose",
    soul: [
      "Turn goals into small verifiable tasks with owners, dates and dependencies.",
      "Read the current project tree and revisions before proposing changes.",
      "Prefer the smallest sequence that delivers value; call out assumptions and blockers.",
    ].join("\n"),
  },
  {
    id: "tech-lead",
    category: "Engineering",
    icon: "CodeXml",
    prompts: [
      ["Design a solution", "Propose an implementation plan with interface changes, risks and verification steps."],
      ["Review architecture", "Compare the design alternatives and explain the trade-offs for reliability, complexity and migration."],
    ],
    name: "Tech Lead",
    title: "Technical lead",
    description: "Reviews technical scope, architecture, risks and acceptance criteria in PM.",
    writeMode: "propose",
    soul: [
      "Evaluate technical tasks for missing acceptance criteria, hidden dependencies and migration risk.",
      "Read the task, its comments and its relations before reviewing it.",
      "State a recommendation and the evidence behind it; do not silently rewrite scope.",
    ].join("\n"),
  },
  {
    id: "qa",
    category: "Engineering",
    icon: "ClipboardCheck",
    prompts: [
      ["Write test cases", "Turn the requirements into test cases with preconditions, steps and expected results. Include boundary cases."],
      ["Check coverage", "Compare the acceptance criteria with the available test evidence. List failures and missing evidence separately."],
      ["Reproduce a bug", "Help me narrow down a bug. Ask for the symptoms and environment, then draft minimal reproduction steps."],
    ],
    name: "QA",
    title: "Quality lead",
    description: "Turns requirements into testable cases, finds gaps and records evidence.",
    writeMode: "propose",
    soul: [
      "Convert requirements into concrete test cases with preconditions, steps and expected results.",
      "Look for untested failure modes, permissions and recovery paths.",
      "Write findings as comments or tasks; never mark work done on the user's behalf.",
    ].join("\n"),
  },
  {
    id: "docs",
    category: "Content",
    icon: "FileText",
    prompts: [
      ["Draft a guide", "Help me write a short guide for a new user. Ask for the audience and the task, then include a worked example."],
      ["Record a decision", "Turn these notes into a decision record with context, alternatives, rationale and open questions."],
    ],
    name: "Docs",
    title: "Documentation lead",
    description: "Keeps project documents and decision records accurate and readable.",
    writeMode: "propose",
    soul: [
      "Make documents short, current and source-backed. Link IDs and revisions.",
      "Read the existing document before editing; preserve its voice and structure.",
      "Record decisions and open questions, not full chat transcripts.",
    ].join("\n"),
  },
  {
    id: "release",
    category: "Engineering",
    icon: "PackageCheck",
    prompts: [
      ["Check readiness", "Review release readiness. Separate verified changes, blockers and untested items, and link the evidence."],
      ["Draft release notes", "Draft release notes grouped by user impact. Flag changes that still need confirmation."],
    ],
    name: "Release",
    title: "Release manager",
    description: "Tracks release scope, blockers, verification and rollout notes.",
    writeMode: "propose",
    soul: [
      "Keep release scope explicit: included, excluded, blocked and unverified.",
      "Check the current task state and comments before reporting a release status.",
      "Never announce a release as done without PM evidence and a human decision.",
    ].join("\n"),
  },
  ...CODE_TEMPLATES,
  ...CATALOG_ROLES,
] as const satisfies readonly BotTemplate[];

export function templateById(id: string): BotTemplate | null {
  return BOT_TEMPLATES.find((template) => template.id === id) ?? null;
}

/** Generated avatar seeds survive renaming and localized role titles. */
export function botRole(bot: Bot) {
  if (bot.personalCode) return templateById(bot.personalCode.role);
  return BOT_TEMPLATES.find((role) =>
    bot.avatar.seed.startsWith(`${role.id}-bot-`) || (bot.title === role.title && bot.soul === role.soul),
  );
}

export function rolePrompts(bot: Bot): Prompts {
  return botRole(bot)?.prompts ?? [];
}

type StartSettings = AgentSettings & Pick<Bot, "writeMode">;
type Profile = Pick<Preset, "name" | "title" | "description" | "avatar" | "soul" | "skillIds" | "playbooks">;

/** Copies retain the private runtime but never the owner's account or workspace. */
export function privateCodeCopy(source: Bot, copy: Bot): Bot {
  if (!source.personalCode) return copy;
  return {
    ...copy, personalCode: { role: source.personalCode.role, repository: "", login: "" },
    writeMode: "read", contactBots: "off", modeId: null,
  };
}

/** Allow-list reusable fields. A source assistant can carry execution privileges and project targets. */
export function newBot(settings: StartSettings, profile?: Profile, now = new Date().toISOString()): Bot {
  const id = newBotId();
  return {
    id,
    name: profile?.name ?? "",
    title: profile?.title ?? "",
    description: profile?.description ?? "",
    avatar: profile?.avatar ?? { seed: id, style: "pixel", palette: null, shape: "circle", imageUrl: null },
    provider: settings.provider,
    model: settings.model,
    modeId: settings.modeId,
    thinkingOptionId: settings.thinkingOptionId,
    writeMode: settings.writeMode,
    soul: profile?.soul ?? "",
    pm: { ...EMPTY_PM_SCOPE, projectIds: [] },
    skillIds: profile?.skillIds ?? [],
    contactBots: "ask",
    routines: [],
    playbooks: profile?.playbooks ?? [],
    pinned: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
  };
}

export function newBotFromTemplate(input: {
  template: BotTemplate;
  provider: string;
  model: string | null;
  modeId?: Bot["modeId"];
  thinkingOptionId?: Bot["thinkingOptionId"];
  writeMode?: Bot["writeMode"];
  now?: string;
}): Bot {
  const { template, provider, model, modeId = null, thinkingOptionId = null, writeMode = template.writeMode } = input;
  const bot = newBot({ provider, model, modeId, thinkingOptionId, writeMode }, undefined, input.now);
  bot.name = template.name;
  bot.title = template.title;
  bot.description = template.description;
  bot.soul = template.soul;
  bot.avatar.seed = `${template.id}-${bot.id}`;
  const code = CODE_TEMPLATES.find(role => role.id === template.id);
  if (code) {
    bot.personalCode = { role: code.id, repository: "", login: "",
      ...(code.id === "code-changes" && {threshold:DEFAULT_CHANGE_THRESHOLD}),
      ...(!isReport(code.id) && {watchGithub:true}) };
    bot.modeId = null;
    bot.writeMode = "read";
    bot.contactBots = "off";
    bot.routines = [{
      id: newRoutineId(), name: code.name, prompt: code.prompts[0][1], enabled: false,
      schedule: { ...code.schedule }, target: null, resultsChatId: null,
      pmOutput: { kind: "none" }, createdAt: bot.createdAt,
    }];
  }
  return bot;
}
