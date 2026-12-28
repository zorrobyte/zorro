import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, StatusBar, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { Browser } from "./src/Browser.tsx";
import { ServerSetup } from "./src/ServerSetup.tsx";
import { loadServer, saveServer } from "./src/serverStore.ts";
import { colors, styles } from "./src/ui.tsx";

function Main() {
  const [ready, setReady] = useState(false);
  const [origin, setOrigin] = useState<string>();
  const [changing, setChanging] = useState(false);

  useEffect(() => {
    void loadServer().then((saved) => {
      setOrigin(saved);
      setReady(true);
    });
  }, []);

  const closeSetup = useCallback(() => setChanging(false), []);

  if (!ready)
    return (
      <View style={[styles.screen, { justifyContent: "center" }]}>
        <ActivityIndicator color={colors.muted} />
      </View>
    );

  const setup = (
    <ServerSetup
      current={origin}
      onCancel={closeSetup}
      onSave={async (next) => {
        await saveServer(next);
        setOrigin(next);
        closeSetup();
      }}
    />
  );
  if (!origin) return setup;
  // The page stays mounted under the setup, so canceling returns to it with its state, such as an unsent message.
  return (
    <View style={styles.screen}>
      <View
        accessibilityElementsHidden={changing}
        importantForAccessibility={changing ? "no-hide-descendants" : "auto"}
        style={[styles.fill, changing && { display: "none" }]}
      >
        <Browser
          key={origin}
          changingServer={changing}
          onChangeServer={() => setChanging(true)}
          onCloseSetup={closeSetup}
          origin={origin}
        />
      </View>
      {changing ? setup : null}
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider style={styles.screen}>
      <StatusBar barStyle="light-content" />
      <Main />
    </SafeAreaProvider>
  );
}
