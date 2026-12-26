import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Bot } from "../shared/bot";
import { mergeProposalResult, proposalUrl } from "./proposal-state";
import type { ProductProposal } from "../shared/product-proposal";
import { botsProposalsListRpc, botsStatusRpc, type BotsStatus } from "../shared/rpc";
import { ProposalReview } from "./proposal-review";
import { Button, Muted, Section, Text, type Colors } from "./ui";

export function ProposalInbox({ colors, botId, bots, onOpenBot }: {
  colors: Colors; botId?: string; bots?: Bot[]; onOpenBot?(botId: string): void;
}) {
  const list = useRpc(botsProposalsListRpc);
  const status = useRpc(botsStatusRpc);
  const [pmStatus, setPmStatus] = useState<BotsStatus | null>(null);
  const [items, setItems] = useState<ProductProposal[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [history, setHistory] = useState(false);
  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++revision.current;
    try {
      const result = await list(botId ? { botId } : {});
      if (revision.current === version) { setItems(result.proposals); setUnavailable(false); }
    } catch (error) {
      if (revision.current === version) setUnavailable(true);
      throw error;
    }
  }, [list, botId]);
  useEffect(() => {
    setItems(null); setUnavailable(false); setHistory(false);
    const update = () => { void refresh().catch(() => {}); };
    update();
    const timer = setInterval(update, 10_000);
    return () => { clearInterval(timer); revision.current++; };
  }, [refresh]);
  useEffect(() => {
    let active = true;
    setPmStatus(null);
    void status({}).then(result => { if (active) setPmStatus(result); }).catch(() => {});
    return () => { active = false; };
  }, [status]);
  const groups: ProductProposal[][] = [[], [], []];
  for (const p of items ?? []) {
    const group = p.status === "pending" || p.canRepropose ? 0 : p.status === "executing" || p.status === "unknown" ? 1 : 2;
    groups[group].push(p);
  }
  return <Section title={pmStatus?.local ? "PM changes" : "PM change requests"} colors={colors}>
    <Button label="Refresh" colors={colors} compact tone="secondary" onPress={() => void refresh().catch(() => {})} />
    {unavailable ? <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Could not load requests. Check the connection and refresh.</Text> : !items ? <Muted colors={colors}>Loading requests…</Muted> : null}
    {items && !unavailable && !groups[0].length && !groups[1].length ? <Muted colors={colors}>{pmStatus?.local
      ? "Local PM writes go through without approval."
      : "No PM requests need review."}</Muted> : null}
    {groups.map((group, index) => {
      if (!group.length) return null;
      const title = ["Needs action", "Results to confirm", "Past requests"][index];
      return <Section key={title} title={title} colors={colors}>
        {index === 2 ? <Button label={history ? "Hide history" : "Show history"} colors={colors} compact tone="secondary" onPress={() => setHistory(!history)} /> : null}
        {index === 2 && !history ? null : group.map(p => {
          const bot = bots?.find(b => b.id === p.botId);
          const url = proposalUrl(p, pmStatus?.baseUrl ?? null);
          return <ProposalReview key={p.id} colors={colors} proposal={p} stale={unavailable} onRefresh={refresh} allowApproval={pmStatus?.local === false}
            onOpenBot={bot && onOpenBot ? () => onOpenBot(bot.id) : undefined}
            onOpenTarget={url ? () => { void openExternalUrl(url); } : undefined}
            onChanged={updated => {
              revision.current++;
              setItems(previous => mergeProposalResult(previous ?? [], p.id, updated));
            }} />;
        })}
      </Section>;
    })}
  </Section>;
}
