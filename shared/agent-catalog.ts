/** Exact home-relative locations, shared by the scan allowlist and its disclosure in the picker.
 * A trailing slash means the immediate rule files or skill folders, never an arbitrary subtree. */
export interface SourceSpec {
  name: string;
  settings?: readonly string[];
  rules?: readonly string[];
  skills?: readonly string[];
  connectors?: readonly string[];
  history?: "sessions" | "projects" | "exports" | "file";
  bundle?: string;
}

const catalog = {
  codex: { name: "Codex", settings: [".codex/config.toml"], rules: [".codex/AGENTS.md", ".codex/AGENTS.override.md", ".codex/rules/", ".codex/prompts/"], skills: [".codex/skills/", ".agents/skills/"], connectors: [".codex/config.toml"], history: "sessions" },
  claude: { name: "Claude Code", settings: [".claude/settings.json", ".claude/settings.local.json"], rules: [".claude/CLAUDE.md", ".claude/agents/", ".claude/rules/", ".claude/commands/"], skills: [".claude/skills/"], connectors: [".claude.json"], history: "projects" },
  kimi: { name: "Kimi Code", settings: [".kimi-code/config.toml", ".kimi/config.toml"], rules: [".kimi-code/AGENTS.md", ".kimi-code/SYSTEM.md", ".kimi-code/agents/", ".kimi/AGENTS.md"], skills: [".kimi-code/skills/", ".kimi/skills/"], connectors: [".kimi-code/mcp.json", ".kimi/mcp.json"] },
  qwen: { name: "Qwen Code", settings: [".qwen/settings.json"], rules: [".qwen/QWEN.md", ".qwen/memory.md"], skills: [".qwen/skills/"], connectors: [".qwen/settings.json"] },
  antigravity: { name: "Antigravity", settings: [".gemini/antigravity-cli/settings.json"], skills: [".gemini/config/skills/", ".gemini/antigravity-cli/skills/"], connectors: [".gemini/config/mcp_config.json"] },
  workbuddy: { name: "WorkBuddy", skills: [".workbuddy/skills/"], connectors: [".workbuddy/mcp.json"], history: "exports" },
  "grok-bot": { name: "Grok Bot", bundle: "Downloads/grok-bot-export*" },
  cursor: { name: "Cursor", settings: [".cursor/cli-config.json"], rules: [".cursor/rules/"], connectors: [".cursor/mcp.json"], history: "file" },
  opencode: { name: "OpenCode", settings: [".config/opencode/opencode.json", ".config/opencode/opencode.jsonc"], rules: [".config/opencode/AGENTS.md", ".config/opencode/agents/"], skills: [".config/opencode/skills/"], connectors: [".config/opencode/opencode.json", ".config/opencode/opencode.jsonc"], history: "file" },
  gemini: { name: "Gemini CLI", settings: [".gemini/settings.json"], rules: [".gemini/GEMINI.md"], skills: [".gemini/skills/"], connectors: [".gemini/settings.json"] },
  copilot: { name: "GitHub Copilot", settings: [".copilot/config.json", ".copilot/settings.json"], rules: [".copilot/copilot-instructions.md"], skills: [".copilot/skills/"], connectors: [".copilot/mcp-config.json", ".config/github-copilot/mcp.json"] },
  pi: { name: "Pi", settings: [".pi/agent/settings.json"], rules: [".pi/agent/AGENTS.md", ".pi/agent/SYSTEM.md"], skills: [".pi/agent/skills/"], connectors: [".pi/agent/mcp.json"] },
  omp: { name: "Oh My Pi", settings: [".omp/agent/config.yml", ".omp/agent/settings.json"], rules: [".omp/agent/AGENTS.md", ".omp/agent/RULES.md"], skills: [".omp/agent/skills/"], connectors: [".omp/agent/mcp.json"] },
  codebuddy: { name: "CodeBuddy", settings: [".codebuddy/settings.json"], rules: [".codebuddy/CODEBUDDY.md"], skills: [".codebuddy/skills/"], connectors: [".codebuddy/.mcp.json", ".codebuddy/mcp.json"] },
  qoder: { name: "Qoder CLI", settings: [".qoder/settings.json"], rules: [".qoder/AGENTS.md"], connectors: [".qoder/settings.json"] },
  hermes: { name: "Hermes Agent", settings: [".hermes/config.yaml"], rules: [".hermes/SOUL.md"], skills: [".hermes/skills/"], connectors: [".hermes/config.yaml"] },
  kiro: { name: "Kiro", rules: [".kiro/steering/"], skills: [".kiro/skills/"], connectors: [".kiro/settings/mcp.json"] },
  grok: { name: "Grok CLI", settings: [".grok/config.toml"], connectors: [".grok/config.toml"] },
  dsh: { name: "DeepSeek Harness", rules: [".dsh/AGENTS.md"], skills: [".dsh/skills/"] },
  amp: { name: "Amp", rules: [".config/amp/AGENTS.md", ".config/AGENTS.md"], connectors: [".config/amp/settings.json"] },
  auggie: { name: "Auggie", rules: [".augment/rules/"] },
  cline: { name: "Cline", rules: [".cline/rules/", ".agents/AGENTS.md"] },
  codebuff: { name: "Codebuff", rules: [".knowledge.md"] },
  commandcode: { name: "Command Code", rules: [".commandcode/AGENTS.md"] },
  continue: { name: "Continue", rules: [".continue/rules/"] },
  devin: { name: "Devin", rules: [".config/devin/AGENTS.md", ".devin/global_rules.md", ".devin/rules/"] },
  droid: { name: "Droid", rules: [".factory/AGENTS.md"], connectors: [".factory/mcp.json"] },
  junie: { name: "Junie", rules: [".junie/AGENTS.md"] },
  kilocode: { name: "Kilo", settings: [".config/kilo/kilo.json", ".config/kilo/kilo.jsonc"], connectors: [".config/kilo/kilo.json", ".config/kilo/kilo.jsonc"] },
  mimocode: { name: "MiMo Code", settings: [".config/mimocode/mimocode.json", ".config/mimocode/mimocode.jsonc"], rules: [".config/mimocode/AGENTS.md"], connectors: [".config/mimocode/mimocode.json", ".config/mimocode/mimocode.jsonc"] },
  mistral: { name: "Mistral Vibe", settings: [".vibe/config.toml"], rules: [".vibe/AGENTS.md"], skills: [".vibe/skills/"] },
  zcode: { name: "ZCode", settings: [".zcode/cli/config.json"], rules: [".zcode/AGENTS.md"], connectors: [".zcode/cli/config.json"] },
  zero: { name: "Zero", rules: [".config/zero/ZERO.md"] },
  chatgpt: { name: "ChatGPT", history: "file" },
} satisfies Record<string, SourceSpec>;

export type CatalogSource = keyof typeof catalog;
export const sourceCatalog: Record<CatalogSource, SourceSpec> = catalog;
export const sourceIds = Object.keys(catalog) as CatalogSource[];
export const sourceFacets = {
  settings: "Model settings", rules: "Rules & instructions", skills: "Skills", connectors: "Connectors", history: "Chat history",
} as const;
export type SourceFacet = keyof typeof sourceFacets;
export const facetIds = Object.keys(sourceFacets) as SourceFacet[];
export function hasFacet(spec: SourceSpec, key: SourceFacet) {
  return !!spec[key] || !!spec.bundle && (key === "skills" || key === "connectors");
}
export function hasHostFiles(spec: SourceSpec) {
  return !!(spec.settings || spec.rules || spec.skills || spec.connectors || spec.bundle || (spec.history && spec.history !== "file"));
}
