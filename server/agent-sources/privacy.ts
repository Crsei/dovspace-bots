export type Warning = "limited" | "partial" | "redacted" | "unsupported" | "unreadable";
export type Warnings = Set<Warning>;
export type Fields = Record<string, unknown>;

export function object(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function timestamp(value: unknown): string | null {
  if (typeof value === "string" && /^\d{10,13}$/.test(value)) value = Number(value);
  const ms = typeof value === "number" ? (value < 1e11 ? value * 1000 : value)
    : typeof value === "string" && /^\d{4}-\d\d-\d\d/.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms >= 0 && ms < 253402300800000 ? new Date(ms).toISOString() : null;
}

// Structured records are allowlisted by their readers. Free-form text also needs a
// second boundary: a copied shell command or pasted config may contain a credential.
const credential = /(?:(?:^|\b|_)(?:api[ _-]?key|token|(?:access|refresh|id|auth)[ _-]?token|password|passwd|secret(?:[_-]key)?|client[ _-]?secret|authorization|cookie|private[ _-]?key)["']?[ \t]*[:=]|\b(?:bearer|basic)[ \t]+[\w+\-/=]{4,}|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza|ya29\.|eyJ[A-Za-z0-9_-]{6,}\.)[A-Za-z0-9_.-]{8,}|:\/\/[^\s/:]+:[^\s/]+@)/i;
const hiddenTag = /<\/?(think(?:ing)?|analysis|reasoning|tool_call|tool_result|system-reminder|environment_context|instructions|user_instructions|permissions_instructions|turn_context|agent_identity|developer_message|subagent_notification|local-command-stdout|local-command-stderr|command-name|command-message|command-args|bash-input|bash-stdout|bash-stderr|task-notification|ide_opened_file|ide_selection)\b[^<>]*>/gi;

export function publicText(value: string, warnings: Warnings): string {
  let text = value.replace(/\r\n?/g, "\n").trim();
  if (text.includes("<")) {
    const pieces: string[] = [];
    const stack: string[] = [];
    let offset = 0;
    for (const tag of text.matchAll(hiddenTag)) {
      if (stack.length === 0) pieces.push(text.slice(offset, tag.index));
      const name = tag[1].toLowerCase();
      if (tag[0].startsWith("</")) {
        if (stack.at(-1) !== name) {
          warnings.add("redacted");
          return "";
        }
        stack.pop();
      } else if (!tag[0].endsWith("/>")) stack.push(name);
      offset = tag.index + tag[0].length;
    }
    if (offset) {
      if (stack.length === 0) pieces.push(text.slice(offset));
      text = pieces.join("").trim();
      warnings.add("redacted");
    }
  }
  if (text.includes("-----BEGIN")) {
    text = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]");
    warnings.add("redacted");
  }
  if (!credential.test(text)) return text;
  warnings.add("redacted");
  return text.replace(/[^\n]+/g, line => credential.test(line) ? "[redacted]" : line);
}

export function label(value: unknown, warnings: Warnings, limit = 96): string {
  if (typeof value !== "string") return "";
  return publicText(value, warnings).replace(/(?:file:\/\/|[A-Za-z]:)?[\\/][^\s]+/g, "…")
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, limit);
}

export function modelName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 160 || credential.test(value)
    || !/^\w[\w.:+[\]-]*(?:\/\w[\w.:+[\]-]*){0,2}$/.test(value)) return;
  return value;
}

export function effort(value: unknown): string | undefined {
  if (typeof value === "string" && /^(?:off|none|minimal|low|medium|high|xhigh|max)$/.test(value)) return value;
}
