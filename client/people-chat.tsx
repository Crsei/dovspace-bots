import { defineSettings } from "@getpaseo/plugin";
import { useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, View, type ScrollView as NativeScrollView } from "react-native";
import { z } from "zod";
import { peopleListRpc, peopleMessagesRpc, peopleSendRpc, personEnrollRpc, personInviteRpc, personPairRpc, type PeopleMessage, type PersonContact, type PersonProfile } from "../shared/people-chat";
import { ConversationBubble, ConversationComposer, ConversationHeading, PersonAvatar } from "./conversation-ui";
import { localizePhrase, messages } from "./i18n";
import { requestKey } from "./team-draft";
import { Button, Field, IconButton, Muted, Row, SearchInput, Text, type Colors } from "./ui";

// Per device, per installation host. The host's shared bot settings and bot exports never contain a person's key.
const deviceProfiles = defineSettings({ id: "people-profiles", scope: "device", version: 1, schema: z.object({ byHost: z.record(z.string(), z.string()).default({}) }) });
const NO_CONTACTS: PersonContact[] = [];

export function usePeople(hostId: string) {
  const settings = useSettings(deviceProfiles), list = useRpc(peopleListRpc);
  const token = settings.status === "ready" ? settings.values.byHost[hostId] : undefined;
  const [result, setResult] = useState<{ token: string; profile: PersonProfile; contacts: PersonContact[] } | null>(null);
  const [failed, setFailed] = useState(false), [rev, bump] = useState(0);
  const refresh = useCallback(() => bump(n => n + 1), []);
  useEffect(() => {
    if (!token) return;
    let live = true, busy = false, timer: ReturnType<typeof setTimeout> | undefined;
    const update = async () => {
      if (busy || !live || AppState.currentState === "background" || AppState.currentState === "inactive") return;
      clearTimeout(timer); busy = true;
      try { const data = await list({ token }); if (live) { setResult({ token, ...data }); setFailed(false); } }
      catch { if (live) setFailed(true); }
      finally { busy = false; if (live) timer = setTimeout(() => void update(), 5000); }
    };
    void update();
    const watch = AppState.addEventListener("change", s => { if (s === "active") void update(); else clearTimeout(timer); });
    return () => { live = false; clearTimeout(timer); watch.remove(); };
  }, [token, list, rev]);
  return { settings, token, profile: result?.token === token ? result?.profile : undefined, contacts: (result?.token === token ? result?.contacts : undefined) ?? NO_CONTACTS,
    failed: !!token && failed, refresh, ready: settings.status === "ready" && (!token || result?.token === token || failed),
    async saveToken(key: string) {
      if (settings.status !== "ready") return false;
      const saved = await settings.save({ byHost: { ...settings.values.byHost, [hostId]: key } }, settings.revision);
      if (!saved) void settings.reload();
      return saved;
    } };
}

export function PairContactDialog({ member, colors, token, profile, deviceReady, saveToken, refresh, onClose, onPaired }: {
  member?: string; colors: Colors; token?: string; profile?: PersonProfile; deviceReady: boolean; saveToken(key: string): Promise<boolean>; refresh(): void; onClose(): void; onPaired(contact: PersonProfile): void;
}) {
  const { locale } = useTranslation(messages);
  const enroll = useRpc(personEnrollRpc), invite = useRpc(personInviteRpc), pair = useRpc(personPairRpc);
  const [name, setName] = useState(""), [code, setCode] = useState("");
  const [created, setCreated] = useState<{ code: string; expiresAt: string } | null>(null), [error, setError] = useState("");
  const [busy, setBusy] = useState(false), lock = useRef(false), unsaved = useRef<string | null>(null);
  const run = async (action: () => Promise<void>, failure: string) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError("");
    try { await action(); } catch { setError(failure); } finally { lock.current = false; setBusy(false); }
  };
  return <Modal open title={localizePhrase("Pair a contact", locale)} onOpenChange={open => { if (!open && !busy) onClose(); }}><Modal.Content>
    {member && <Text translate={false} style={{ color: colors.foreground, fontWeight: "600" }}>{member} · PM</Text>}
    {member && <Muted colors={colors}>Confirm the invitation code with this person privately. Device names can differ from PM names.</Muted>}
    <Muted colors={colors}>Share messages between two paired devices on this host. This is not a PM account.</Muted>
    {!deviceReady ? <Muted colors={colors}>Device profile unavailable. Reopen after checking the connection.</Muted> : !token ? <>
      <Field colors={colors} label="Your chat name" value={name} onChangeText={setName} />
      <Button colors={colors} label="Create device profile" disabled={busy || !name.trim() || name.trim().length > 64} onPress={() => void run(async () => {
        unsaved.current ??= (await enroll({ name: name.trim() })).token;
        if (!await saveToken(unsaved.current)) throw new Error("Device write failed");
        unsaved.current = null;
      }, "Could not save this device profile. Try again.")} />
    </> : <>
      {profile && <Text translate={false} style={{ color: colors.foreground, fontWeight: "600" }}>{profile.name}</Text>}
      <Button colors={colors} compact tone="secondary" label="Generate one-time invitation" disabled={busy} onPress={() => void run(async () => { setCreated(await invite({ token })); }, "Could not create an invitation. Check the host connection.")} />
      {created && <View style={{ gap: 4 }}><Text accessibilityLabel={localizePhrase("Your invitation code", locale)} selectable translate={false} style={{ color: colors.foreground, backgroundColor: colors.surface2, padding: 8, borderRadius: 6 }}>{created.code}</Text>
        <Muted colors={colors}>Give this code privately to your contact. Expires at <Text translate={false}>{new Date(created.expiresAt).toLocaleTimeString(locale)}</Text></Muted></View>}
      <Field colors={colors} label="Contact’s invitation code" autoCapitalize="none" value={code} onChangeText={setCode} />
      <Button colors={colors} label="Connect contact" disabled={busy || !code.trim()} onPress={() => void run(async () => { const { contact } = await pair({ token, code: code.trim() }); refresh(); onPaired(contact); }, "Could not pair. Check the host and ask for a fresh invitation.")} />
    </>}
    {!!error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error}</Text>}<Button colors={colors} compact tone="secondary" label="Close" disabled={busy} onPress={onClose} />
  </Modal.Content></Modal>;
}

function mergeMessages(previous: PeopleMessage[], incoming: PeopleMessage[]) {
  if (!incoming.length) return previous;
  const bySequence = new Map(previous.map(m => [m.sequence, m]));
  for (const m of incoming) bySequence.set(m.sequence, m);
  return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}

const Draft = z.object({ text: z.string(), request: z.string().optional() });
export function PersonConversation({ colors, compact, profile, peer, token, latestSequence, draft: stored, onDraft, onBack, refreshContacts }: {
  colors: Colors; compact: boolean; profile: PersonProfile; peer: PersonProfile; token: string; latestSequence?: number; draft: string; onDraft(value: string): void; onBack?: () => void; refreshContacts(): void;
}) {
  const { locale } = useTranslation(messages);
  const list = useRpc(peopleMessagesRpc), send = useRpc(peopleSendRpc);
  const [rows, setRows] = useState<PeopleMessage[]>([]), through = useRef<number | undefined>(undefined);
  const [hasOlder, setHasOlder] = useState(false), [earlier, setEarlier] = useState(false), [loaded, setLoaded] = useState(false), [refresh, bump] = useState(0);
  const [failed, setFailed] = useState(false), [sendError, setSendError] = useState(false), [sending, setSending] = useState(false), locked = useRef(false);
  const [find, setFind] = useState(false), [query, setQuery] = useState(""), [match, setMatch] = useState(0);
  const scroll = useRef<NativeScrollView>(null), following = useRef(true), positions = useRef(new Map<number, number>());
  const persist = useRef(onDraft); persist.current = onDraft;
  let draft: { text: string; request?: string } = { text: "" };
  if (stored) { try { draft = Draft.parse(JSON.parse(stored)); } catch { draft = { text: stored }; } }
  useEffect(() => {
    let active = true;
    const read = async () => {
      try {
        let after = through.current;
        do {
          const p = await list({ token, peerId: peer.id, ...(after !== undefined && { after }) });
          if (!active) return;
          if (after === undefined) setHasOlder(p.hasOlder);
          setRows(old => mergeMessages(old, p.messages));
          const last = p.messages.at(-1)?.sequence;
          if (last !== undefined) through.current = last; else if (after === undefined) through.current = 0;
          if (!p.hasNewer || last === undefined || after === last) break;
          after = last;
        } while (active);
        setLoaded(true); setFailed(false);
      } catch { if (active) setFailed(true); }
    };
    void read(); return () => { active = false; };
  }, [list, token, peer.id, latestSequence, refresh]);
  const older = async () => {
    if (earlier || !rows.length) return; setEarlier(true); following.current = false;
    try { const p = await list({ token, peerId: peer.id, before: rows[0]!.sequence }); setRows(old => mergeMessages(old, p.messages)); setHasOlder(p.hasOlder); setFailed(false); }
    catch { setFailed(true); } finally { setEarlier(false); }
  };
  const submit = async () => {
    if (locked.current || !draft.text.trim()) return;
    locked.current = true; setSending(true); setSendError(false);
    const clientRequestId = draft.request ?? requestKey();
    persist.current(JSON.stringify({ text: draft.text, request: clientRequestId }));
    try {
      await send({ token, peerId: peer.id, text: draft.text.trim(), clientRequestId });
      persist.current(""); following.current = true; bump(n => n + 1); refreshContacts();
    } catch { setSendError(true); } finally { locked.current = false; setSending(false); }
  };
  const needle = find ? query.trim().toLocaleLowerCase() : "";
  const matches = needle ? rows.filter(m => m.text.toLocaleLowerCase().includes(needle)) : [];
  const index = Math.min(match, matches.length - 1), target = matches[index]?.sequence;
  useEffect(() => { if (target !== undefined) { const y = positions.current.get(target); if (y !== undefined) scroll.current?.scrollTo({ y: Math.max(0, y - 12), animated: false }); } }, [target]);
  return <View style={{ flex: 1, minHeight: 0, minWidth: 0, backgroundColor: colors.surface0 }}>
    <ConversationHeading colors={colors} compact={compact} title={peer.name} badge="Person" subtitle={localizePhrase("Private conversation · Paired contact", locale)} avatar={<PersonAvatar colors={colors} name={peer.name} size={40} />} onBack={onBack}>
      <IconButton colors={colors} icon="Search" label="Find in this chat" active={find} onPress={() => { setFind(!find); setQuery(""); setMatch(0); }} />
    </ConversationHeading>
    {find && <View style={{ padding: 9, gap: 4 }}><SearchInput colors={colors} autoFocus label="Search loaded message text" value={query} onChangeText={s => { setQuery(s); setMatch(0); }} />
      {!!needle && <Row><Muted colors={colors}>{matches.length ? `${index + 1} / ${matches.length}` : "No matches in loaded messages."}</Muted>
        <IconButton colors={colors} icon="ChevronUp" label="Previous match" disabled={matches.length < 2} onPress={() => setMatch((index - 1 + matches.length) % matches.length)} /><IconButton colors={colors} icon="ChevronDown" label="Next match" disabled={matches.length < 2} onPress={() => setMatch((index + 1) % matches.length)} /></Row>}</View>}
    <ScrollView ref={scroll} style={{ flex: 1 }} keyboardShouldPersistTaps="handled" scrollEventThrottle={32}
      onScroll={({ nativeEvent: e }) => { following.current = e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - 48; }} onContentSizeChange={() => { if (following.current && target === undefined) scroll.current?.scrollToEnd({ animated: false }); }}
      contentContainerStyle={{ width: "100%", maxWidth: 848, alignSelf: "center", padding: compact ? 12 : 24, gap: 16 }}>
      {hasOlder && <Button colors={colors} compact tone="secondary" label="Load earlier messages" disabled={earlier} onPress={() => void older()} />}
      {failed && <Row><Muted colors={colors}>Conversation unavailable. Saved messages remain visible.</Muted><Button colors={colors} compact tone="secondary" label="Refresh" onPress={() => bump(n => n + 1)} /></Row>}
      {!failed && !rows.length && <Muted colors={colors}>{loaded ? "No messages yet" : "Loading…"}</Muted>}
      {rows.map(m => { const outgoing = m.senderId === profile.id, sender = outgoing ? profile.name : peer.name;
        return <View key={m.sequence} onLayout={e => { positions.current.set(m.sequence, e.nativeEvent.layout.y); }} style={{ backgroundColor: target === m.sequence ? colors.surface2 : "transparent" }}><ConversationBubble colors={colors} outgoing={outgoing} sender={sender} time={new Date(m.at).toLocaleString(locale)} avatar={<PersonAvatar colors={colors} name={sender} size={30} />}>
          <Text translate={false} selectable style={{ color: colors.foreground, fontSize: 14, lineHeight: 21 }}>{m.text}</Text>
        </ConversationBubble></View>; })}
    </ScrollView>
    <View style={{ width: "100%", maxWidth: 848, alignSelf: "center", paddingHorizontal: compact ? 10 : 24, paddingBottom: 12, gap: 5 }}>
      {sendError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not confirm delivery. Retry to send the same message once.</Text>}
      <ConversationComposer colors={colors} compact={compact} recipient={peer.name} value={draft.text} onChangeText={text => { setSendError(false); onDraft(text ? JSON.stringify({ text }) : ""); }} maxLength={4000} onSend={() => void submit()} disabled={sending} />
    </View>
  </View>;
}
