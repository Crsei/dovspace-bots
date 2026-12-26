import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useRef, useState } from "react";
import type { ProductProposal } from "../shared/product-proposal";
import { botsProposalApproveRpc, botsProposalReconcileRpc, botsProposalRejectRpc, botsProposalRetryRpc } from "../shared/rpc";
import { localizePhrase, messages } from "./i18n";
import { Button, Card, Muted, Row, Text, type Colors } from "./ui";

const operations: Record<ProductProposal["operation"], string> = {
  updateTask: "Update task", createTask: "Create task", deleteTask: "Delete task", archiveTask: "Archive task", restoreTask: "Restore task",
  transitionTask: "Change task stage", addComment: "Add task comment", createDocument: "Create document", saveDocument: "Update document",
  deleteDocument: "Delete document", other: "Change project data",
};
const fields: Record<ProductProposal["fields"][number], string> = {
  title: "Title", description: "Description", priority: "Priority", assignee: "Assignee", startDate: "Start date", dueDate: "Due date", labels: "Labels", status: "Task status",
};
const results: Record<ProductProposal["status"], string> = {
  pending: "Needs approval", approved: "Approval recorded", executing: "Checking submission", succeeded: "Applied in PM", failed: "Not submitted", rejected: "Declined", unknown: "Result unconfirmed",
};

export function ProposalReview({ proposal: p, colors, onChanged, onRefresh, onOpenBot, onOpenTarget, stale = false, allowApproval }: {
  proposal: ProductProposal; colors: Colors; stale?: boolean; allowApproval: boolean;
  onChanged(result: ProductProposal): void; onRefresh(): Promise<void>; onOpenBot?(): void; onOpenTarget?(): void;
}) {
  const { locale } = useTranslation(messages);
  const approve = useRpc(botsProposalApproveRpc), reject = useRpc(botsProposalRejectRpc), reconcile = useRpc(botsProposalReconcileRpc), retry = useRpc(botsProposalRetryRpc);
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const awaitingResult = p.status === "unknown" || p.status === "executing";
  const pending = p.status === "pending" && Date.parse(p.expiresAt) > Date.now();
  const act = async (action: "approve" | "reject" | "check" | "retry") => {
    if (locked.current || uncertain || stale) return;
    if (!allowApproval && (action === "approve" || action === "retry")) return;
    if ((action === "approve" || action === "reject") && !pending || action === "check" && !awaitingResult || action === "retry" && !p.canRepropose) return;
    locked.current = true; setBusy(true);
    try {
      const call = action === "approve" ? approve : action === "reject" ? reject : action === "check" ? reconcile : retry;
      const { proposal } = await call({ id: p.id });
      onChanged(proposal);
      setConfirming(false);
    } catch {
      // The response may have been lost after PM accepted the change. Don't unlock a stale Approve.
      setUncertain(true);
    } finally { locked.current = false; setBusy(false); }
  };
  const refresh = async () => {
    if (locked.current) return;
    locked.current = true; setBusy(true);
    try { await onRefresh(); setUncertain(false); setConfirming(false); }
    catch { setUncertain(true); }
    finally { locked.current = false; setBusy(false); }
  };
  const target = p.target.projectId ? p.projectName ?? localizePhrase("Project name unavailable", locale) : p.workspaceName ?? localizePhrase("Workspace name unavailable", locale);
  return <Card colors={colors}>
    <Row><Text style={{ color: colors.foreground, fontWeight: "700" }}>{operations[p.operation]}</Text>
      <Text style={{ color: p.status === "succeeded" ? colors.statusSuccess : awaitingResult || pending ? colors.statusWarning : colors.foregroundMuted }}>{p.expired ? "Approval expired" : pending && !allowApproval ? "Not submitted" : results[p.status]}</Text></Row>
    <Muted colors={colors}>Target: <Text translate={false}>{target}{p.objectName ? ` · ${p.objectName}` : ""}</Text>{p.target.objectRef && !p.objectName ? " · Item name unavailable" : ""}</Muted>
    {p.fields.length ? <Muted colors={colors}>Changes: {p.fields.map(f => localizePhrase(fields[f], locale)).join(", ")}</Muted> : null}
    {p.priority ? <Muted colors={colors}>New priority: {p.priority}</Muted> : null}
    <Muted colors={colors}>Requested by: <Text translate={false}>{p.botName ?? localizePhrase("Archived member", locale)}</Text> · {new Date(p.createdAt).toLocaleString(locale)}</Muted>
    {p.decision ? <Muted colors={colors}>{p.decision.kind === "approved" ? "Approved by host operator" : "Declined by host operator"} · {new Date(p.decision.at).toLocaleString(locale)}</Muted> : null}
    {p.resolvedAt ? <Muted colors={colors}>Result recorded: {new Date(p.resolvedAt).toLocaleString(locale)}</Muted> : null}
    {pending ? <><Muted colors={colors}>Expires · {new Date(p.expiresAt).toLocaleString(locale)}</Muted>
      <Muted colors={colors}>{!allowApproval ? "This saved request has not been submitted." : p.destructive ? "This change may remove data or change its lifecycle. Check the target before approving." : p.operation === "other" ? "The details of this change cannot be summarized here. Verify its impact in PM before approving; otherwise decline." : "Approving submits this change to PM. It does not approve a production release."}</Muted></> : null}
    {awaitingResult ? <Muted colors={colors}>This change may already have been applied. Check the result; do not submit it again.</Muted> : null}
    {p.canRepropose && allowApproval ? <Muted colors={colors}>PM confirmed nothing was submitted. A new request needs a new approval.</Muted> : null}
    {uncertain ? <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Could not confirm the action. Refresh the saved request before taking another action.</Text> : null}
    <Row>
      {busy ? <Muted colors={colors}>Updating request…</Muted> : uncertain || stale ? <Button label="Refresh request" colors={colors} compact tone="secondary" onPress={() => void refresh()} /> : pending ? <>
        {allowApproval ? (p.destructive || p.operation === "other") && !confirming ? <Button label="Review impact" colors={colors} tone="danger" compact onPress={() => setConfirming(true)} /> : <Button label={confirming ? "Confirm approval" : "Approve"} colors={colors} tone={p.destructive ? "danger" : "primary"} compact onPress={() => void act("approve")} /> : null}
        <Button label="Reject" colors={colors} compact tone="secondary" onPress={() => void act("reject")} />
      </> : awaitingResult ? <Button label="Check result" colors={colors} compact onPress={() => void act("check")} /> : p.canRepropose && allowApproval ? <Button label="Request fresh approval" colors={colors} compact tone="secondary" onPress={() => void act("retry")} /> : null}
      {onOpenTarget ? <Button label="View in PM" colors={colors} compact tone="secondary" onPress={onOpenTarget} /> : null}
      {onOpenBot ? <Button label="Open bot" colors={colors} compact tone="secondary" onPress={onOpenBot} /> : null}
    </Row>
  </Card>;
}
