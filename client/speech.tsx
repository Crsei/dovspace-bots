import { useSettings, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { botSpeechSettings, newestSpeechReply, nextSpeechReply, speechChunks, type SpeechTimelineEntry } from "../shared/speech";
import { localizePhrase, messages } from "./i18n";
import { Button, Card, Chip, IconButton, Muted, Row, Section, Text, type Colors } from "./ui";
import {
  canUseDeviceDictation, deviceSpeechPack, deviceVoices, recordDeviceDictation, startDeviceReading, subscribeToDeviceVoices,
  type DeviceDictation, type SpeechPackStatus,
} from "./web";

function voiceLocale(locale: string): string {
  if (locale === "zh" || locale === "zh-Hans") return "zh-CN";
  if (locale === "zh-Hant") return "zh-TW";
  return locale === "en" ? "en-US" : locale.replace(/_/g, "-");
}

function useSpeechPack(locale: string) {
  const [status, setStatus] = useState<{ locale: string; state: SpeechPackStatus } | null>(null);
  const [revision, setRevision] = useState(0);
  const installed = status?.locale === locale ? status.state : null;
  useEffect(() => {
    let current = true;
    if (canUseDeviceDictation) void deviceSpeechPack(locale).then((state) => { if (current) setStatus({ locale, state }); });
    return () => { current = false; };
  }, [locale, revision]);
  return { state: canUseDeviceDictation ? installed : "unavailable", refresh: () => setRevision((value) => value + 1) };
}

export function BotSpeechSettingsScreen({ theme }: PluginSurfaceProps) {
  return <BotSpeechSettings colors={theme.colors} />;
}

function BotSpeechSettings({ colors }: { colors: Colors }) {
  const settings = useSettings(botSpeechSettings);
  const { locale } = useTranslation(messages);
  const lang = voiceLocale(locale);
  const voices = useSyncExternalStore(subscribeToDeviceVoices, deviceVoices);
  const { state, refresh } = useSpeechPack(lang);
  const [installing, setInstalling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const preview = useRef<(() => void) | null>(null);
  useEffect(() => () => { preview.current?.(); }, []);
  const change = async (patch: { autoRead?: boolean; voiceId?: string | null }) => {
    if (settings.status !== "ready" || saving) return;
    setSaving(true);
    setError(null);
    try {
      if (!await settings.save({ ...settings.values, ...patch }, settings.revision)) setError("Could not save voice settings.");
    } catch {
      setError("Could not save voice settings.");
    } finally { setSaving(false); }
  };
  const selectedVoice = settings.status === "ready" ? settings.values.voiceId : null;
  const voiceAvailable = voices.length > 0 && (!selectedVoice || voices.some(({ voiceURI }) => voiceURI === selectedVoice));
  const readSample = () => {
    setError(null);
    if (preview.current) { preview.current(); return; }
    setPlaying(true);
    preview.current = startDeviceReading([localizePhrase("This is a Dovspace Bots voice preview.", locale)], selectedVoice, lang, (failed) => {
      preview.current = null;
      setPlaying(false);
      if (failed) setError("The device could not read the message aloud.");
    });
    if (!preview.current) setPlaying(false);
  };
  return <View style={{ gap: 16 }}>
    <Section title="Read replies aloud" colors={colors}>
      <Card colors={colors}>
        <Muted colors={colors}>Uses this device’s local voices. Automatic reading never plays old conversations.</Muted>
        {!voiceAvailable ? <Muted colors={colors}>No selected local voice is available on this device.</Muted> : null}
        {settings.status === "ready" ? <>
          <SettingsSwitch label={localizePhrase("Automatically read new replies", locale)} value={settings.values.autoRead}
            disabled={saving || (!voiceAvailable && !settings.values.autoRead)} onValueChange={(autoRead) => void change({ autoRead })} />
          <Row>
          <Button label={playing ? "Stop reading" : "Preview voice"} colors={colors} compact tone="secondary" disabled={!voiceAvailable} onPress={readSample} /></Row>
          {voices.length ? <Row>
            <Chip label="Automatic device voice" colors={colors} selected={!selectedVoice} onPress={() => void change({ voiceId: null })} />
            {voices.map((voice) => <Chip key={voice.voiceURI} label={`${voice.name} · ${voice.lang}`} colors={colors}
              selected={voice.voiceURI === selectedVoice} onPress={() => void change({ voiceId: voice.voiceURI })} />)}
          </Row> : null}
        </> : <Muted colors={colors}>Device settings are unavailable.</Muted>}
      </Card>
    </Section>
    <Section title="Microphone dictation" colors={colors}>
      <Card colors={colors}>
        <Muted colors={colors}>Dictation uses an on-device language pack and adds text to the draft. It never sends a message automatically.</Muted>
        <Muted colors={colors}>{state === "available" ? "On-device dictation is ready." : state === "downloadable" ? "Download this language pack to use dictation."
          : state === "downloading" || installing ? "Downloading the language pack…" : state === null ? "Checking dictation support…" : "On-device dictation is unavailable on this device."}</Muted>
        {state === "downloadable" ? <Row><Button label="Download language pack" colors={colors} compact tone="secondary" disabled={installing} onPress={() => {
          setInstalling(true);
          setError(null);
          void deviceSpeechPack(lang, true).then((result) => { if (result !== "available") setError("Could not install the language pack."); })
            .finally(() => { setInstalling(false); refresh(); });
        }} /></Row> : state === "downloading" ? <Row><Button label="Refresh" colors={colors} compact tone="secondary" onPress={refresh} /></Row> : null}
      </Card>
    </Section>
    {error ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error}</Text> : null}
  </View>;
}

export function useBotReplySpeech({ chatKey, ready, idle, failed, entries }: {
  chatKey: string | null;
  ready: boolean;
  idle: boolean;
  failed: boolean;
  entries: readonly SpeechTimelineEntry[];
}) {
  const settings = useSettings(botSpeechSettings);
  const { locale } = useTranslation(messages);
  const enabled = settings.status === "ready" && settings.values.autoRead;
  const voiceId = settings.status === "ready" ? settings.values.voiceId : null;
  const voices = useSyncExternalStore(subscribeToDeviceVoices, deviceVoices);
  const available = voices.length > 0 && (!voiceId || voices.some((voice) => voice.voiceURI === voiceId));
  const latest = useMemo(() => newestSpeechReply(entries), [entries]);
  const seen = useRef<{ key: string; seen: number } | null>(null);
  const expected = useRef<string | null>(null);
  const speech = useRef<(() => void) | null>(null);
  const [reading, setReading] = useState<number | null>(null);
  const [error, setError] = useState(false);
  const stop = useCallback(() => { speech.current?.(); speech.current = null; }, []);
  const speak = useCallback((seq: number, text: string) => {
    stop();
    setError(false);
    const chunks = speechChunks(text);
    if (!chunks.length) { setError(true); return; }
    setReading(seq);
    speech.current = startDeviceReading(chunks, voiceId, voiceLocale(locale), (failed) => {
      speech.current = null;
      setReading(null);
      setError(failed);
    });
    if (!speech.current) { setReading(null); setError(true); }
  }, [stop, voiceId, locale]);
  useEffect(() => {
    setReading(null);
    setError(false);
    return stop;
  }, [chatKey, stop]);
  useEffect(() => {
    if (!chatKey) { seen.current = null; return; }
    const expectNew = expected.current === chatKey;
    const decision = nextSpeechReply(seen.current, { key: chatKey, ready, idle, failed, enabled: enabled && available, expectNew, latest });
    seen.current = decision.state;
    if (ready && expectNew) expected.current = null;
    if (decision.speak) speak(decision.speak.seq, decision.speak.text);
  }, [chatKey, available, ready, idle, failed, enabled, latest, speak]);
  return { available, reading, error, speak, stop, expectFirstReply: (id: string) => { expected.current = id; } };
}


export function DraftDictation({ colors, compact, disabled, chatKey, onTranscript }: {
  colors: Colors;
  compact: boolean;
  disabled: boolean;
  chatKey: string | null;
  onTranscript(text: string): void;
}) {
  const { locale } = useTranslation(messages);
  const lang = voiceLocale(locale);
  const { state, refresh } = useSpeechPack(lang);
  const input = useRef(onTranscript);
  input.current = onTranscript;
  const mic = useRef<DeviceDictation | null>(null);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    mic.current?.cancel();
    mic.current = null;
    setRecording(false);
    setError(null);
    return () => { mic.current?.cancel(); mic.current = null; };
  }, [chatKey, disabled]);
  if (!canUseDeviceDictation || (state !== "available" && !recording && !error)) return null;
  return <Row>
    {error ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger, fontSize: 12 }}>{error}</Text> : null}
    <IconButton colors={colors} compact={compact} icon={recording ? "Square" : "Mic"} label={recording ? "Stop dictation" : "Dictate message"}
      active={recording} disabled={disabled} onPress={() => {
        if (mic.current) { mic.current.stop(); return; }
        setError(null);
        const session = recordDeviceDictation(lang, ({ text, error: reason }) => {
          mic.current = null;
          setRecording(false);
          if (text) input.current(text);
          if (reason === "not-allowed" || reason === "service-not-allowed") setError("Microphone permission is required.");
          else if (reason === "language-not-supported") { setError("The on-device language pack is unavailable."); refresh(); }
          else if (reason || !text) setError("No speech was captured. Try again.");
        });
        if (session) { mic.current = session; setRecording(true); }
      }} />
  </Row>;
}
