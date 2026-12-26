import { usePaseo, useTranslation, type PluginPaseoApi } from "@getpaseo/plugin/client";
import { Icon, SettingsAction, SettingsCard, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useContext, useEffect, useState, type ReactNode } from "react";
import { View } from "react-native";
import { automaticBotProvider, changeAgentModel, changeAgentProvider, type AgentSettings } from "../shared/bot";
import { localizePhrase, messages } from "./i18n";
import { Button, CompactLayout, Muted, NavRow, Row, SearchInput, type Colors } from "./ui";

type Providers = Awaited<ReturnType<PluginPaseoApi["providers"]["snapshot"]>>["entries"];
type Profiles = NonNullable<Awaited<ReturnType<PluginPaseoApi["config"]["get"]>>["config"]["agentProfiles"]>;
type Option = { label: string; value: string };

export async function discoverAutomaticProvider(paseo: PluginPaseoApi): Promise<string | undefined> {
  const snapshot = await paseo.providers.snapshot();
  const provider = automaticBotProvider(snapshot.entries);
  if (provider || !snapshot.entries.some((entry) => entry.enabled && entry.status === "loading")) return provider;
  // A slow provider can time out discovery after another provider has become ready.
  const settled = await paseo.providers.waitForReady({ timeoutMs: 15_000 }).catch(() => paseo.providers.snapshot());
  return automaticBotProvider(settled.entries);
}

function retainStoredOption(options: Option[], value: string | null, unavailable: string | null) {
  if (value && !options.some((option) => option.value === value)) {
    options.push({ value, label: unavailable ? `${value} (${unavailable})` : value });
  }
  return options;
}

/** Large provider catalogs exceed the menu viewport. Keep search inside the current form and its scroll owner. */
export function AgentChoice({ colors, ...props }: {
  colors: Colors; label: string; hint?: string; disabled?: boolean;
  value: string; options: Option[]; onValueChange(id: string): void;
}) {
  const compact = useContext(CompactLayout);
  const [query, search] = useState<string>();
  const [limit, show] = useState(8);
  if (props.options.length <= 10) return <SettingsSelect {...props} />;
  const selected = props.options.find(option => option.value === props.value);
  const q = query?.trim().toLocaleLowerCase();
  const matches = q ? props.options.filter(o => `${o.label} ${o.value}`.toLocaleLowerCase().includes(q)) : props.options;
  return <View>
    <SettingsAction label={props.label} hint={props.hint} disabled={props.disabled} actionLabel={selected?.label ?? props.value}
      onPress={() => { show(8); search(query === undefined ? "" : undefined); }} />
    {query !== undefined && !props.disabled && <View style={{ gap: 5, paddingHorizontal: 12, paddingBottom: 12 }}>
      <SearchInput colors={colors} autoFocus={!compact} label="Search by name or ID" value={query} onChangeText={text => { search(text); show(8); }} />
      {matches.length === 0 && <Muted colors={colors}>No matching options</Muted>}
      {matches.slice(0, limit).map(option => <NavRow key={option.value} colors={colors} label={option.label} dynamic compact
        hint={option.value && option.value !== option.label ? option.value : undefined} active={props.value === option.value}
        trailing={props.value === option.value ? <Icon name="Check" size={16} color={colors.accent} /> : undefined}
        onPress={() => { search(undefined); props.onValueChange(option.value); }} />)}
      <Row>{matches.length > limit && <Button colors={colors} compact tone="secondary" label="Show more" onPress={() => show(n => n + 12)} />}
        <Button colors={colors} compact tone="secondary" label="Cancel" onPress={() => search(undefined)} /></Row>
    </View>}
  </View>;
}

export function AgentSettingsFields({ colors, value, onChange, automaticProvider = false, api, personalCode = false, showProfiles = !personalCode, children }: {
  colors: Colors;
  value: AgentSettings;
  onChange(value: AgentSettings): void;
  automaticProvider?: boolean;
  personalCode?: boolean;
  api?: Pick<PluginPaseoApi, "providers" | "config"> | null;
  showProfiles?: boolean;
  children?: (available: boolean) => ReactNode;
}) {
  const localApi = usePaseo();
  const paseo = api === undefined ? localApi : api;
  const { locale } = useTranslation(messages);
  const t = (phrase: string) => localizePhrase(phrase, locale);
  const [source, setSource] = useState<typeof paseo>(null);
  const [providerSnapshot, setProviders] = useState<Providers | null>(null);
  const [profileSnapshot, setProfiles] = useState<Profiles>([]);
  const providers = source === paseo ? providerSnapshot : null;
  const profiles = showProfiles && source === paseo ? profileSnapshot : [];
  const [providerError, setProviderError] = useState(false);
  const [profileError, setProfileError] = useState(false);

  useEffect(() => {
    let active = true;
    let updated = false;
    setSource(paseo);
    setProviders(null);
    setProfiles([]);
    setProviderError(false);
    setProfileError(false);
    if (!paseo) return;
    const stop = paseo.providers.subscribe(({ cwd, entries }) => {
      if (!active || cwd) return;
      updated = true;
      setProviders(entries);
      setProviderError(false);
    });
    void paseo.providers.snapshot().then(({ entries }) => {
      if (active && !updated) setProviders(entries);
    }, () => {
      if (active && !updated) setProviderError(true);
    });
    if (showProfiles) void paseo.config.get().then(({ config }) => {
      if (active && config.agentProfiles) setProfiles(config.agentProfiles);
    }, () => {
      if (active) setProfileError(true);
    });
    return () => { active = false; stop(); };
  }, [paseo, showProfiles]);

  const unavailable = t("Unavailable");
  const loading = t("Loading providers…");
  const providerOptions = (providers ?? []).filter((entry) => entry.enabled && (!personalCode || entry.provider === "codex" || entry.provider === "opencode")).map((entry) => ({
    label: (entry.label ?? entry.provider) + (entry.status === "ready" ? "" : ` (${entry.status === "loading" ? loading : unavailable})`),
    value: entry.provider,
  }));
  if (automaticProvider) providerOptions.unshift({ label: t("Automatic"), value: "" });
  retainStoredOption(providerOptions, value.provider, providers ? unavailable : null);

  const provider = providers?.find((entry) => entry.enabled && entry.provider === value.provider);
  const models = (provider?.models ?? []).filter((model) => model.isSelectable !== false);
  const model = value.model === null
    ? models.find((entry) => entry.isDefault) ?? models[0]
    : models.find((entry) => entry.id === value.model);
  const modeOptions = provider?.modes ?? [];
  const thinkingOptions = model?.thinkingOptions ?? [];
  const profile = profiles.find((entry) => entry.provider === value.provider
    && (entry.model ?? null) === value.model
    && (entry.modeId ?? null) === value.modeId
    && (entry.thinkingOptionId ?? null) === value.thinkingOptionId);
  const defaultOption = { label: t("Default"), value: "" };
  const options = (available: readonly { id: string; label: string }[], current: string | null) => retainStoredOption(
    [defaultOption, ...available.map((entry) => ({ label: entry.label, value: entry.id }))],
    current,
    providers && provider?.status !== "loading" ? unavailable : null,
  );

  return (
    <>
      <SettingsCard>
        {profiles.length ? <AgentChoice colors={colors}
          label={t("Agent profile")}
          hint={t("Fills in provider, model, mode and thinking.")}
          value={profile?.id ?? ""}
          options={[{ label: t("Custom"), value: "" }, ...profiles.map((entry) => ({ label: entry.name, value: entry.id }))]}
          onValueChange={(id) => {
            const selected = profiles.find((entry) => entry.id === id);
            if (selected) onChange({
              provider: selected.provider,
              model: selected.model ?? null,
              modeId: selected.modeId ?? null,
              thinkingOptionId: selected.thinkingOptionId ?? null,
            });
          }}
        /> : null}
        <AgentChoice colors={colors}
          label={t("Provider")}
          hint={automaticProvider && !value.provider ? t("Choose a ready provider automatically.") : undefined}
          value={value.provider}
          options={providerOptions}
          disabled={!paseo || providerOptions.length < 2}
          onValueChange={(id) => { if (id !== value.provider) onChange(changeAgentProvider(value, id)); }}
        />
        <AgentChoice colors={colors} key={value.provider}
          label={t("Model")}
          value={value.model ?? ""}
          options={options(models, value.model)}
          disabled={!paseo || (!models.length && !value.model)}
          onValueChange={(id) => { if ((id || null) !== value.model) onChange(changeAgentModel(value, id || null)); }}
        />
        {!personalCode && <AgentChoice colors={colors}
          label={t("Mode")}
          value={value.modeId ?? ""}
          options={options(modeOptions, value.modeId)}
          disabled={!paseo || (!modeOptions.length && !value.modeId)}
          onValueChange={(id) => { if ((id || null) !== value.modeId) onChange({ ...value, modeId: id || null }); }}
        />}
        <AgentChoice colors={colors}
          label={t("Thinking")}
          value={value.thinkingOptionId ?? ""}
          options={options(thinkingOptions, value.thinkingOptionId)}
          disabled={!paseo || (!thinkingOptions.length && !value.thinkingOptionId)}
          onValueChange={(id) => { if ((id || null) !== value.thinkingOptionId) onChange({ ...value, thinkingOptionId: id || null }); }}
        />
      </SettingsCard>
      {!paseo ? <Muted colors={colors}>{t("The selected execution host is offline or unavailable. Chats will not run on another host.")}</Muted>
        : providerError ? <Muted colors={colors}>{t("Could not load providers from this host.")}</Muted>
        : !providers ? <Muted colors={colors}>{loading}</Muted> : null}
      {showProfiles && profileError ? <Muted colors={colors}>{t("Could not load agent profiles from this host.")}</Muted> : null}
      {children?.(provider?.status === "ready" && !!model
        && (!value.thinkingOptionId || thinkingOptions.some(option => option.id === value.thinkingOptionId))
        && (!value.modeId || modeOptions.some(option => option.id === value.modeId)))}
    </>
  );
}
