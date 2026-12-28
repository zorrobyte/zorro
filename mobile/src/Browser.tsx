import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AppState, BackHandler, Linking, ScrollView, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { CRASHED, type Failure, httpFailure, loadFailure } from "./policy/failure.ts";
import { backAction, decideNavigation, homeUrl, openScript, resumeUrl } from "./policy/navigation.ts";
import { Toolbar } from "./Toolbar.tsx";
import { Button, colors, Screen, styles } from "./ui.tsx";

/** A page that stops again this soon would only loop, so the person decides about the next try. */
const CRASH_WINDOW = 10_000;

function openExternal(url: string) {
  Linking.openURL(url).catch(() => Alert.alert("Could not open the link", "No app on this phone can open it."));
}

function offerDownload(url: string, origin: string) {
  if (decideNavigation(url, origin) === "block") return;
  // Signing in there leads to the start page, not to the file.
  Alert.alert(
    "Download in the browser?",
    "This app cannot save files on iOS. If the browser asks you to sign in, start the download again there afterwards.",
    [
      { text: "Cancel", style: "cancel" },
      { text: "Open browser", onPress: () => openExternal(url) },
    ],
  );
}

type Props = {
  origin: string;
  /** Whether the server setup covers this view. */
  changingServer: boolean;
  onChangeServer(): void;
  onCloseSetup(): void;
};

/** One web view that is held on `origin`. Mount it with `key={origin}`, so nothing carries over to another server. */
export function Browser({ origin, changingServer, onChangeServer, onCloseSetup }: Props) {
  // `object` means no extra props. The library's default, `undefined`, turns the type of all props into `never`.
  const view = useRef<WebView<object>>(null);
  const lastUrl = useRef(homeUrl(origin));
  const lastCrash = useRef(0);
  // A new `id` replaces the web view, the only recovery that also works after its process ended.
  const [page, setPage] = useState({ id: 0, url: homeUrl(origin) });
  const [failure, setFailure] = useState<Failure>();
  const [canGoBack, setCanGoBack] = useState(false);
  const [loading, setLoading] = useState(true);

  const open = useCallback(
    (url: string) => {
      const next = resumeUrl(url, origin);
      lastUrl.current = next;
      setFailure(undefined);
      setCanGoBack(false);
      setLoading(true);
      setPage(({ id }) => ({ id: id + 1, url: next }));
    },
    [origin],
  );
  const retry = useCallback(() => open(lastUrl.current), [open]);

  const fail = useCallback((next: Failure | undefined) => {
    if (!next) return;
    setCanGoBack(false);
    setFailure(next);
  }, []);

  function crashed() {
    const again = Date.now() - lastCrash.current < CRASH_WINDOW;
    lastCrash.current = Date.now();
    if (again) fail(CRASHED);
    else retry();
  }

  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      const action = backAction({ changingServer, canGoBack });
      if (action === "close-setup") onCloseSetup();
      else if (action === "page-back") view.current?.goBack();
      return action !== "leave";
    });
    return () => subscription.remove();
  }, [changingServer, canGoBack, onCloseSetup]);

  // Coming back to the app is when a connection or VPN has usually returned.
  useEffect(() => {
    if (!failure) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") retry();
    });
    return () => subscription.remove();
  }, [failure, retry]);

  /** Returns whether the web view itself may load the address. */
  function navigate(url: string, topFrame: boolean) {
    const decision = decideNavigation(url, origin, topFrame);
    if (decision === "external") openExternal(url);
    else if (decision === "block" && topFrame && url.startsWith("blob:"))
      Alert.alert("Not available in the app", "Open Zorro in the phone's browser to save this file.");
    return decision === "allow";
  }

  return (
    <Screen pageBottom={!failure}>
      <Toolbar
        canGoBack={canGoBack}
        host={origin.slice("https://".length)}
        loading={loading && !failure}
        onBack={() => view.current?.goBack()}
        onChangeServer={onChangeServer}
        onReload={() => (failure ? retry() : view.current?.reload())}
      />
      {failure ? (
        <ScrollView contentContainerStyle={styles.centered}>
          <Text accessibilityRole="header" style={styles.title}>
            {failure.title}
          </Text>
          <Text style={styles.body}>{failure.detail}</Text>
          <Button primary label="Try again" onPress={retry} />
          {lastUrl.current === homeUrl(origin) ? null : (
            <Button label="Open the start page" onPress={() => open(homeUrl(origin))} />
          )}
          <Button label="Change server" onPress={onChangeServer} />
        </ScrollView>
      ) : (
        <WebView<object>
          key={page.id}
          ref={view}
          source={{ uri: page.url }}
          style={{ flex: 1, backgroundColor: colors.background }}
          // The library sends addresses outside this list straight to the system. With "*" every one of them
          // reaches onShouldStartLoadWithRequest instead, where the policy decides.
          originWhitelist={["*"]}
          // Android calls every request a top frame, so there a frame gets the stricter rules of the page.
          onShouldStartLoadWithRequest={({ url, isTopFrame }) => navigate(url, isTopFrame !== false)}
          onOpenWindow={({ nativeEvent: { targetUrl } }) => {
            // Links with target="_blank". The server's own pages stay here, with the way back intact.
            if (navigate(targetUrl, true)) view.current?.injectJavaScript(openScript(targetUrl, origin));
          }}
          onLoadStart={({ nativeEvent: { url, loading: busy } }) => {
            // Android loads the page anyway if the answer above comes too late, so check what really opened.
            // It also reports moves within a loaded page here. Those never end, so trust `loading`.
            if (decideNavigation(url, origin) === "allow") return setLoading(busy);
            view.current?.stopLoading();
            retry();
          }}
          onLoadEnd={() => setLoading(false)}
          onNavigationStateChange={(state) => {
            setCanGoBack(state.canGoBack);
            if (resumeUrl(state.url, origin) === state.url) lastUrl.current = state.url;
          }}
          onError={({ nativeEvent }) => fail(loadFailure(nativeEvent))}
          onHttpError={({ nativeEvent }) => fail(httpFailure(nativeEvent.statusCode))}
          renderError={() => <View style={styles.screen} />}
          onContentProcessDidTerminate={crashed}
          onRenderProcessGone={crashed}
          onFileDownload={({ nativeEvent }) => {
            // The page stays, and the load that became a download may never be reported as ended.
            setLoading(false);
            offerDownload(nativeEvent.downloadUrl, origin);
          }}
          // The microphone goes to the server's own pages only. The phone still asks the person first.
          mediaCapturePermissionGrantType="grantIfSameHostElseDeny"
          geolocationEnabled={false}
          // Spoken replies and calls play without another tap and without taking over the screen.
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          mixedContentMode="never"
          thirdPartyCookiesEnabled={false}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          javaScriptCanOpenWindowsAutomatically={false}
          allowsBackForwardNavigationGestures
          allowsLinkPreview={false}
          dataDetectorTypes="none"
          webviewDebuggingEnabled={__DEV__}
        />
      )}
    </Screen>
  );
}
