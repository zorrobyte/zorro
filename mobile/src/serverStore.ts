import * as SecureStore from "expo-secure-store";
import { savedOrigin } from "./policy/origin.ts";

const KEY = "zorro.origin";

/** The only thing this app saves itself. The sign-in is a cookie that only the web view can read. */
export async function loadServer(): Promise<string | undefined> {
  try {
    return savedOrigin(await SecureStore.getItemAsync(KEY));
  } catch {
    // An unreadable store, for example after a restore to a new phone, only means entering the address again.
    return undefined;
  }
}

export const saveServer = (origin: string) => SecureStore.setItemAsync(KEY, origin);
