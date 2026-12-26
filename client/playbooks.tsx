import { useTranslation } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import type { Playbook } from "../shared/bot";
import { parsePlaybookTriggers } from "../shared/playbooks";
import { localizePhrase, messages } from "./i18n";
import { Button, Field, Muted, NavRow, Row, Section, Text, type Colors } from "./ui";

interface Draft {
  id: string | null;
  name: string;
  triggers: string;
  instructions: string;
}

export function BotPlaybooks({ playbooks, colors, onSave }: {
  playbooks: Playbook[];
  colors: Colors;
  onSave(playbooks: Playbook[]): Promise<boolean>;
}) {
  const { locale } = useTranslation(messages);
  const [draft, edit] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState(false);

  const open = (item?: Playbook) => {
    setConfirmDelete(false);
    setError(false);
    edit({ id: item?.id ?? null, name: item?.name ?? "", triggers: item?.triggers.join(", ") ?? "", instructions: item?.instructions ?? "" });
  };

  const submit = async (remove: boolean) => {
    if (!draft || saving) return;
    if (remove && !confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    const triggers = parsePlaybookTriggers(draft.triggers);
    if (!remove && (!draft.name.trim() || !draft.instructions.trim() || !triggers.length)) return;
    const entry = { id: draft.id ?? crypto.randomUUID(), name: draft.name.trim().slice(0, 120), triggers, instructions: draft.instructions.trim().slice(0, 20_000) };
    const next = remove ? playbooks.filter((item) => item.id !== draft.id)
      : draft.id ? playbooks.map((item) => item.id === draft.id ? entry : item)
      : [...playbooks, entry];
    setSaving(true);
    setError(false);
    try {
      if (await onSave(next)) edit(null);
      else setError(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Section title="Playbooks" colors={colors}>
      <Muted colors={colors}>A playbook gives the bot instructions when its trigger words match the first message of a new chat.</Muted>
      {playbooks.map((item) => (
        <NavRow key={item.id} colors={colors} dynamic icon="BookOpen" label={item.name} hint={item.triggers.join(", ")} onPress={() => open(item)} />
      ))}
      <Row><Button label="New playbook" colors={colors} onPress={() => open()} /></Row>
      {draft ? (
        <Modal title={localizePhrase(draft.id ? "Edit playbook" : "New playbook", locale)} open onOpenChange={(next) => { if (!next && !saving) edit(null); }}>
          <Modal.Content>
            <Field label="Name" colors={colors} value={draft.name} onChangeText={(name) => edit({ ...draft, name })} />
            <Field label="Trigger words (comma separated)" colors={colors} value={draft.triggers} onChangeText={(triggers) => edit({ ...draft, triggers })} />
            <Field label="Playbook steps" colors={colors} value={draft.instructions} onChangeText={(instructions) => edit({ ...draft, instructions })} multiline minHeight={120} />
            {error ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not save the bot settings.</Text> : null}
            <Row>
              {draft.id ? <Button label={confirmDelete ? "Confirm delete" : "Delete"} colors={colors} tone="danger" disabled={saving} onPress={() => void submit(true)} /> : null}
              <Button label="Cancel" colors={colors} tone="secondary" disabled={saving} onPress={() => edit(null)} />
              <Button label="Save" colors={colors} disabled={saving || !draft.name.trim() || !draft.instructions.trim() || !parsePlaybookTriggers(draft.triggers).length}
                onPress={() => void submit(false)} />
            </Row>
          </Modal.Content>
        </Modal>
      ) : null}
    </Section>
  );
}
