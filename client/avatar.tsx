import { useState } from "react";
import { Image, View } from "react-native";
import type { BotAvatar, TeamLogo } from "../shared/bot";
import { avatarGeometry } from "../shared/avatar";

function radiusFor(shape: BotAvatar["shape"], size: number): number {
  return shape === "square" ? size * 0.12 : shape === "rounded" ? size * 0.28 : size / 2;
}

export function Avatar({
  avatar,
  size,
}: {
  avatar: Pick<BotAvatar, "seed"> & Partial<BotAvatar>;
  size: number;
}) {
  const source = avatar.imageUrl;
  const [picture, setPicture] = useState({ source, failed: false });
  if (picture.source !== source) setPicture({ source, failed: false });
  const radius = radiusFor(avatar.shape ?? "circle", size);
  if (source && (picture.source !== source || !picture.failed)) {
    return (
      <Image
        accessibilityIgnoresInvertColors
        source={{ uri: source }}
        resizeMode="cover"
        onError={() => setPicture((current) => current === picture ? { source, failed: true } : current)}
        style={{ width: size, height: size, borderRadius: radius }}
      />
    );
  }
  const geometry = avatarGeometry({
    seed: avatar.seed,
    style: avatar.style ?? "pixel",
    palette: avatar.palette ?? null,
  });
  if (geometry.layers.length > 0) {
    return (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ width: size, height: size, borderRadius: radius, backgroundColor: geometry.background, overflow: "hidden" }}
      >
        {geometry.layers.map((layer, index) => (
          <View
            key={index}
            style={{
              position: "absolute",
              left: (layer.x / 100) * size,
              top: (layer.y / 100) * size,
              width: (layer.width / 100) * size,
              height: (layer.height / 100) * size,
              borderRadius: (layer.radius / 100) * size,
              backgroundColor: layer.color,
              opacity: layer.opacity ?? 1,
              transform: layer.rotation ? [{ rotate: `${layer.rotation}deg` }] : undefined,
            }}
          />
        ))}
      </View>
    );
  }
  const cell = size / geometry.grid;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: size, height: size, borderRadius: radius, backgroundColor: geometry.background, overflow: "hidden" }}
    >
      {geometry.cells.map((entry, index) => (
        <View
          key={index}
          style={{
            position: "absolute",
            left: entry.x * cell,
            top: entry.y * cell,
            width: cell + 0.3,
            height: cell + 0.3,
            backgroundColor: entry.color,
          }}
        />
      ))}
    </View>
  );
}

export function TeamAvatar({ logo, size }: { logo: TeamLogo | null; size: number }) {
  const seed = logo?.seed ?? "team";
  return <Avatar avatar={{ seed, style: "modern", palette: logo?.palette ?? null, shape: "rounded", imageUrl: logo?.imageUrl ?? null }} size={size} />;
}

export function AvatarPreview({ avatar, size = 56 }: { avatar: Pick<BotAvatar, "seed"> & Partial<BotAvatar>; size?: number }) {
  return <Avatar avatar={avatar} size={size} />;
}
