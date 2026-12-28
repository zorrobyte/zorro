import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const { expo } = JSON.parse(await readFile(new URL("../app.json", import.meta.url), "utf8"));

test("the app asks only for what the web pages use", () => {
  assert.deepEqual(expo.android.permissions, [
    "android.permission.RECORD_AUDIO",
    "android.permission.MODIFY_AUDIO_SETTINGS",
  ]);
  assert.ok(expo.android.blockedPermissions.includes("android.permission.ACCESS_FINE_LOCATION"));
  assert.equal(expo.ios.infoPlist.NSLocationWhenInUseUsageDescription, undefined);
});

test("iOS has a reason for each device a file picker or a call can open", () => {
  // Without one of these, iOS ends the app when a page asks for the device.
  assert.ok(expo.ios.infoPlist.NSMicrophoneUsageDescription);
  assert.ok(expo.ios.infoPlist.NSCameraUsageDescription);
});

test("the signed-in session is kept out of backups and plain HTTP stays off", () => {
  assert.equal(expo.android.allowBackup, false);
  assert.equal(expo.android.usesCleartextTraffic, undefined);
  assert.equal(expo.ios.infoPlist.NSAppTransportSecurity, undefined);
});
