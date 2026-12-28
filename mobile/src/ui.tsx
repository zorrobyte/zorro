import { type ReactNode, useEffect, useState } from "react";
import { Keyboard, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

/** The colors of the web pages, so the app and the page read as one surface. */
export const colors = {
  background: "#0e0e10",
  surface: "#1a1a1d",
  line: "#2c2c31",
  text: "#ececf0",
  muted: "#a0a0a8",
  action: "#3b82f6",
  danger: "#f28b82",
};

function useKeyboardOpen() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const [show, hide] =
      Platform.OS === "ios"
        ? (["keyboardWillShow", "keyboardWillHide"] as const)
        : (["keyboardDidShow", "keyboardDidHide"] as const);
    const subscriptions = [
      Keyboard.addListener(show, () => setOpen(true)),
      Keyboard.addListener(hide, () => setOpen(false)),
    ];
    return () => {
      for (const subscription of subscriptions) subscription.remove();
    };
  }, []);
  return open;
}

/**
 * Keeps its content clear of the notch, the system bars and the keyboard. With `pageBottom`, iOS leaves the
 * bottom edge to the web page, which already pads itself with safe-area-inset-bottom.
 */
export function Screen({ children, pageBottom = false }: { children: ReactNode; pageBottom?: boolean }) {
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardOpen();
  const paddingBottom = keyboard || (pageBottom && Platform.OS === "ios") ? 0 : insets.bottom;
  return (
    <KeyboardAvoidingView behavior="padding" style={styles.screen}>
      <View
        style={[
          styles.fill,
          { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right, paddingBottom },
        ]}
      >
        {children}
      </View>
    </KeyboardAvoidingView>
  );
}

export function Button(props: { label: string; onPress(): void; primary?: boolean; disabled?: boolean }) {
  const { label, onPress, primary = false, disabled = false } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        primary && styles.primary,
        (pressed || disabled) && styles.dimmed,
      ]}
    >
      <Text style={[styles.buttonText, primary && styles.primaryText]}>{label}</Text>
    </Pressable>
  );
}

export const styles = StyleSheet.create({
  fill: { flex: 1 },
  screen: { flex: 1, backgroundColor: colors.background },
  centered: {
    flexGrow: 1,
    justifyContent: "center",
    alignSelf: "center",
    width: "100%",
    maxWidth: 460,
    padding: 24,
    gap: 14,
  },
  title: { color: colors.text, fontSize: 28, fontWeight: "600" },
  body: { color: colors.muted, fontSize: 16, lineHeight: 23 },
  error: { color: colors.danger, fontSize: 15, lineHeight: 21 },
  button: {
    minHeight: 48,
    paddingHorizontal: 18,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    backgroundColor: colors.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  primary: { backgroundColor: colors.action, borderColor: colors.action },
  dimmed: { opacity: 0.55 },
  buttonText: { color: colors.text, fontSize: 16, fontWeight: "600" },
  primaryText: { color: colors.background },
});
