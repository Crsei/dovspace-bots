import type { BotAvatar } from "./bot";

/** A generated avatar is deterministic from its seed; only the seed and options are stored. */
export interface AvatarLayer {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
  color: string;
  opacity?: number;
  rotation?: number;
}

export interface AvatarCell {
  x: number;
  y: number;
  color: string;
}

export interface AvatarGeometry {
  background: string;
  /** Pixel styles use a grid; smooth styles use layers. */
  cells: AvatarCell[];
  layers: AvatarLayer[];
  grid: number;
}

const PALETTES: readonly { background: string; body: string; light: string; dark: string; accent: string }[] = [
  { background: "#E7F6EE", body: "#5FC49A", light: "#9BE3C2", dark: "#28775C", accent: "#F3A6C8" },
  { background: "#FFF0E2", body: "#F4A261", light: "#FFC99D", dark: "#A75D1E", accent: "#6D7CF6" },
  { background: "#F1ECFF", body: "#A78BFA", light: "#CDBDFF", dark: "#6348C4", accent: "#F7B267" },
  { background: "#E6F4FF", body: "#5CA8E8", light: "#9CCBF2", dark: "#215F9C", accent: "#FFD166" },
  { background: "#FFF9DB", body: "#E9C46A", light: "#F5DFA0", dark: "#9A7A1E", accent: "#6BBF8A" },
  { background: "#FFEAF2", body: "#EE7FA9", light: "#F7B3CB", dark: "#A63C68", accent: "#8BC6EC" },
  { background: "#F4F6F8", body: "#94A3B8", light: "#C9D3DE", dark: "#475569", accent: "#F4A261" },
  { background: "#E8F7F7", body: "#4FB8B0", light: "#9DDCD6", dark: "#1F6F69", accent: "#E07A5F" },
];

function hashSeed(seed: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < seed.length; index++) {
    value ^= seed.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return value >>> 0;
}

function rng(seed: string): () => number {
  let state = hashSeed(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function paletteSwatch(index: number): string {
  return PALETTES[index % PALETTES.length]!.body;
}

export const AVATAR_PALETTE_COUNT = PALETTES.length;

export function randomAvatarSeed(): string {
  return `seed-${Math.random().toString(36).slice(2, 10)}`;
}

function pixelCells(next: () => number, palette: (typeof PALETTES)[number]): AvatarCell[] {
  const grid = 8;
  const half = Math.ceil(grid / 2);
  const cells: AvatarCell[] = [];
  for (let y = 1; y < grid - 1; y++) {
    for (let x = 0; x < half; x++) {
      const roll = next();
      if (roll < 0.32) continue;
      const color = roll < 0.62 ? palette.body : roll < 0.82 ? palette.light : roll < 0.93 ? palette.dark : palette.accent;
      cells.push({ x, y, color });
      if (grid - 1 - x !== x) cells.push({ x: grid - 1 - x, y, color });
    }
  }
  return cells;
}

function modernLayers(next: () => number, palette: (typeof PALETTES)[number]): AvatarLayer[] {
  const layers: AvatarLayer[] = [
    { x: 14, y: 12, width: 72, height: 76, radius: 36, color: palette.body },
    { x: 22, y: 58, width: 56, height: 34, radius: 20, color: palette.light },
    { x: 28, y: 30, width: 10, height: 10, radius: 5, color: palette.dark },
    { x: 62, y: 30, width: 10, height: 10, radius: 5, color: palette.dark },
    {
      x: 38 + Math.round(next() * 12),
      y: 48,
      width: 24,
      height: 7,
      radius: 4,
      color: palette.accent,
      opacity: 0.95,
    },
  ];
  if (next() > 0.5) layers.push({ x: 8, y: 8, width: 84, height: 84, radius: 42, color: palette.background, opacity: 0.18 });
  return layers;
}

function orbitalLayers(next: () => number, palette: (typeof PALETTES)[number]): AvatarLayer[] {
  const size = 46 + Math.round(next() * 10);
  const x = (100 - size) / 2;
  const layers: AvatarLayer[] = [
    { x: 8, y: 8, width: 84, height: 84, radius: 42, color: palette.dark, opacity: 0.08 },
    { x, y: 10, width: size, height: size, radius: size / 2, color: palette.body },
    { x: x + size * 0.24, y: 10 + size * 0.24, width: size * 0.52, height: size * 0.52, radius: size * 0.26, color: palette.light, opacity: 0.85 },
    { x: 12, y: 58, width: 26, height: 6, radius: 3, color: palette.accent, opacity: 0.9 },
  ];
  const ring = 62 + Math.round(next() * 10);
  layers.push({
    x: (100 - ring) / 2,
    y: (100 - ring) / 2,
    width: ring,
    height: ring,
    radius: ring / 2,
    color: palette.accent,
    opacity: 0.5,
    rotation: 0,
  });
  return layers;
}

export function avatarGeometry(avatar: Pick<BotAvatar, "seed" | "style" | "palette">): AvatarGeometry {
  const paletteIndex = avatar.palette === null ? hashSeed(avatar.seed) % PALETTES.length : avatar.palette % PALETTES.length;
  const palette = PALETTES[(paletteIndex + PALETTES.length) % PALETTES.length]!;
  const next = rng(avatar.seed);
  if (avatar.style === "modern") {
    return { background: palette.background, cells: [], layers: modernLayers(next, palette), grid: 8 };
  }
  if (avatar.style === "orbital") {
    return { background: palette.background, cells: [], layers: orbitalLayers(next, palette), grid: 8 };
  }
  return { background: palette.background, cells: pixelCells(next, palette), layers: [], grid: 8 };
}
