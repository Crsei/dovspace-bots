import { projectMembers } from "./project-members";
import { Platform } from "react-native";
import { participation } from "../shared/room-participant";
import type { WorkScope } from "../shared/work-scope";
import { avatarRasterMime, MAX_AVATAR_DATA_URL_LENGTH } from "../shared/avatar-image";
import { MAX_EXPORT_BYTES } from "../shared/agent-import";

export async function identifyInPm(scope: WorkScope, hostId: string, signal: AbortSignal) {
  if (Platform.OS !== "web") throw new Error("PM account access requires the shared web origin.");
  const response = await fetch("/pm-api/api/v1/auth/bots-room", {
    method: "POST", credentials: "same-origin", mode: "same-origin", redirect: "error",
    headers: { "Content-Type": "application/json" }, signal, body: JSON.stringify({ ...scope, hostId }),
  });
  if (!response.ok) throw new Error("PM membership unavailable.");
  return participation.parse(await response.json());
}

// Minimal browser types here keep the cross-platform plugin free of the DOM library.
interface BrowserBlob {
  size: number;
  slice(start: number, end: number, type?: string): BrowserBlob;
  arrayBuffer(): Promise<ArrayBuffer>;
}

interface BrowserInput {
  type: string;
  accept: string;
  style: { display: string };
  files: ArrayLike<BrowserBlob> | null;
  onchange: (() => void) | null;
  oncancel: (() => void) | null;
  click(): void;
  remove(): void;
}

interface BrowserImage {
  src: string;
  naturalWidth: number;
  naturalHeight: number;
  decode(): Promise<void>;
}

interface BrowserCanvas {
  width: number;
  height: number;
  getContext(type: "2d"): {
    imageSmoothingQuality: string;
    globalCompositeOperation: string;
    fillStyle: string;
    drawImage(image: BrowserImage, x: number, y: number, w: number, h: number, dx: number, dy: number, dw: number, dh: number): void;
    fillRect(x: number, y: number, width: number, height: number): void;
  } | null;
  toDataURL(type: string, quality?: number): string;
}

declare const document: {
  createElement(tag: "input"): BrowserInput;
  createElement(tag: "img"): BrowserImage;
  createElement(tag: "canvas"): BrowserCanvas;
  body: { appendChild(element: BrowserInput): void };
};
declare const URL: { createObjectURL(blob: BrowserBlob): string; revokeObjectURL(url: string): void };

const MAX_PICKED_BYTES = 10 * 1024 * 1024;
const MAX_DECODED_PIXELS = 40_000_000;
const MAX_AVATAR_SIDE = 256;

export const canPickAvatarImage = Platform.OS === "web" && typeof document !== "undefined" && typeof URL.createObjectURL === "function";

function pickFile(signal: AbortSignal, accept: string): Promise<BrowserBlob | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.style.display = "none";
    function cleanup() {
      signal.removeEventListener("abort", cancel);
      input.remove();
    }
    function finish(file: BrowserBlob | null) {
      cleanup();
      resolve(file);
    }
    function cancel() { finish(null); }
    input.onchange = () => finish(input.files?.[0] ?? null);
    input.oncancel = cancel;
    signal.addEventListener("abort", cancel, { once: true });
    try {
      document.body.appendChild(input);
      input.click();
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export const canPickAgentFile = Platform.OS === "web" && typeof document !== "undefined";

export async function pickAgentFile(signal: AbortSignal): Promise<string | null> {
  if (!canPickAgentFile || signal.aborted) return null;
  const file = await pickFile(signal, ".json,.jsonc,.jsonl,.ndjson,.toml,.yaml,.yml,.md,.mdc,.markdown,.txt");
  if (!file || signal.aborted) return null;
  if (file.size > MAX_EXPORT_BYTES) throw new Error("Source too large");
  const bytes = await file.arrayBuffer();
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Pick one raster file and re-encode its center crop as a bounded, portable picture. */
export async function pickAvatarImage(signal: AbortSignal): Promise<string | null> {
  if (!canPickAvatarImage || signal.aborted) return null;
  const file = await pickFile(signal, "image/png,image/jpeg,image/webp,image/gif");
  if (!file || signal.aborted) return null;
  if (file.size > MAX_PICKED_BYTES) throw new Error("Image file is too large.");
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (signal.aborted) return null;
  const mime = avatarRasterMime(btoa(String.fromCharCode(...header)));
  if (!mime) throw new Error("Image file is not a supported raster format.");
  const source = URL.createObjectURL(file.slice(0, file.size, mime));
  try {
    const image = document.createElement("img");
    image.src = source;
    await image.decode();
    if (signal.aborted) return null;
    const { naturalWidth: width, naturalHeight: height } = image;
    if (!width || !height || width * height > MAX_DECODED_PIXELS) throw new Error("Unsupported image dimensions.");
    const side = Math.min(width, height);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image conversion is unavailable.");
    const paint = (size: number) => {
      canvas.width = size;
      canvas.height = size;
      context.imageSmoothingQuality = "high";
      context.drawImage(image, (width - side) / 2, (height - side) / 2, side, side, 0, 0, size, size);
    };
    const size = Math.min(side, MAX_AVATAR_SIDE);
    paint(size);
    // Keep transparency if it fits, then use JPEG for detailed photos or large artwork.
    const png = canvas.toDataURL("image/png");
    if (png.startsWith("data:image/png;base64,") && png.length <= MAX_AVATAR_DATA_URL_LENGTH) return png;
    for (const [dimension, quality] of [[size, 0.85], [Math.min(size, 128), 0.75]]) {
      paint(dimension);
      context.globalCompositeOperation = "destination-over";
      context.fillStyle = "#fff";
      context.fillRect(0, 0, dimension, dimension);
      const jpeg = canvas.toDataURL("image/jpeg", quality);
      if (jpeg.startsWith("data:image/jpeg;base64,") && jpeg.length <= MAX_AVATAR_DATA_URL_LENGTH) return jpeg;
    }
    throw new Error("The image could not be compressed.");
  } finally {
    URL.revokeObjectURL(source);
  }
}

export interface DeviceVoice {
  readonly voiceURI: string;
  readonly name: string;
  readonly lang: string;
  readonly localService: boolean;
  readonly default: boolean;
}

interface VoiceUtterance {
  voice: DeviceVoice;
  lang: string;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}

interface VoiceEngine {
  getVoices(): DeviceVoice[];
  speak(utterance: VoiceUtterance): void;
  cancel(): void;
  addEventListener(type: "voiceschanged", listener: () => void): void;
  removeEventListener(type: "voiceschanged", listener: () => void): void;
}

export type SpeechPackStatus = "available" | "downloadable" | "downloading" | "unavailable";
type SpeechPackOptions = { langs: string[]; processLocally: true };
interface RecognitionResult {
  isFinal: boolean;
  0?: { transcript: string };
}

interface VoiceRecognition {
  processLocally: boolean;
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

interface RecognitionFactory {
  new (): VoiceRecognition;
  available(options: SpeechPackOptions): Promise<SpeechPackStatus>;
  install(options: SpeechPackOptions): Promise<boolean>;
}

const browserSpeech = Platform.OS === "web" ? globalThis as {
  speechSynthesis?: VoiceEngine;
  SpeechSynthesisUtterance?: new (text: string) => VoiceUtterance;
  SpeechRecognition?: RecognitionFactory;
  webkitSpeechRecognition?: RecognitionFactory;
} : {};
const synthesis = browserSpeech.speechSynthesis;
const Utterance = browserSpeech.SpeechSynthesisUtterance;
const Recognition = browserSpeech.SpeechRecognition ?? browserSpeech.webkitSpeechRecognition;
export const canUseDeviceVoices = !!synthesis && typeof Utterance === "function";
export const canUseDeviceDictation = !!Recognition
  && "processLocally" in Recognition.prototype && typeof Recognition.available === "function" && typeof Recognition.install === "function";

const emptyVoices: readonly DeviceVoice[] = [];
let cachedVoices = emptyVoices;
export function deviceVoices(): readonly DeviceVoice[] {
  if (!canUseDeviceVoices || !synthesis) return emptyVoices;
  const current = synthesis.getVoices().filter((voice) => voice.localService);
  if (cachedVoices.length !== current.length || current.some((voice, index) => voice.voiceURI !== cachedVoices[index]?.voiceURI)) cachedVoices = current;
  return cachedVoices;
}

export function subscribeToDeviceVoices(listener: () => void): () => void {
  synthesis?.addEventListener("voiceschanged", listener);
  return () => synthesis?.removeEventListener("voiceschanged", listener);
}

let cancelReading: (() => void) | null = null;
let microphoneActive = false;

/** Speech never uses voices flagged as remote by the browser. */
export function startDeviceReading(chunks: readonly string[], voiceId: string | null, locale: string, done: (failed: boolean) => void): (() => void) | null {
  if (!synthesis || !Utterance || !chunks.length || microphoneActive) return null;
  const voices = deviceVoices();
  const prefix = locale.split("-")[0]?.toLowerCase();
  const voice = voiceId ? voices.find((item) => item.voiceURI === voiceId)
    : voices.find((item) => item.lang.split(/[-_]/)[0]?.toLowerCase() === prefix)
      ?? voices.find((item) => item.default) ?? voices[0];
  if (!voice) return null;
  cancelReading?.();
  let active = true;
  let index = 0;
  const finish = (failed: boolean) => {
    if (!active) return;
    active = false;
    cancelReading = null;
    done(failed);
  };
  const cancel = () => {
    if (!active) return;
    finish(false);
    synthesis.cancel();
  };
  cancelReading = cancel;
  const next = () => {
    if (!active) return;
    if (index === chunks.length) { finish(false); return; }
    try {
      const line = new Utterance(chunks[index++]!);
      line.voice = voice;
      line.lang = voice.lang;
      line.onend = next;
      line.onerror = () => finish(true);
      synthesis.speak(line);
    } catch {
      finish(true);
    }
  };
  next();
  return cancel;
}

export async function deviceSpeechPack(locale: string, install = false): Promise<SpeechPackStatus> {
  if (!canUseDeviceDictation || !Recognition) return "unavailable";
  const langs = [locale];
  try {
    const status = await Recognition.available({ langs, processLocally: true });
    if (status === "downloadable" && install) {
      return await Recognition.install({ langs, processLocally: true }) ? "available" : "downloadable";
    }
    return status;
  } catch {
    return "unavailable";
  }
}

export interface DeviceDictation {
  stop(): void;
  cancel(): void;
}

/** Microphone recognition is explicit, time-limited and on-device only. */
export function recordDeviceDictation(locale: string, onFinish: (result: { text: string; error?: string }) => void): DeviceDictation | null {
  if (!canUseDeviceDictation || !Recognition || microphoneActive) return null;
  cancelReading?.();
  const recorder = new Recognition();
  recorder.lang = locale;
  recorder.processLocally = true;
  recorder.continuous = false;
  recorder.interimResults = false;
  microphoneActive = true;
  let active = true;
  let transcript = "";
  const deadline = setTimeout(() => stop(), 60_000);
  const finish = (error?: string) => {
    if (!active) return;
    active = false;
    microphoneActive = false;
    clearTimeout(deadline);
    recorder.onend = null;
    recorder.onresult = null;
    recorder.onerror = null;
    onFinish({ text: transcript, ...(error ? { error } : {}) });
  };
  const stop = () => {
    if (active) {
      try { recorder.stop(); } catch { finish("aborted"); }
    }
  };
  recorder.onresult = ({ resultIndex, results }) => {
    for (let index = resultIndex; index < results.length && transcript.length < 20_000; index++) {
      const result = results[index];
      if (!result?.isFinal) continue;
      const text = result[0]?.transcript.trim();
      if (text) transcript = `${transcript}${transcript ? " " : ""}${text}`.slice(0, 20_000);
    }
  };
  recorder.onerror = ({ error }) => finish(error);
  recorder.onend = () => finish();
  try { recorder.start(); } catch { finish("unavailable"); return null; }
  return {
    stop,
    cancel() {
      if (!active) return;
      active = false;
      microphoneActive = false;
      clearTimeout(deadline);
      recorder.onend = null;
      recorder.onresult = null;
      recorder.onerror = null;
      try { recorder.abort(); } catch { /* Already stopped by the browser. */ }
    },
  };
}

// This read uses the signed-in browser, never a host's PM service identity.
export async function readProjectMembers(workspaceId: string, projectId: string, signal: AbortSignal) {
  if (Platform.OS !== "web" || !/^[A-Z][A-Z0-9]*-\d+$/.test(projectId) || !/^[\da-f-]{36}$/i.test(workspaceId)) {
    throw new Error("Project directory unavailable");
  }
  const response = await fetch(`/pm-api/api/v1/workspaces/${workspaceId}/people/projects/${projectId}`, {
    credentials: "same-origin", mode: "same-origin", headers: { "Cache-Control": "no-store" }, redirect: "error", signal,
  });
  if (!response.ok) throw new Error("Project directory unavailable");
  return projectMembers(await response.json(), projectId);
}
