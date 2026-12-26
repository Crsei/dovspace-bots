import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, copyText } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { MAX_ACTIVE_PARTICIPANTS, TEAM_DUTY_LIMIT, newTeamId, type Bot, type BotDefaults, type Team, type TeamLogo, type TeamSeat } from "../shared/bot";
import { AVATAR_PALETTE_COUNT, paletteSwatch } from "../shared/avatar";
import { isTeamMember, teamBots, teamDuty, teamLogoOf, saveTeam, type TeamDraft } from "../shared/team";
import { scopeAllows } from "../shared/pm";
import type { WorkScope } from "../shared/work-scope";
import { botsShareExportTeamRpc, botsShareImportTeamRpc } from "../shared/rpc";
import { Avatar, TeamAvatar } from "./avatar";
import { AvatarPictureFields } from "./avatar-picture";
import { localizePhrase, messages } from "./i18n";
import { TeamPresetsDialog } from "./team-presets";
import { Button, Card, Chip, Field, IconButton, Muted, NavRow, Row, Text, type Colors } from "./ui";

export function TeamsPanel({
  teams,
  bots,
  defaults,
  localPm,
  colors,
  stacked,
  onSave,
  onTeam,
  onOpenBot,
  onImported,
}: {
  teams: Team[];
  bots: Bot[];
  defaults?: BotDefaults;
  localPm: boolean;
  colors: Colors;
  stacked: boolean;
  onSave(teams: Team[]): Promise<boolean>;
  onTeam(teamId:string):void;
  onOpenBot(botId: string): void;
  onImported(bots: Bot[], teams: Team[]): Promise<boolean>;
}) {
  const { locale } = useTranslation(messages);
  const [editing, setEditing] = useState<Team | "new" | null>(null);
  const [fileOpen, setFileOpen] = useState(false);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const created = createdId ? teams.find(team => team.id === createdId) : null;
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const remove = async (team: Team) => {
    if (confirmId !== team.id) {
      setConfirmId(team.id);
      return;
    }
    setConfirmId(null);
    if (!(await onSave(teams.filter((candidate) => candidate.id !== team.id)))) {
      setError("Could not save the team list.");
    }
  };

  return (
    <View style={{ gap: 14 }}>
      <Row>
        <Muted colors={colors} style={{ flex: 1, minWidth: 140 }}>Your bots, their teams and who leads them.</Muted>
        <Button label="Team file" colors={colors} compact tone="secondary" onPress={() => setFileOpen(true)} />
        <Button label="New team" colors={colors} compact tone="secondary" onPress={() => setEditing("new")} />
        <Button label="Team presets" colors={colors} compact onPress={() => setPresetsOpen(true)} />
      </Row>
      {created && <Row>
        <Icon name="Check" color={colors.statusSuccess} size={16} />
        <Text translate={false} style={{ color: colors.foreground, flex: 1, minWidth: 120 }}>
          {`${localizePhrase("Team created", locale)} · ${created.name}`}
        </Text>
        <Button label="Open team" colors={colors} tone="secondary" compact onPress={() => onTeam(created.id)} />
        {created.leadBotId && !bots.find(bot => bot.id === created.leadBotId)?.pm.projectIds.length &&
          <Button label="Open lead settings" colors={colors} tone="secondary" compact onPress={() => onOpenBot(created.leadBotId!)} />}
      </Row>}
      {presetsOpen && <TeamPresetsDialog colors={colors} bots={bots} teams={teams} defaults={defaults} localPm={localPm}
        onImported={onImported} onClose={() => setPresetsOpen(false)} onCreated={id => {
          setPresetsOpen(false);
          setCreatedId(id);
        }} />}
      {teams.length === 0 ? <Card colors={colors}><Muted colors={colors}>No teams yet.</Muted></Card> : null}
      {teams.map((team) => {
        const { lead, members } = teamBots(team, bots);
        return (
          <Card key={team.id} colors={colors} style={{ padding: 14, gap: 12 }}>
            <Row>
              <TeamAvatar logo={teamLogoOf(team)} size={32} />
              <Text translate={false} style={{ color: colors.foreground, fontSize: 15, fontWeight: "600", flex: 1, minWidth: 90 }}>{team.name}</Text>
              <Button label="Edit" colors={colors} compact tone="secondary" onPress={() => { setConfirmId(null); setEditing(team); }} />
              {confirmId === team.id ? (
                <>
                  <Button label="Confirm delete" colors={colors} compact tone="danger" onPress={() => void remove(team)} />
                  <Button label="Cancel" colors={colors} compact tone="secondary" onPress={() => setConfirmId(null)} />
                </>
              ) : <IconButton colors={colors} icon="Trash2" label="Delete team" onPress={() => void remove(team)} />}
            </Row>
            <Row>
              <Button label="Open team" colors={colors} tone="secondary" onPress={() => onTeam(team.id)} />
              {(!lead?.pm.workspaceId || !lead.pm.projectIds.length) && <Text style={{ color: colors.statusWarning, flexShrink: 1 }}>
                {lead ? "Choose a PM workspace and project for the lead." : "Assign a lead to open team projects."}
              </Text>}
            </Row>
            {team.sharedInstructions ? <Text translate={false} style={{ color: colors.foregroundMuted }}>{team.sharedInstructions.slice(0, 240)}</Text> : null}
            <View style={{ flexDirection: stacked ? "column" : "row", alignItems: stacked ? "stretch" : "center", gap: 10 }}>
              <View style={{ width: stacked ? undefined : "36%", gap: 5 }}>
                <Muted colors={colors} style={{ paddingHorizontal: 3 }}>Lead</Muted>
                {lead ? <TeamBot colors={colors} team={team} bot={lead} onPress={() => onOpenBot(lead.id)} /> : <Muted colors={colors}>No active lead.</Muted>}
              </View>
              {!stacked && lead && members.length ? <Icon name="ArrowRight" size={17} color={colors.foregroundMuted} /> : null}
              <View style={{ flex: stacked ? undefined : 1, minWidth: 0, gap: 5 }}>
                <Muted colors={colors} style={{ paddingHorizontal: 3 }}>Members</Muted>
                {members.length ? members.map((member) => <TeamBot key={member.id} colors={colors} team={team} bot={member} onPress={() => onOpenBot(member.id)} />)
                  : <Muted colors={colors}>No active members.</Muted>}
              </View>
            </View>
          </Card>
        );
      })}
      {error ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error}</Text> : null}
      {editing ? (
        <Modal title={editing === "new" ? localizePhrase("New team", locale) : editing.name} open onOpenChange={(open) => { if (!open) setEditing(null); }}>
          <Modal.Content>
            <TeamEditor team={editing === "new" ? null : editing} teams={teams} bots={bots} colors={colors}
              onCancel={() => setEditing(null)} onSaved={async (next) => {
                const saved = await onSave(next);
                if (saved) setEditing(null);
                return saved;
              }} onOpenBot={onOpenBot} />
          </Modal.Content>
        </Modal>
      ) : null}
      {fileOpen ? (
        <Modal title={localizePhrase("Team file", locale)} open onOpenChange={(open) => { if (!open) setFileOpen(false); }}>
          <Modal.Content><TeamFilePanel colors={colors} bots={bots} onImported={onImported} /></Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

export function TeamMembers({ team, teams, bots, scope, projectName, colors, compact, onTeamMap, onOpenBot, onSaveTeams }: {
  team: Team; teams: Team[]; bots: Bot[]; scope: WorkScope | null; projectName: string; colors: Colors; compact: boolean;
  onTeamMap(): void; onOpenBot?(id: string): void; onSaveTeams?(teams: Team[]): Promise<boolean>;
}) {
  const [editing, setEditing] = useState<Team | null>(null);
  const ids = new Set(team.leadBotId ? [team.leadBotId, ...team.memberIds] : team.memberIds);
  const lead = bots.find(b => b.id === team.leadBotId && !b.archived);
  return <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ width: "100%", maxWidth: 720, alignSelf: "center", padding: compact ? 12 : 22, gap: 16 }}>
    <Row>
      <View style={{ flex: 1, minWidth: 120, gap: 4 }}>
        <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 16 }}>Project access</Text>
        <Text translate={false} style={{ color: colors.foregroundMuted }}>{projectName}</Text>
      </View>
      <Button colors={colors} label="Edit team" onPress={() => onSaveTeams ? setEditing(team) : onTeamMap()} />
      <IconButton colors={colors} compact={compact} icon="Network" label="Team map" onPress={onTeamMap} />
    </Row>
    {!scope && <Card colors={colors}>
      <Text style={{ color: colors.statusWarning }}>{lead ? "Choose a PM workspace and project for the lead." : "Assign a lead to open team projects."}</Text>
      {lead && onOpenBot && <Button label="Open lead settings" colors={colors} tone="secondary" onPress={() => onOpenBot(lead.id)} />}
    </Card>}
    <Muted colors={colors}>Only active teammates with access to this project can receive assignments and mentions.</Muted>
    <Card colors={colors} style={{ gap: 0, paddingVertical: 0 }}>
      <Row style={{ paddingVertical: 12 }}>
        <Icon name="UserRound" size={20} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foreground }}>Host operator</Text>
      </Row>
      {Array.from(ids, id => {
        const bot = bots.find(b => b.id === id);
        const seat = team.seats?.find(entry => entry.botId === id);
        const duty = seat?.duty || bot?.title || bot?.description;
        const allowed = !!bot && !bot.archived && !!scope && scope.teamId === team.id && !!lead && scopeAllows(lead.pm, scope) && scopeAllows(bot.pm, scope);
        const access = !bot ? "Unavailable teammate" : bot.archived ? "Archived teammate" : !scope ? "Project scope unavailable"
          : allowed ? "In project scope" : "Outside project scope";
        return <Row key={id} style={{ borderTopWidth: 1, borderColor: colors.border, paddingVertical: 12, flexWrap: "nowrap", gap: 12 }}>
          {bot && <Avatar avatar={bot.avatar} size={36} />}
          <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
            <Row><Text translate={false} style={{ color: colors.foreground, flexShrink: 1, fontWeight: "600" }}>{bot?.name}</Text>
              <Muted colors={colors}>{id === team.leadBotId ? "Team lead" : "Team member"}</Muted></Row>
            {!!duty && <Text translate={false} style={{ color: colors.foreground }}>{duty}</Text>}
            {allowed && <Muted colors={colors}>{id === team.leadBotId ? "Default recipient"
              : seat?.active ? "Also receives new topics" : "Mentions, replies and assignments only"}</Muted>}
            <Text style={{ fontSize: 12, color: allowed ? colors.foregroundMuted : colors.statusWarning }}>{access}</Text>
          </View>
          {bot && onOpenBot && <IconButton colors={colors} compact={compact} icon="ArrowUpRight"
            label={allowed || bot.archived ? "Open bot" : "Review project access"} onPress={() => onOpenBot(id)} />}
        </Row>;
      })}
    </Card>
    {!!team.sharedInstructions && <View style={{ gap: 6 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>Shared instructions</Text>
      <Text translate={false} selectable style={{ color: colors.foreground, lineHeight: 22 }}>{team.sharedInstructions}</Text>
    </View>}
    {editing && onSaveTeams && <Modal title={editing.name} open onOpenChange={open => { if (!open) setEditing(null); }}>
      <Modal.Content>
        <TeamEditor team={editing} teams={teams} bots={bots} colors={colors} onCancel={() => setEditing(null)} onOpenBot={onOpenBot}
          onSaved={async next => {
            const saved = await onSaveTeams(next);
            if (saved) setEditing(null);
            return saved;
          }} />
      </Modal.Content>
    </Modal>}
  </ScrollView>;
}

function TeamBot({ team, bot, colors, onPress }: { team: Team; bot: Bot; colors: Colors; onPress(): void }) {
  return (
    <View style={{ backgroundColor: colors.surface0, borderRadius: 8, borderWidth: 1, borderColor: colors.border }}>
      <NavRow colors={colors} label={bot.name} dynamic
        hint={[teamDuty(team, bot.id) || bot.title, bot.provider, bot.model].filter(Boolean).join(" · ")}
        leading={<Avatar avatar={bot.avatar} size={32} />} onPress={onPress} />
    </View>
  );
}

function TeamEditor({
  team,
  teams,
  bots,
  colors,
  onCancel,
  onSaved,
  onOpenBot,
}: {
  team: Team | null;
  teams: Team[];
  bots: Bot[];
  colors: Colors;
  onCancel(): void;
  onSaved(teams: Team[]): Promise<boolean>;
  onOpenBot?(botId: string): void;
}) {
  const { locale } = useTranslation(messages);
  const [teamId] = useState(() => team?.id ?? newTeamId());
  const [name, setName] = useState(team?.name ?? "");
  const [instructions, setInstructions] = useState(team?.sharedInstructions ?? "");
  const [memberIds, setMemberIds] = useState<string[]>(() => team?.leadBotId && !team.memberIds.includes(team.leadBotId)
    ? [team.leadBotId, ...team.memberIds] : team?.memberIds ?? []);
  const [leadBotId, setLeadBotId] = useState<string | null>(team?.leadBotId ?? null);
  const [logo, setLogo] = useState<TeamLogo | null>(team?.logo ?? null);
  const defaultLogo = teamLogoOf({ id: teamId, logo: null });
  const picture = logo ?? defaultLogo;
  const setPicture = (patch: Partial<TeamLogo>) => setLogo((current) => ({ ...(current ?? defaultLogo), ...patch }));
  const [uploading, setUploading] = useState(false);
  const [invalidPicture, setInvalidPicture] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingNow = useRef(false);
  const [seats, setSeats] = useState<TeamSeat[]>(() => team?.seats ?? []);
  const joining = new Set(memberIds);
  const available = bots.filter(bot => !bot.archived || joining.has(bot.id));
  const byId = new Map(available.map(bot => [bot.id, bot]));
  const selected = memberIds.filter(id => byId.has(id) && !byId.get(id)?.archived);
  const chosenLead = leadBotId && selected.includes(leadBotId) ? leadBotId : selected[0];
  const activeCount = seats.filter(seat => seat.active && seat.botId !== chosenLead && joining.has(seat.botId)).length;
  const updateSeat = (botId: string, change: Partial<Pick<TeamSeat, "active" | "duty">>) => {
    setSeats(current => current.some(seat => seat.botId === botId)
      ? current.map(seat => seat.botId === botId ? { ...seat, ...change } : seat)
      : [...current, { botId, duty: "", active: false, ...change }]);
  };
  const chooseLead = (id: string | null) => {
    setLeadBotId(id);
    if (id && seats.some(seat => seat.botId === id && seat.active)) updateSeat(id, { active: false });
  };

  const toggle = (botId: string) => {
    const next = memberIds.includes(botId) ? memberIds.filter((id) => id !== botId) : [...memberIds, botId];
    setMemberIds(next);
    if (joining.has(botId)) setSeats(current => current.filter(seat => seat.botId !== botId));
    if (!chosenLead || !next.includes(chosenLead)) chooseLead(next.find(id => !byId.get(id)?.archived) ?? null);
  };

  const submit = async () => {
    if (savingNow.current) return;
    if (team && teams.find(candidate => candidate.id === team.id)?.updatedAt !== team.updatedAt) {
      setError("This team changed. Reopen the editor to review the latest members.");
      return;
    }
    if (!name.trim()) {
      setError("Give the team a name.");
      return;
    }
    if (name.trim().length > 120 || instructions.length > 20_000) {
      setError("Use up to 120 characters for the team name and 20,000 for shared instructions.");
      return;
    }
    if (!chosenLead) {
      setError("Pick at least one bot.");
      return;
    }
    if (seats.some(seat => seat.duty.trim().length > TEAM_DUTY_LIMIT)) {
      setError("Use up to 500 characters for each duty.");
      return;
    }
    if (activeCount > MAX_ACTIVE_PARTICIPANTS) {
      setError("Choose up to two additional participants.");
      return;
    }
    const draft: TeamDraft = {
      name: name.trim(),
      logo,
      leadBotId: chosenLead,
      memberIds,
      seats,
      sharedInstructions: instructions,
    };
    savingNow.current = true;
    setSaving(true);
    setError(null);
    try {
      const next = saveTeam(teams, team?.id ?? null, draft, teamId);
      if (!await onSaved(next)) setError("Could not save the team list.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      savingNow.current = false;
      setSaving(false);
    }
  };

  return (
    <View style={{ gap: 12 }}>
      <Muted colors={colors}>The lead is your main contact. Handoffs between teammates use only the PM scope they share.</Muted>
      <Field label="Team name" value={name} onChangeText={setName} colors={colors} />
      <Row>
        <TeamAvatar logo={picture} size={48} />
        <Muted colors={colors}>Colour</Muted>
        {Array.from({ length: AVATAR_PALETTE_COUNT }, (_, index) => {
          const selectedColour = picture.palette === index;
          return (
            <Pressable key={index} accessibilityRole="button" accessibilityState={{ selected: selectedColour }}
              accessibilityLabel={localizePhrase("Colour {{number}}", locale).replace("{{number}}", String(index + 1))}
              onPress={() => setPicture({ palette: selectedColour ? null : index })}
              style={{
                width: 24, height: 24, borderRadius: 12, backgroundColor: paletteSwatch(index),
                borderWidth: selectedColour ? 2 : 1, borderColor: selectedColour ? colors.foreground : colors.border,
              }} />
          );
        })}
      </Row>
      <AvatarPictureFields colors={colors} value={picture} onChange={setPicture} onUploadBusyChange={setUploading}
        onValidationChange={setInvalidPicture}
        labels={{
          seed: "Seed",
          imageUrl: "Image URL (optional)",
          regenerate: "New logo",
          upload: "Upload image",
          uploading: "Uploading…",
          remove: "Remove image",
          invalidImageUrl: "Enter an HTTP(S) image URL.",
          uploadError: "Choose a PNG, JPEG, WebP, or GIF image under 10 MB.",
        }} />
      <Muted colors={colors}>Lead (the user's main contact)</Muted>
      <Row>
        {selected.map((id) => {
          const bot = byId.get(id);
          return bot ? (
            <Chip key={id} label={bot.name} selected={chosenLead === id} colors={colors} onPress={() => chooseLead(id)} />
          ) : null;
        })}
      </Row>
      <Muted colors={colors}>Members</Muted>
      <Muted colors={colors}>Adding an assistant keeps its other teams and duties unchanged.</Muted>
      <Muted colors={colors}>Up to two more members can receive new topics with the lead in projects they can access. Mentions, replies and discussion-only messages do not include them automatically.</Muted>
      <View style={{ gap: 12 }}>
        {available.map((bot) => {
          const checked = joining.has(bot.id);
          const others = teams.filter(other => other.id !== teamId && isTeamMember(other, bot.id));
          const seat = seats.find(entry => entry.botId === bot.id);
          const active = !!seat?.active;
          const isLead = chosenLead === bot.id;
          const full = !active && activeCount >= MAX_ACTIVE_PARTICIPANTS;
          return (
            <View key={bot.id} style={{ gap: 8 }}>
            <Row style={{ flexWrap: "nowrap" }}>
              <Pressable accessibilityRole="checkbox" aria-checked={checked} onPress={() => toggle(bot.id)}
                style={{ flex: 1, minWidth: 0, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: checked ? colors.accent : colors.border, backgroundColor: colors.surface1 }}>
                <Row style={{ flexWrap: "nowrap" }}>
                  <Icon name={checked ? "Check" : "Circle"} size={15} color={checked ? colors.accent : colors.foregroundMuted} />
                  <Avatar avatar={bot.avatar} size={24} />
                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <Text translate={false} numberOfLines={1} style={{ color: colors.foreground }}>{bot.name}</Text>
                    {bot.archived && <Muted colors={colors}>Archived teammate</Muted>}
                    {others.map(other => <Text key={other.id} translate={false} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                      {`${localizePhrase(other.leadBotId === bot.id ? "Team lead" : "Team member", locale)} · ${other.name}`}
                    </Text>)}
                  </View>
                </Row>
              </Pressable>
              {onOpenBot && <IconButton colors={colors} icon="ArrowUpRight" label="Open bot" onPress={() => onOpenBot(bot.id)} />}
            </Row>
            {checked && <>
              <Field label="Duty on this team" colors={colors} value={seat?.duty ?? ""}
                placeholder="Use assistant profile" onChangeText={duty => updateSeat(bot.id, { duty })} />
              {isLead ? <Muted colors={colors}>Default recipient</Muted> : <Row>
                <Button colors={colors} compact tone="secondary" disabled={full || (bot.archived && !active)}
                  label={active ? "Active participation: on" : "Active participation: off"}
                  onPress={() => updateSeat(bot.id, { active: !active })} />
                {full && <Muted colors={colors}>Two participants selected</Muted>}
              </Row>}
            </>}
            </View>
          );
        })}
      </View>
      <Field
        label="Shared instructions"
        value={instructions}
        onChangeText={setInstructions}
        colors={colors}
        multiline
        minHeight={110}
      />
      <Row>
        <Button label={saving ? "Saving…" : "Save team"} colors={colors} disabled={saving || uploading || invalidPicture} onPress={() => void submit()} />
        <Button label="Cancel" colors={colors} tone="secondary" disabled={saving} onPress={onCancel} />
      </Row>
      {error ? <Text style={{ color: colors.statusDanger }}>{error}</Text> : null}
    </View>
  );
}

function TeamFilePanel({
  colors,
  bots,
  onImported,
}: {
  colors: Colors;
  bots: Bot[];
  onImported(bots: Bot[], teams: Team[]): Promise<boolean>;
}) {
  const exportRpc = useRpc(botsShareExportTeamRpc);
  const importRpc = useRpc(botsShareImportTeamRpc);
  const [json, setJson] = useState("");
  const [busy, setBusy] = useState<"export" | "import" | null>(null);
  const [includeMemory, setIncludeMemory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const active = bots.filter((bot) => !bot.archived);

  const copyTeam = async () => {
    setBusy("export");
    setError(null);
    setNotice(null);
    try {
      const result = await exportRpc({ botIds: active.map((bot) => bot.id), includeMemory });
      await copyText(result.json);
      setNotice(includeMemory ? "Team file copied with memory." : "Team file copied. Memory was left out.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const addTeam = async () => {
    setBusy("import");
    setError(null);
    setNotice(null);
    try {
      const result = await importRpc({ json });
      if (await onImported(result.bots, result.teams)) {
        setJson("");
        setNotice(`Added ${result.bots.length} bots and ${result.teams.length} teams. Routines are paused; PM scope must be chosen.`);
      } else setError("Could not save the bot settings.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={{ gap: 12 }}>
      <Muted colors={colors}>
        paseo-bots compatible. Exports contain no PM scope, credentials, chats or write policy. Imported routines are
        paused and imported bots need a PM workspace.
      </Muted>
      <Muted colors={colors}>Team duties are included. Active participation is off after import.</Muted>
      <Row>
        <Button
          label={includeMemory ? "Include memory: on" : "Include memory: off"}
          colors={colors}
          compact
          tone={includeMemory ? "primary" : "secondary"}
          onPress={() => setIncludeMemory((value) => !value)}
        />
        <Button
          label={busy === "export" ? "Copying…" : `Copy team file (${active.length} bots)`}
          colors={colors}
          compact
          tone="secondary"
          disabled={busy !== null || active.length === 0}
          onPress={() => void copyTeam()}
        />
      </Row>
      <Field label="Team file JSON" value={json} onChangeText={setJson} colors={colors} multiline minHeight={110} placeholder='{"format":"paseo-bots-team",…}' />
      <Row>
        <Button label={busy === "import" ? "Adding…" : "Add imported bots"} colors={colors} compact disabled={busy !== null || !json.trim()} onPress={() => void addTeam()} />
      </Row>
      {notice ? <Text style={{ color: colors.statusSuccess }}>{notice}</Text> : null}
      {error ? <Text style={{ color: colors.statusDanger }}>{error}</Text> : null}
    </View>
  );
}
