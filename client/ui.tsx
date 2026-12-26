import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, TextInput as HostTextInput } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useState } from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import {
  Pressable,
  Text as NativeText,
  View,
  type StyleProp,
  type TextProps,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { localizePhrase, messages } from "./i18n";

export type Colors = PluginTheme["colors"];
export const CompactLayout = createContext(false);

function localizeNode(node: React.ReactNode, locale: string): React.ReactNode {
  if (typeof node === "string") return localizePhrase(node, locale);
  if (Array.isArray(node)) return node.map((child) => localizeNode(child, locale));
  return node;
}

/** React Native Text with static UI phrases resolved by the host language. */
export function Text({ translate = true, children, ...props }: TextProps & { translate?: boolean }) {
  const { locale } = useTranslation(messages);
  return <NativeText {...props}>{translate ? localizeNode(children, locale) : children}</NativeText>;
}

export function Button({
  label,
  onPress,
  colors,
  disabled,
  tone = "primary",
  compact,
}: {
  label: string;
  onPress(): void;
  colors: Colors;
  disabled?: boolean;
  tone?: "primary" | "secondary" | "danger";
  compact?: boolean;
}) {
  const { locale } = useTranslation(messages);
  const touch = useContext(CompactLayout);
  const background = tone === "primary" ? colors.accent : tone === "danger" ? colors.surface1 : colors.surface2;
  const foreground = tone === "primary" ? colors.accentForeground : tone === "danger" ? colors.statusDanger : colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={localizePhrase(label, locale)}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: touch ? 44 : undefined, maxWidth: "100%", justifyContent: "center",
        paddingVertical: compact ? 6 : 9,
        paddingHorizontal: compact ? 9 : 13,
        borderRadius: 7,
        backgroundColor: background,
        opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
      })}
    >
      <Text style={{ color: foreground, fontSize: compact ? 12 : 14, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

export function Chip({
  label,
  selected,
  onPress,
  colors,
}: {
  label: string;
  selected: boolean;
  onPress(): void;
  colors: Colors;
}) {
  const touch = useContext(CompactLayout);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={{
        minHeight: touch ? 44 : undefined, maxWidth: "100%", justifyContent: "center",
        paddingVertical: 6,
        paddingHorizontal: 10,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: selected ? colors.accent : colors.border,
        backgroundColor: selected ? colors.accent : colors.surface1,
      }}
    >
      <Text style={{ color: selected ? colors.accentForeground : colors.foreground, fontSize: 12 }}>{label}</Text>
    </Pressable>
  );
}

export function Field({
  label,
  value,
  onChangeText,
  colors,
  placeholder,
  multiline,
  secure,
  autoCapitalize,
  minHeight,
}: {
  label: string;
  value: string;
  onChangeText(value: string): void;
  colors: Colors;
  placeholder?: string;
  multiline?: boolean;
  secure?: boolean;
  autoCapitalize?: "none" | "sentences" | "words" | "characters";
  minHeight?: number;
}) {
  const { locale } = useTranslation(messages);
  return (
    <View style={{ gap: 5 }}>
      <Text style={{ color: colors.foreground, fontSize: 13 }}>{label}</Text>
      <HostTextInput
        accessibilityLabel={localizePhrase(label, locale)}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder ? localizePhrase(placeholder, locale) : undefined}
        placeholderTextColor={colors.foregroundMuted}
        multiline={multiline}
        secureTextEntry={secure}
        autoCapitalize={autoCapitalize ?? "sentences"}
        style={{
          color: colors.foreground,
          backgroundColor: colors.surface2,
          borderColor: colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          minHeight,
          textAlignVertical: multiline ? "top" : "center",
        }}
      />
    </View>
  );
}

export function Card({ children, colors, style }: { children: ReactNode; colors: Colors; style?: ViewStyle }) {
  return (
    <View
      style={{
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: 12,
        gap: 8,
        ...style,
      }}
    >
      {children}
    </View>
  );
}

export function Section({ title, children, colors }: { title: string; children: ReactNode; colors: Colors }) {
  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "700" }}>{title}</Text>
      {children}
    </View>
  );
}

export function Muted({ children, colors, style }: { children: ReactNode; colors: Colors; style?: StyleProp<TextStyle> }) {
  return <Text style={[{ color: colors.foregroundMuted, fontSize: 12 }, style]}>{children}</Text>;
}

export function IconButton({
  colors, icon, label, compact, active, disabled, onPress,
}: {
  colors: Colors;
  icon: string;
  label: string;
  compact?: boolean;
  active?: boolean;
  disabled?: boolean;
  onPress(): void;
}) {
  const { locale } = useTranslation(messages);
  const [hovered, setHovered] = useState(false);
  const touch = useContext(CompactLayout);
  const size = compact || touch ? 44 : 30;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={localizePhrase(label, locale)}
      accessibilityState={{ disabled, selected: active }}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => ({
        width: size, height: size, alignItems: "center", justifyContent: "center", borderRadius: 7,
        backgroundColor: active ? colors.surface2 : pressed || hovered ? colors.surface1 : "transparent",
        opacity: disabled ? 0.45 : 1,
      })}
    >
      <Icon name={icon} size={17} color={active || hovered ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  );
}

export function PaneHeader({
  colors, compact, title, subtitle, dynamicTitle, onBack, backLabel = "Back to bots", children,
}: {
  colors: Colors;
  compact: boolean;
  title: string;
  subtitle?: string;
  dynamicTitle?: boolean;
  onBack?(): void;
  backLabel?: string;
  children?: ReactNode;
}) {
  return (
    <View style={{
      height: compact ? 54 : 40, flexDirection: "row", alignItems: "center", gap: 6,
      paddingHorizontal: compact ? 8 : 12, borderBottomWidth: 1, borderBottomColor: colors.border,
    }}>
      {onBack ? <IconButton colors={colors} compact={compact} icon="ArrowLeft" label={backLabel} onPress={onBack} /> : null}
      <View style={{ flex: 1, minWidth: 0, flexDirection: compact ? "column" : "row", alignItems: compact ? "flex-start" : "center", gap: compact ? 1 : 8 }}>
        <Text translate={!dynamicTitle} numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: 14, fontWeight: "500" }}>{title}</Text>
        {subtitle ? <Text translate={false} numberOfLines={1} style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: compact ? 11 : 13 }}>{subtitle}</Text> : null}
      </View>
      {children}
    </View>
  );
}

export function SearchInput({
  colors, label, value, onChangeText, autoFocus,
}: {
  colors: Colors;
  label: string;
  value: string;
  onChangeText(value: string): void;
  autoFocus?: boolean;
}) {
  const { locale } = useTranslation(messages);
  const text = localizePhrase(label, locale);
  return (
    <View style={{
      flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 9,
      borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, borderRadius: 7,
    }}>
      <Icon name="Search" size={14} color={colors.foregroundMuted} />
      <HostTextInput
        accessibilityLabel={text} value={value} onChangeText={onChangeText} placeholder={text}
        placeholderTextColor={colors.foregroundMuted} autoFocus={autoFocus} autoCapitalize="none"
        style={{ flex: 1, minWidth: 0, paddingVertical: 7, color: colors.foreground, fontSize: 13 }}
      />
      {value ? <IconButton colors={colors} icon="X" label="Clear search" onPress={() => onChangeText("")} /> : null}
    </View>
  );
}

export function NavRow({
  colors, label, hint, hintLines = 1, icon, leading, trailing, active, compact, indent, dynamic, onPress,
}: {
  colors: Colors;
  label: string;
  hint?: string;
  hintLines?: number;
  icon?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  active?: boolean;
  compact?: boolean;
  indent?: boolean;
  dynamic?: boolean;
  onPress(): void;
}) {
  const { locale } = useTranslation(messages);
  const [hovered, setHovered] = useState(false);
  const touch = useContext(CompactLayout);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={dynamic ? label : localizePhrase(label, locale)}
      accessibilityHint={hint}
      accessibilityState={active === undefined ? undefined : { selected: active }}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", paddingLeft: indent ? 18 : 9, paddingRight: 8,
        paddingVertical: hint ? 7 : 4, minHeight: compact || touch ? 44 : 32, gap: 9, borderRadius: 7,
        backgroundColor: active || pressed || hovered ? colors.surface2 : "transparent",
      })}
    >
      {leading ?? (icon ? <Icon name={icon} size={15} color={colors.foregroundMuted} /> : null)}
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text translate={!dynamic} numberOfLines={1} style={{ fontSize: 13, color: active ? colors.foreground : colors.foregroundMuted }}>{label}</Text>
        {hint ? <Text translate={false} numberOfLines={hintLines} style={{ fontSize: 11, lineHeight: 16, color: colors.foregroundMuted }}>{hint}</Text> : null}
      </View>
      {trailing}
    </Pressable>
  );
}

export function Row({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, ...style }}>
      {children}
    </View>
  );
}

export function Pre({ text, colors }: { text: string; colors: Colors }) {
  return (
    <Text
      selectable
      translate={false}
      style={{
        color: colors.foreground,
        backgroundColor: colors.surface0,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 8,
        fontFamily: "monospace",
        fontSize: 11,
      }}
    >
      {text}
    </Text>
  );
}
