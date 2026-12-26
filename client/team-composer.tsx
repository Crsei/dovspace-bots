import { useRef, useState } from "react";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, View, type TextInput } from "react-native";
import type { Bot } from "../shared/bot";
import type { WorkScope } from "../shared/work-scope";
import type { TeamDraft } from "./team-draft";
import type { AutonomousWork } from "../shared/autonomy";
import type { Collaboration } from "../shared/team-chat";
import type { Participation } from "../shared/room-participant";
import { roomRecipients } from "../shared/room-routing";
import { localizePhrase, messages } from "./i18n";
import { messageTargets } from "./team-mentions";
import { TaskChoices } from "./team-room-forms";
import { MemberName } from "./team-timeline";
import { ConversationComposer } from "./conversation-ui";
import { Button, Card, IconButton, Muted, Row, Text, type Colors } from "./ui";

export function TeamComposer({ draft, change, send, sending, members, leadRef, colors, compact, recipient, scope, delivered,
  listeners, collaborations, works, viewer, error, closeReply }: {
  draft: TeamDraft; change(d: TeamDraft): void; send(draft: TeamDraft): void; sending: boolean; members: Bot[]; leadRef: string; colors: Colors; scope: WorkScope; delivered: boolean;
  compact: boolean; recipient: string;
  listeners: string[]; collaborations: Collaboration[]; works: AutonomousWork[]; viewer?: Participation; error?: string; closeReply?(): void;
}) {
  const [picker, setPicker] = useState<"members" | "task" | "dismissed" | null>(null);
  const input = useRef<TextInput>(null);
  const { locale } = useTranslation(messages);
  const [editing, setEditing] = useState(false);
  const canAssign = viewer?.member.assign ?? true;
  const canDiscuss = viewer?.member.discuss ?? true;
  const discussionOnly = !canAssign || draft.discussionOnly === true;
  const mentioned = draft.mentions;
  const targets = discussionOnly ? { refs: [], unresolved: false } : messageTargets(draft.text, mentioned, members);
  const suffix = targets.unresolved ? /(?:^|\s)@([^@\s]*)$/u.exec(draft.text) : null;
  const address = roomRecipients({ lead: leadRef, mentions: targets.refs, active: listeners, reply: draft.reply,
    discussionOnly, collaborations, works });
  const unavailable = targets.unresolved || address.ids.some(id => !members.some(b => b.id === id));
  function submit() {
    if (sending || unavailable || draft.request) return;
    send({ ...draft, discussionOnly, mentions: targets.refs, expectedRecipients: [...address.ids] });
  }
  if (!canAssign && !canDiscuss) return <Muted colors={colors} style={{ padding: 16 }}>You can read this project, but cannot post or assign work.</Muted>;
  const showMembers = !discussionOnly && !sending && !draft.request && (picker === "members" || (!picker && !!suffix));
  const query = suffix?.[1]?.toLocaleLowerCase();
  const full = mentioned.length >= 12;
  const options = showMembers ? members
    .filter(b => (!full || mentioned.includes(b.id)) && (!query || b.name.toLocaleLowerCase().startsWith(query)))
    .map(b => ({
      id: b.id, label: `@${b.name}${b.title ? ` · ${b.title}` : ""}`, icon: "AtSign", selected: mentioned.includes(b.id),
    })) : [];
  const removeMember = (id: string) => change({ ...draft, mentions: mentioned.filter(m => m !== id) });
  const pickMember = (id: string) => {
    // Confirming a typed mention must never drop an already selected recipient.
    if (!suffix && mentioned.includes(id)) removeMember(id);
    else change({ ...draft, text: suffix ? draft.text.slice(0, draft.text.lastIndexOf("@")) : draft.text,
      mentions: mentioned.includes(id) ? mentioned : [...mentioned, id] });
    setPicker(null);
  };
  if (draft.request && !delivered) return <ScrollView keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, maxHeight: "50%" }}>
    <Card colors={colors}>
      <Row>{viewer ? <Text translate={false} style={{ color: colors.foreground }}>{viewer.member.name}</Text> : <Muted colors={colors}>Host operator</Muted>}
        <Muted colors={colors}>{sending ? "Sending…" : "Send not confirmed"}</Muted></Row>
      {!!error && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{error}</Text>}
      <Text numberOfLines={3} translate={false} selectable style={{ color: colors.foreground }}>{draft.text}</Text>
      {draft.task && <Text translate={!draft.task.title} style={{ color: colors.foregroundMuted }}>{draft.task.title || "PM task"}</Text>}
      {!sending && (editing ? <>
        <Text style={{ color: colors.statusWarning }}>Check the conversation first. Sending an edited copy creates a new message.</Text>
        <Row>
          <Button colors={colors} tone="secondary" label="Cancel" onPress={() => setEditing(false)} />
          <Button colors={colors} label="Restore as draft" onPress={() => { setEditing(false); change({ ...draft, request: null, expectedRecipients: undefined }); }} />
          <Button colors={colors} tone="danger" label="Dismiss pending message" onPress={() => { setEditing(false); change({ text: "", mentions: [], task: null, reply: null, request: null }); }} />
        </Row>
      </> : <>
        <Muted colors={colors}>Check the conversation or retry. Retrying sends this message only once.</Muted>
        <Row><Button colors={colors} label="Retry send" onPress={() => send(draft)} />
          <Button colors={colors} tone="secondary" label="Edit or discard" onPress={() => setEditing(true)} /></Row>
      </>)}
    </Card>
  </ScrollView>;
  return <View style={{ flexShrink: 1, maxHeight: "80%", alignSelf: "center", width: "100%", maxWidth: 896,
    paddingHorizontal: compact ? 12 : 24, paddingBottom: compact ? 8 : 16, paddingTop: 4, gap: 6 }}>
    <ScrollView keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, maxHeight: 160 }}
      contentContainerStyle={{ gap: 4, paddingHorizontal: 4 }}>
      {draft.reply && <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 8,
        borderLeftWidth: 2, borderColor: colors.accent }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Muted colors={colors}>Replying to:</Muted>
          <Text translate={false} numberOfLines={2} style={{ color: colors.foreground, fontSize: 13 }}>{draft.reply.preview}</Text>
        </View>
        <IconButton icon="X" colors={colors} compact={compact} label={closeReply ? "Back to discussion" : "Remove reply"}
          onPress={closeReply ?? (() => change({ ...draft, reply: null }))} />
      </View>}
      {draft.task && <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="ListChecks" size={16} color={colors.foregroundMuted} />
        <Text translate={!draft.task.title} numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, flexShrink: 1 }}>{draft.task.title || "PM task"}</Text>
        <IconButton icon="X" colors={colors} compact={compact} label="Remove task link" onPress={() => change({ ...draft, task: null })} />
      </View>}
      {unavailable ? <View>
        <Muted colors={colors}>{showMembers && suffix ? "Select a teammate to add or remove a mention."
          : "Choose an active teammate for each mention, or remove the mention before sending."}</Muted>
        {mentioned.some(id => !members.some(b => b.id === id)) && <Button colors={colors} compact tone="secondary" label="Remove unavailable recipients"
          onPress={() => change({ ...draft, mentions: mentioned.filter(id => members.some(b => b.id === id)) })} />}
      </View> : discussionOnly ? <Muted colors={colors}>Saved in this room. No assistants will start.</Muted> :
        <Row style={{ gap: 6 }}>
          <Muted colors={colors}>{address.kind === "reply" ? "Reply goes to" : address.kind === "owner" ? "Work owner" : "Will receive"}</Muted>
          {address.ids.map(id => <View key={id} style={{ flexDirection: "row", alignItems: "center", maxWidth: "100%",
            paddingLeft: 8, paddingRight: mentioned.includes(id) ? 0 : 8, minHeight: 28, borderRadius: 8, backgroundColor: colors.surface1 }}>
            <MemberName id={id} colors={colors} members={members} />
            {mentioned.includes(id) && <IconButton colors={colors} icon="X" label={localizePhrase("Remove @{{name}}", locale)
              .replace("{{name}}", members.find(b => b.id === id)!.name)} onPress={() => removeMember(id)} />}
          </View>)}
        </Row>}
    </ScrollView>
    <ConversationComposer colors={colors} compact={compact} recipient={recipient} value={draft.text} maxLength={8000} inputRef={input}
      onChangeText={text => { setPicker(null); change({ ...draft, text }); }} disabled={sending || !!draft.request} sendBlocked={unavailable}
      sendLabel={discussionOnly ? "Post" : "Send"} placeholder={discussionOnly ? localizePhrase("Discuss without starting an assistant…", locale)
        : localizePhrase("Message {{name}} · @ to choose teammates", locale).replace("{{name}}", recipient)}
      onSend={() => { setPicker(null); submit(); }}
      menu={showMembers ? {
        items: options, onPick: pickMember, onDismiss: () => setPicker("dismissed"),
        hint: full ? "Up to twelve teammates can be selected." : !options.length ? "No matching teammates" : undefined,
      } : undefined}
      actions={<>
        {!discussionOnly && <IconButton colors={colors} compact={compact} icon="AtSign" label="@ Teammates" active={showMembers}
          onPress={() => { setPicker(showMembers ? "dismissed" : "members"); input.current?.focus(); }} />}
        <IconButton colors={colors} compact={compact} icon="Link2" label="Link a task" active={!!draft.task || picker === "task"}
          onPress={() => setPicker("task")} />
        {canDiscuss && canAssign && <Pressable accessibilityRole="checkbox" aria-checked={discussionOnly}
          accessibilityLabel={localizePhrase("Discuss only", locale)} onPress={() => { setPicker(null); change({ ...draft, discussionOnly: !discussionOnly }); }}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8,
            minHeight: compact ? 36 : 30, borderRadius: 8, maxWidth: "100%", backgroundColor: discussionOnly || pressed ? colors.surface2 : colors.surface1 })}>
          <Icon name={discussionOnly ? "Check" : "MessageCircle"} size={15} color={discussionOnly ? colors.accent : colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 13, fontWeight: "500", color: discussionOnly ? colors.foreground : colors.foregroundMuted }}>Discuss only</Text>
        </Pressable>}
      </>} />
    {picker === "task" && <Modal title={localizePhrase("Link a task", locale)} open onOpenChange={open => { if (!open) setPicker(null); }}>
      <Modal.Content>
        <Text translate={false} style={{ color: colors.foregroundMuted }}>{recipient}</Text>
        <TaskChoices scope={scope} selected={draft.task?.id ?? null} colors={colors} onSelect={task => { change({ ...draft, task }); setPicker(null); }} />
      </Modal.Content>
    </Modal>}
  </View>;
}
