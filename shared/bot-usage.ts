export interface BotUsage {
  chats: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalCostUsd: number | null;
}

type UsageSample = {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalCostUsd?: number | null;
};

function reportedTotal(current: number | null, amount: number | null | undefined): number | null {
  return typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? (current ?? 0) + amount : current;
}

/** Add the latest reported turn of one conversation. A reported zero is not missing data. */
export function countChatUsage(total: BotUsage, sample: UsageSample | null | undefined): void {
  total.chats++;
  if (!sample) return;
  total.inputTokens = reportedTotal(total.inputTokens, sample.inputTokens);
  total.outputTokens = reportedTotal(total.outputTokens, sample.outputTokens);
  total.totalCostUsd = reportedTotal(total.totalCostUsd, sample.totalCostUsd);
}
