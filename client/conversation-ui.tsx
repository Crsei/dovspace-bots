import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useRef, useState, type ReactNode, type RefObject } from "react";
import { Platform, Pressable, StyleSheet, TextInput, useWindowDimensions, View, type ScrollView as NativeScrollView } from "react-native";
import { composerKeyAction } from "./chat-draft";
import { localizePhrase, messages } from "./i18n";
import { IconButton, NavRow, Text, type Colors } from "./ui";

/** A theme tint without assuming the host uses hex rather than rgb() tokens. */
export function SelectionTint({ colors, radius = 10 }: { colors: Colors; radius?: number }) {
  return <View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius, backgroundColor: colors.accent, opacity: 0.1 }]} />;
}

export function PersonAvatar({ name, colors, size }: { name: string; colors: Colors; size: number }) {
  const initials = Array.from(name.trim())[0]?.toLocaleUpperCase() ?? "";
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.surface2, alignItems: "center", justifyContent: "center" }}>
    <Text translate={false} style={{ color: colors.foreground, fontSize: size * 0.43, fontWeight: "600" }}>{initials}</Text>
  </View>;
}

export function KindBadge({ colors, label }: { colors: Colors; label: string }) {
  return <View style={{ alignSelf: "center", backgroundColor: colors.surface2, borderRadius: 5, paddingHorizontal: 6, paddingVertical: 2 }}>
    <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>{label}</Text>
  </View>;
}

export function ConversationHeading({ colors, compact, title, badge, subtitle, avatar, onBack, children }: {
  colors: Colors; compact: boolean; title: string; badge?: string; subtitle?: string; avatar: ReactNode; onBack?: () => void; children?: ReactNode;
}) {
  return <View style={{ minHeight: compact ? 68 : 82, paddingHorizontal: compact ? 8 : 22, paddingVertical: 10, borderBottomWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, flexDirection: "row", alignItems: "center", gap: compact ? 6 : 12 }}>
    {onBack && <IconButton colors={colors} compact={compact} icon="ArrowLeft" label="Back" onPress={onBack} />}
    {avatar}
    <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
        <Text translate={false} accessibilityRole="header" numberOfLines={1} style={{ flexShrink: 1, fontWeight: "700", fontSize: compact ? 16 : 19, color: colors.foreground }}>{title}</Text>
        {badge && <KindBadge colors={colors} label={badge} />}
      </View>
      {!!subtitle && <Text translate={false} numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>{subtitle}</Text>}
    </View>
    {children}
  </View>;
}

export function ConversationBubble({ colors, outgoing, sender, avatar, time, children, footer }: {
  colors: Colors; outgoing: boolean; sender: string; avatar: ReactNode; time?: string; children: ReactNode; footer?: ReactNode;
}) {
  return <View style={{ width: "100%", flexDirection: outgoing ? "row-reverse" : "row", alignItems: "flex-start", gap: 9 }}>
    {avatar}
    <View style={{ flexShrink: 1, maxWidth: "84%", alignItems: outgoing ? "flex-end" : "flex-start", gap: 4 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Text translate={false} style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>{sender}</Text>
        {!!time && <Text translate={false} style={{ color: colors.foregroundMuted, fontSize: 11 }}>{time}</Text>}
      </View>
      <View style={{ borderWidth: 1, borderColor: colors.border, backgroundColor: outgoing ? colors.surface0 : colors.surface1, borderRadius: 12, borderTopRightRadius: outgoing ? 3 : 12, borderTopLeftRadius: outgoing ? 12 : 3, paddingHorizontal: 12, paddingVertical: 9, gap: 5, minWidth: 24, maxWidth: "100%" }}>
        {outgoing && <SelectionTint colors={colors} />}{children}
      </View>
      {footer}
    </View>
  </View>;
}

interface ComposerMenu {
  items: readonly { id: string; label: string; icon: string; selected?: boolean }[];
  hint?: string;
  onPick(id: string): void;
  onDismiss(): void;
}

export function ConversationComposer({
  colors, compact, recipient, value, onChangeText, onSend, disabled, sendBlocked, sendLabel = "Send",
  placeholder, maxLength, actions, inputRef, menu, onStop, stopping,
}: {
  colors: Colors; compact: boolean; recipient: string; value: string; onChangeText(value: string): void; onSend(): void;
  inputRef?: RefObject<TextInput | null>;
  disabled?: boolean; sendBlocked?: boolean; sendLabel?: string; placeholder?: string; maxLength: number;
  actions?: ReactNode; menu?: ComposerMenu; onStop?(): void; stopping?: boolean;
}) {
  const { locale } = useTranslation(messages);
  const { height } = useWindowDimensions();
  const ownInput = useRef<TextInput>(null);
  const input = inputRef ?? ownInput;
  const options = useRef<NativeScrollView>(null);
  const [focused, setFocused] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [contentHeight, setContentHeight] = useState(0);
  const [wide, setWide] = useState(false);
  const [cursor, setCursor] = useState(0);
  const activeIndex = menu && cursor < menu.items.length ? cursor : 0;
  const rowHeight = compact ? 44 : 36;
  const hasText = !!value.trim();
  const allowed = !disabled && !sendBlocked && hasText;
  const submit = () => {
    if (!allowed) return;
    setExpanded(false);
    onSend();
  };
  const label = localizePhrase("Message {{name}}", locale).replace("{{name}}", recipient);
  const minHeight = compact ? 44 : 48;
  const maxHeight = Math.max(minHeight, Math.min(compact ? 120 : 144, height * 0.2));
  const expandedHeight = Math.max(maxHeight + 48, Math.min(440, height * 0.45));
  const web = Platform.OS === "web";
  const prose = { fontSize: compact ? 16 : 14, lineHeight: 24, padding: 0, color: colors.foreground, outlineWidth: 0 };
  const pick = (id: string) => {
    menu?.onPick(id);
    setCursor(0);
    input.current?.focus();
  };
  const toggleSize = () => {
    setExpanded(!expanded);
    input.current?.focus();
  };
  return <View onLayout={e => setWide(e.nativeEvent.layout.width >= 560)}
    style={{ flexShrink: 1, minWidth: 0, padding: 8, gap: 8, borderWidth: 1, borderColor: focused ? colors.accent : colors.border,
      borderRadius: 16, backgroundColor: colors.surface1 }}>
    {menu && <View style={{ flexShrink: 1, borderBottomWidth: 1, borderColor: colors.border, paddingBottom: 4 }}>
      <View style={{ flexDirection: "row", flexShrink: 1, alignItems: "flex-start" }}>
        <ScrollView ref={options} keyboardShouldPersistTaps="handled" nestedScrollEnabled
          style={{ flex: 1, maxHeight: rowHeight * 3 }}>
          {menu.items.map((item, index) => <View key={item.id} style={{ height: rowHeight, justifyContent: "center" }}>
            <NavRow colors={colors} compact={compact} dynamic label={item.label} icon={item.icon}
              active={index === activeIndex} onPress={() => pick(item.id)}
              trailing={item.selected ? <Icon name="Check" size={16} color={colors.accent} />
                : web && !compact && index === activeIndex ? <Icon name="CornerDownLeft" size={14} color={colors.foregroundMuted} /> : null} />
          </View>)}
          {menu.hint && <Text style={{ color: colors.foregroundMuted, fontSize: 12, padding: 8 }}>{menu.hint}</Text>}
        </ScrollView>
        <IconButton colors={colors} compact={compact} label="Close" icon="X" onPress={() => { setCursor(0); menu.onDismiss(); }} />
      </View>
    </View>}
    <View style={{ flexDirection: "row", gap: 4, flexShrink: 1, minHeight: minHeight + 4, paddingLeft: 8,
      maxHeight: expanded ? expandedHeight : maxHeight + 4,
      height: expanded ? expandedHeight : web ? undefined : contentHeight + 4 }}>
      <View style={{ flex: 1, minWidth: 0, marginTop: 4 }}>
        {/* RN Web's scrollHeight never falls below the current textarea height. A non-interactive
            sizing line also tracks wrapping after a resize, pasted text and restored drafts. */}
        {web && !expanded && <Text translate={false} aria-hidden selectable={false}
          style={[prose, { opacity: 0, maxHeight, overflow: "hidden" }]}>{value}{"\u200b"}</Text>}
        <TextInput ref={input} accessibilityLabel={label} value={value} editable={!disabled} multiline maxLength={maxLength}
          onChangeText={text => {
            if (cursor) setCursor(0);
            if (menu) options.current?.scrollTo({ y: 0, animated: false });
            onChangeText(text);
          }}
          onContentSizeChange={web ? undefined : e => setContentHeight(e.nativeEvent.contentSize.height)}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          placeholder={placeholder ?? label} placeholderTextColor={colors.foregroundMuted}
          onKeyPress={!web ? undefined : event => {
            const item = menu?.items[activeIndex];
            const action = composerKeyAction(event.nativeEvent, !!item);
            if (!action || (action === "dismiss" && !menu && !expanded)) return;
            event.preventDefault();
            if (action === "dismiss") {
              if (menu) { setCursor(0); menu.onDismiss(); }
              else setExpanded(false);
            } else if (menu && (action === "previous" || action === "next")) {
              const count = menu.items.length;
              const next = (activeIndex + (action === "next" ? 1 : -1) + count) % count;
              setCursor(next);
              options.current?.scrollTo({ y: Math.max(0, next - 1) * rowHeight, animated: false });
            } else if (action === "pick" && item) pick(item.id);
            else if (action === "send") submit();
          }}
          style={[StyleSheet.absoluteFill, prose, { textAlignVertical: "top", width: "100%", height: "100%" }]} />
      </View>
      <IconButton colors={colors} compact={compact} icon={expanded ? "Minimize2" : "Maximize2"}
        label={expanded ? "Restore composer" : "Expand composer"} onPress={toggleSize} />
    </View>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>{actions}</View>
      {value.length >= maxLength * 0.9 ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{value.length}/{maxLength}</Text>
        : wide && web && !compact && !onStop ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>Shift + Enter for a new line</Text> : null}
      {onStop && <Pressable accessibilityRole="button" accessibilityLabel={localizePhrase("Stop", locale)}
        disabled={stopping} onPress={onStop}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
          height: 36, minWidth: 36, paddingHorizontal: 8, borderRadius: 8, backgroundColor: colors.surface2,
          opacity: stopping ? 0.5 : pressed ? 0.75 : 1 })}>
        <View style={{ height: 12, width: 12, borderRadius: 2, backgroundColor: colors.foreground }} />
        {wide && <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "500" }}>{stopping ? "Stopping…" : "Stop"}</Text>}
      </Pressable>}
      {(!onStop || hasText) && <Pressable accessibilityRole="button" accessibilityLabel={localizePhrase(sendLabel, locale)}
        accessibilityState={{ disabled: !allowed }} disabled={!allowed} onPress={submit}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "center", minWidth: 36,
          paddingHorizontal: 8, gap: 4, height: 36, borderRadius: 9, backgroundColor: colors.accent,
          opacity: !allowed ? 0.45 : pressed ? 0.75 : 1 })}>
        {sendLabel === "Post" && <Text style={{ fontSize: 13, fontWeight: "500", color: colors.accentForeground }}>{sendLabel}</Text>}
        <Icon name="ArrowUp" size={21} color={colors.accentForeground} />
      </Pressable>}
    </View>
  </View>;
}
