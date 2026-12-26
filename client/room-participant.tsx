import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform } from "react-native";
import type { Participation } from "../shared/room-participant";
import { teamListRpc } from "../shared/team-chat";
import { workKey, type WorkScope } from "../shared/work-scope";
import { identifyInPm } from "./web";
import { localizePhrase, messages } from "./i18n";
import { Button, IconButton, Muted, Text, type Colors } from "./ui";

type RoomIdentity = Participation & { expired?: true };

interface IdentityDirectory {
  hostId: string;
  local: boolean;
  rooms: Map<string, RoomIdentity>;
  save(key: string, identity?: Participation): void;
}
const Context = createContext<IdentityDirectory | null>(null);

/** Opaque PM handles are short lived and never enter drafts, settings or navigation parameters. */
export function RoomIdentities({ hostId, local, children }: { hostId: string; local: boolean; children: ReactNode }) {
  const [rooms, setRooms] = useState(() => new Map<string, RoomIdentity>());
  // Expiry must hide saved room content even if the subscription stays quiet.
  // Keep the member selected until they reconnect or explicitly switch to host.
  useEffect(() => {
    let next = Infinity;
    for (const identity of rooms.values()) {
      if (!identity.expired) next = Math.min(next, Date.parse(identity.expiresAt));
    }
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => {
      setRooms(current => {
        const updated = new Map(current);
        for (const [key, identity] of current) {
          if (!identity.expired && Date.parse(identity.expiresAt) <= Date.now()) {
            updated.set(key, { ...identity, expired: true });
          }
        }
        return updated;
      });
    }, Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [rooms]);
  const directory = useMemo<IdentityDirectory>(() => ({ hostId, local, rooms,
    save(key, identity) {
      setRooms(old => {
        const next = new Map(old);
        if (identity) next.set(key, identity);
        else next.delete(key);
        return next;
      });
    },
  }), [hostId, local, rooms]);
  return <Context.Provider value={directory}>{children}</Context.Provider>;
}

export function useRoomIdentity(scope: WorkScope | null) {
  const directory = useContext(Context);
  return scope && directory ? directory.rooms.get(workKey(scope)) : undefined;
}

export function RoomIdentityButton({ scope, colors, compact }: { scope: WorkScope; colors: Colors; compact: boolean }) {
  const directory = useContext(Context);
  const { locale } = useTranslation(messages);
  const read = useRpc(teamListRpc);
  const [open, show] = useState(false), [busy, wait] = useState(false), [failed, fail] = useState(false);
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);
  const key = workKey(scope), viewer = directory?.rooms.get(key);
  if (!directory || (!viewer && (!directory.local || Platform.OS !== "web"))) return null;
  const { hostId, save } = directory;
  async function connect() {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    wait(true); fail(false);
    try {
      const result = await identifyInPm(scope, hostId, controller.signal);
      // Never display an identity until this host has verified the exact same ticket.
      await read({ scope, participant: result.ticket, limit: 1 });
      if (!controller.signal.aborted) { save(key, result); show(false); }
    } catch {
      if (!controller.signal.aborted) fail(true);
    } finally {
      current.current = null;
      if (!controller.signal.aborted) wait(false);
    }
  }
  return <>
    <IconButton compact={compact} icon={viewer ? "UserRoundCheck" : "UserRound"} colors={colors} label="Room identity" active={!!viewer}
      onPress={() => { fail(false); show(true); }} />
    {open && <Modal open title={localizePhrase("Room identity", locale)} onOpenChange={value => { if (!busy) show(value); }}>
      <Modal.Content>
        {viewer ? <Text translate={false} style={{ color: colors.foreground, fontWeight: "600" }}>{viewer.member.name} · PM</Text> :
          <Text style={{ color: colors.foreground, fontWeight: "600" }}>Host operator</Text>}
        <Muted colors={colors}>Use your signed-in PM name, personal read position and drafts in this room. The host still runs assistants. Only share it with trusted operators.</Muted>
        {viewer && <Muted colors={colors}>Member access lasts 15 minutes. Reconnect to continue with the same identity.</Muted>}
        {failed && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not verify this member. Check your PM login, project access and local PM connection.</Text>}
        <Button colors={colors} label={busy ? "Checking PM…" : viewer ? "Reconnect PM account" : "Use PM account"} disabled={busy} onPress={() => void connect()} />
        {viewer && <Button colors={colors} tone="secondary" disabled={busy} label="Switch to host operator" onPress={() => { save(key); show(false); }} />}
        <Button colors={colors} tone="secondary" disabled={busy} label="Close" onPress={() => show(false)} />
      </Modal.Content>
    </Modal>}
  </>;
}
