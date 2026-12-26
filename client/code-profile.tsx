import { usePaseo, useTranslation } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { AgentChoice } from "./agent-settings";
import { listExecutionWorkspaces } from "./bot-execution";
import { localizePhrase, messages } from "./i18n";
import { useCallback, useMemo } from "react";
import { StyleSheet, View } from "react-native";
import { DEFAULT_CHANGE_THRESHOLD, isReport, type PersonalCode } from "../shared/code-profile";
import { Button, Chip, Field, Muted, Text, type Colors } from "./ui";

const styles = StyleSheet.create({ fields: { gap: 8 } });

export function CodeScopeFields({
  value,
  onChange,
  colors,
}: {
  value: PersonalCode;
  onChange(value: PersonalCode): void;
  colors: Colors;
}) {
  const title = useMemo(
    () => ({ fontSize: 14, fontWeight: "600" as const, color: colors.foreground }),
    [colors.foreground],
  );
  const changeRepository = useCallback(
    (repository: string) => onChange({ ...value, repository }),
    [onChange, value],
  );
  const changeLogin = useCallback(
    (login: string) => onChange({ ...value, login }),
    [onChange, value],
  );
  const changeSource = useCallback(
    (workspaceId?: string) => onChange({ ...value, workspaceId }),
    [onChange, value],
  );
  const changeThreshold = useCallback(
    (s: string) => onChange({ ...value, threshold: /^\d+$/.test(s) ? Number(s) : 0 }),
    [value, onChange],
  );
  const toggleScan = useCallback(
    () => onChange({ ...value, watchGithub: !value.watchGithub }),
    [onChange, value],
  );
  return (
    <View style={styles.fields}>
      <Text style={title}>Personal coding</Text>
      <Field
        colors={colors}
        label="GitHub repository"
        autoCapitalize="none"
        placeholder="owner/repository"
        value={value.repository}
        onChangeText={changeRepository}
      />
      <Field
        colors={colors}
        label="My GitHub username"
        autoCapitalize="none"
        placeholder="username"
        value={value.login}
        onChangeText={changeLogin}
      />
      {(value.role === "code-weekly" ||
        value.role === "code-daily" ||
        value.role === "code-changes") && (
        <GitSource colors={colors} id={value.workspaceId} choose={changeSource} />
      )}
      {value.role === "code-changes" && (
        <>
          <Field
            colors={colors}
            label="Changed lines threshold"
            value={value.threshold === 0 ? "" : String(value.threshold ?? DEFAULT_CHANGE_THRESHOLD)}
            onChangeText={changeThreshold}
          />
          <Muted colors={colors}>
            Count added and deleted source lines since the last successful recap. Only larger
            changes start a report.
          </Muted>
        </>
      )}
      {!isReport(value.role) && (
        <Chip
          colors={colors}
          selected={!!value.watchGithub}
          label="Scan public GitHub every 15 minutes"
          onPress={toggleScan}
        />
      )}
      <Muted colors={colors}>
        Public GitHub data only. Leave both fields blank to use pasted evidence. This host saves the
        settings and chats.
      </Muted>
      <Muted colors={colors}>
        {isReport(value.role)
          ? "Schedules start paused. Reporting uses Asia/Shanghai."
          : "Starts paused. Send a matching link or #number in a new chat. Use public GitHub scans or a trusted local webhook relay."}
      </Muted>
    </View>
  );
}

function GitSource({
  id,
  choose,
  colors,
}: {
  id?: string;
  choose(id?: string): void;
  colors: Colors;
}) {
  const api = usePaseo();
  const { locale } = useTranslation(messages);
  const t = useCallback((s: string) => localizePhrase(s, locale), [locale]);
  const query = useQuery({
    queryKey: ["personal-code", "git-sources"],
    queryFn: () => listExecutionWorkspaces(api, true),
    retry: false,
  });
  const options = useMemo(() => {
    const items = [
      { value: "", label: t("Do not read local Git") },
      ...(query.data ?? []).map((w) => ({
        value: w.id,
        label: w.title || w.name || w.workspaceDirectory!,
      })),
    ];
    if (id && !items.some((item) => item.value === id))
      items.push({ value: id, label: t("Saved workspace (unavailable)") });
    return items;
  }, [t, query.data, id]);
  const chooseSource = useCallback((value: string) => choose(value || undefined), [choose]);
  const { refetch } = query;
  const reload = useCallback(() => {
    void refetch();
  }, [refetch]);
  return (
    <>
      <AgentChoice
        label={t("Local Git source")}
        colors={colors}
        value={id ?? ""}
        options={options}
        disabled={query.isPending}
        onValueChange={chooseSource}
      />
      {id && !query.isPending && (
        <Muted colors={colors}>{options.find((item) => item.value === id)?.label}</Muted>
      )}
      {query.isError && (
        <Button label="Refresh" colors={colors} tone="secondary" onPress={reload} />
      )}
      <Muted colors={colors}>
        {query.isError
          ? "Could not load workspaces."
          : "Use a local workspace matching the selected GitHub repository."}
      </Muted>
    </>
  );
}
