import { useState } from "react";
import { ScrollView, StyleSheet, Text, TextInput } from "react-native";
import { parseOrigin } from "./policy/origin.ts";
import { Button, colors, Screen, styles } from "./ui.tsx";

type Props = {
  /** The server in use, when this is a change rather than the first start. */
  current?: string | undefined;
  onSave(origin: string): Promise<void>;
  onCancel(): void;
};

export function ServerSetup({ current, onSave, onCancel }: Props) {
  const [address, setAddress] = useState(current ?? "");
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);

  async function submit() {
    if (saving) return;
    const parsed = parseOrigin(address);
    if (!parsed.ok) return setError(parsed.error);
    setSaving(true);
    try {
      await onSave(parsed.origin);
    } catch {
      setError("The address could not be saved on this phone. Try again.");
      setSaving(false);
    }
  }

  return (
    <Screen>
      <ScrollView contentContainerStyle={styles.centered} keyboardShouldPersistTaps="handled">
        <Text accessibilityRole="header" style={styles.title}>
          {current ? "Change server" : "Connect to Zorro"}
        </Text>
        <Text style={styles.body}>
          Enter the HTTPS address of your own Zorro server. You sign in on its page, and this app never sees your
          access key.
        </Text>
        <TextInput
          accessibilityLabel="Server address"
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect={false}
          keyboardType="url"
          onChangeText={(text) => {
            setAddress(text);
            setError(undefined);
          }}
          onSubmitEditing={() => void submit()}
          placeholder="https://zorro.example.com"
          placeholderTextColor={colors.muted}
          returnKeyType="go"
          spellCheck={false}
          style={local.input}
          value={address}
        />
        {error ? (
          <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        ) : null}
        <Button primary disabled={saving} label="Connect" onPress={() => void submit()} />
        {current ? (
          <>
            <Button label="Cancel" onPress={onCancel} />
            <Text style={styles.body}>
              Changing the server does not sign you out of the old one. To do that, sign out in its settings first.
            </Text>
          </>
        ) : null}
      </ScrollView>
    </Screen>
  );
}

const local = StyleSheet.create({
  input: {
    minHeight: 50,
    paddingHorizontal: 14,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.surface,
    color: colors.text,
    fontSize: 17,
  },
});
