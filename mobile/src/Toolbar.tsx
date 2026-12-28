import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { colors } from "./ui.tsx";

type Props = {
  host: string;
  canGoBack: boolean;
  loading: boolean;
  onBack(): void;
  onReload(): void;
  onChangeServer(): void;
};

function Tool(props: { label: string; disabled?: boolean; onPress(): void; children: ReactNode }) {
  const { label, disabled = false, onPress, children } = props;
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [local.tool, (pressed || disabled) && local.dimmed]}
    >
      {children}
    </Pressable>
  );
}

/** Always names the server, so it is clear whose page asks for the access key. */
export function Toolbar({ host, canGoBack, loading, onBack, onReload, onChangeServer }: Props) {
  return (
    <View style={local.bar}>
      <Tool disabled={!canGoBack} label="Back" onPress={onBack}>
        <Text style={local.glyph}>‹</Text>
      </Tool>
      <Pressable
        accessibilityHint="Opens the server address"
        accessibilityLabel={`Server ${host}`}
        accessibilityRole="button"
        onPress={onChangeServer}
        style={({ pressed }) => [local.host, pressed && local.dimmed]}
      >
        <Text ellipsizeMode="head" numberOfLines={1} style={local.hostText}>
          {host}
        </Text>
      </Pressable>
      <Tool label={loading ? "Loading, reload" : "Reload"} onPress={onReload}>
        {loading ? <ActivityIndicator color={colors.muted} /> : <Text style={local.glyph}>↻</Text>}
      </Tool>
    </View>
  );
}

const local = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  tool: { width: 48, height: 44, alignItems: "center", justifyContent: "center" },
  glyph: { color: colors.text, fontSize: 24, lineHeight: 28 },
  host: { flex: 1, minHeight: 44, alignItems: "center", justifyContent: "center" },
  hostText: { color: colors.muted, fontSize: 14 },
  dimmed: { opacity: 0.4 },
});
