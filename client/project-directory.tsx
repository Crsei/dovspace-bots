import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { AppState, View } from "react-native";
import { ProjectPicker } from "./chat-project";
import { PersonAvatar } from "./conversation-ui";
import { localizePhrase, messages } from "./i18n";
import { matchingMembers, type MemberProject, type ProjectMember } from "./project-members";
import { IconButton, Muted, NavRow, Row, Text, type Colors } from "./ui";
import { readProjectMembers } from "./web";

export type MemberDirectory = {
  linked?: MemberProject;
  browsing?: MemberProject;
  select(project: MemberProject): void;
  pair(name: string): void;
};

export function ProjectDirectory({ directory, colors, query, hasChats }: {
  directory: MemberDirectory; colors: Colors; query: string; hasChats: boolean;
}) {
  const { locale } = useTranslation(messages);
  const t = (s: string) => localizePhrase(s, locale);
  const [picking, pick] = useState(false);
  const project = directory.linked ?? directory.browsing;
  const [revision, retry] = useState(0);
  const key = JSON.stringify([project?.workspaceId, project?.projectId, revision]);
  return <>
    <Row style={{ paddingLeft: 9, paddingTop: 4, flexWrap: "nowrap", gap: 4 }}>
      <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, fontWeight: "600", color: colors.foregroundMuted }}>
        {t("Project members")}{project ? " · " + (project.projectName || project.projectId) : ""}
      </Text>
      {!!project && !directory.linked && <IconButton colors={colors} icon="FolderOpen" label="Select a project" onPress={() => pick(true)} />}
      {project && <IconButton colors={colors} icon="RefreshCw" label="Refresh project members" onPress={() => retry(v => v + 1)} />}
    </Row>
    {project ? <MemberList key={key} project={project} colors={colors} query={query} hasChats={hasChats} onPair={directory.pair} />
      : <NavRow colors={colors} label="Select a project" icon="Folder" onPress={() => pick(true)} />}
    {picking && !directory.linked && <Modal open title={t("Project members")} onOpenChange={pick}><Modal.Content>
      <ProjectPicker colors={colors} projectsOnly initial={project} onCancel={() => pick(false)} onPick={next => { directory.select(next); pick(false); }} />
    </Modal.Content></Modal>}
  </>;
}

function MemberList({ project: { workspaceId, projectId }, colors, query, hasChats, onPair }: {
  project: MemberProject; colors: Colors; query: string; hasChats: boolean; onPair(name: string): void;
}) {
  const [members, setMembers] = useState<ProjectMember[] | null>();
  useEffect(() => {
    let request: AbortController | undefined;
    const load = () => {
      request?.abort();
      if (AppState.currentState !== "active") { setMembers(undefined); return; }
      const controller = new AbortController();
      request = controller;
      void readProjectMembers(workspaceId, projectId, controller.signal).then(
        rows => { if (!controller.signal.aborted) setMembers(rows); },
        () => { if (!controller.signal.aborted) setMembers(null); },
      );
    };
    load();
    const timer = setInterval(load, 60_000);
    const sub = AppState.addEventListener("change", load);
    return () => { request?.abort(); clearInterval(timer); sub.remove(); };
  }, [workspaceId, projectId]);
  const visible = members && matchingMembers(members, query);
  if (!visible?.length) return <Muted colors={colors} style={{ paddingHorizontal: 9, paddingVertical: 5 }}>
    {members === undefined ? "Loading…" : members === null ? "Check your PM sign-in and project access." :
      query.trim() ? hasChats ? "No matching members" : "No matching conversations or members" : "No project members yet."}
  </Muted>;
  return <View>
    {visible.map(person => <NavRow key={person.id} dynamic colors={colors} label={person.name}
      hint={person.roles.join(" · ")} leading={<PersonAvatar name={person.name} colors={colors} size={30} />}
      trailing={<Icon name="UserPlus" size={15} color={colors.foregroundMuted} />}
      onPress={() => onPair(person.name)} />)}
  </View>;
}
