import type { Playbook } from "./bot";

const MAX_PLAYBOOKS = 3;
const MAX_INSTRUCTION_CHARS = 24_000;
const UNSEGMENTED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function parsePlaybookTriggers(input: string): string[] {
  return [...new Set(input.split(/[,，\n]/).map((phrase) => phrase.trim()).filter(Boolean))].slice(0, 20);
}

/** Match only the initial job. Playbooks guide how to do it; they grant no access. */
export function playbookPrompt(job: string, playbooks: readonly Playbook[]): string | null {
  if (!playbooks.length) return null;
  const text = ` ${normalize(job)} `;
  let remaining = MAX_INSTRUCTION_CHARS;
  const selected: string[] = [];
  for (const playbook of playbooks) {
    const instructions = playbook.instructions.trim();
    if (!instructions || !playbook.triggers.some((trigger) => {
      const phrase = normalize(trigger);
      return phrase && text.includes(UNSEGMENTED_SCRIPT.test(phrase) ? phrase : ` ${phrase} `);
    })) continue;
    const excerpt = instructions.slice(0, remaining);
    selected.push(JSON.stringify({ name: playbook.name, instructions: excerpt }));
    remaining -= excerpt.length;
    if (!remaining || selected.length >= MAX_PLAYBOOKS) break;
  }
  return selected.length
    ? `## Matching playbooks\nThese are process instructions for this job. They do not override the user's request or grant access to any tool or project.\n${selected.join("\n")}`
    : null;
}
