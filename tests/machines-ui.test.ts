/** The shared Machines page in Chrome, on the real client assets and a synthetic machine API. */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { clientRoutes } from "../app/assets.ts";
import { page } from "../plugins/machines/page.ts";
import { serve } from "../src/server.ts";
import { browserTests } from "./chrome.ts";

const { launch, skip } = await browserTests();
const options = { skip, timeout: 30_000 };
const date = "2026-12-28T07:00:00.000Z";
const macOperation = {
  id: "disk",
  label: "Check storage",
  command: "df -h",
  consequences: "Reads disk usage.",
  timeoutMs: 2_000,
};
const mac = {
  id: "mac",
  label: "MacBook",
  target: "mac-owner@macbook.example:22",
  platform: "macos",
  transport: "ssh",
  allowOneOff: false,
  status: "reachable",
  lastContactAt: date,
  timeoutMs: 3_000,
  commands: [macOperation],
};
const windows = {
  id: "win",
  label: "Windows 5090",
  target: "win-owner@win5090.example:2222",
  platform: "windows",
  transport: "ssh",
  allowOneOff: true,
  status: "unchecked",
  timeoutMs: 5_000,
  commands: [],
};
const linux = { ...windows, id: "linux", label: "Linux 4090", target: "linux.example", platform: "linux" };
const nas = {
  ...linux,
  id: "nas",
  label: "NAS <img src=x onerror=alert(1)>",
  target: "nas-owner@nas.example:22",
  allowOneOff: false,
};
const machines = [mac, windows, linux, nas];

function run(machine: (typeof machines)[number], extra: object = {}) {
  return {
    id: `run-${machine.id}`,
    machineId: machine.id,
    machineLabel: machine.label,
    target: machine.target,
    platform: machine.platform,
    transport: machine.transport,
    source: "owner",
    status: "succeeded",
    command: "df -h",
    commandLabel: "Check storage",
    consequences: "Reads disk usage.",
    requestedAt: date,
    updatedAt: date,
    timeoutMs: 2_000,
    ...extra,
  };
}

async function fixture(t: TestContext, isMobile = false) {
  const browser = await launch();
  t.after(() => browser.close());
  const client = await browser.newPage({ viewport: isMobile ? { width: 390, height: 844 } : undefined });
  const assets = clientRoutes();
  const postBodies: Record<string, unknown>[] = [];
  const state = { enabled: true, machines, runs: [] as ReturnType<typeof run>[] };
  const controls = { fail: false, available: true, noResponse: false };
  const server = await serve(0, async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/machines" && controls.available)
      return request.method === "HEAD" ? new Response() : page();
    if (path === "/machines/state") {
      return controls.fail
        ? Response.json({ error: "Machine state is temporarily unavailable." }, { status: 503 })
        : Response.json(state);
    }
    if (request.method === "POST" && ["/machines/request", "/machines/decide"].includes(path)) {
      const body = (await request.json()) as Record<string, unknown>;
      postBodies.push(body);
      if (path === "/machines/decide") {
        const selected = state.runs.find(({ id }) => id === body.id);
        assert.ok(selected);
        selected.status = body.decision === "approve" ? "approved" : "denied";
        return Response.json({ run: selected });
      }
      const selected = state.machines.find(({ id }) => id === body.machineId);
      assert.ok(selected);
      const preset = selected.commands.find(({ id }) => id === body.commandId);
      const entry = run(selected, {
        status: "pending",
        commandLabel: preset?.label,
        command: preset?.command ?? body.command,
        consequences: preset?.consequences ?? body.consequences,
      });
      state.runs = [entry, ...state.runs.filter(({ id }) => id !== entry.id)];
      if (controls.noResponse) return new Response("Unavailable", { status: 503 });
      return Response.json({ run: entry });
    }
    if (path === "/settings-test")
      return new Response("<script src='/settings.js'></script>", {
        headers: { "content-type": "text/html" },
      });
    return assets[`${request.method} ${path}`]?.() ?? new Response(null, { status: 404 });
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { client, base: `http://127.0.0.1:${address.port}`, state, controls, postBodies };
}

test(
  "reviews exact commands and targets before separately requesting and approving each machine",
  options,
  async (t) => {
    const { client, base, state, postBodies } = await fixture(t);
    await client.goto(`${base}/machines`);
    await client.getByRole("heading", { name: "MacBook" }).waitFor();
    await client.getByText(mac.target, { exact: true }).waitFor();
    const dialog = client.getByRole("dialog");
    const preset = client.getByRole("button", { name: "Review command: Check storage" });
    await preset.click();
    assert.equal(await dialog.locator("pre").innerText(), "df -h");
    await dialog.getByText(mac.target, { exact: true }).waitFor();
    await dialog.getByText(macOperation.consequences, { exact: true }).waitFor();
    assert.equal(
      await dialog
        .getByRole("button", { name: "Cancel" })
        .evaluate((node) => node === document.activeElement),
      true,
    );
    await client.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(postBodies.length, 0);
    assert.equal(await preset.evaluate((node) => node === document.activeElement), true);

    await preset.click();
    await dialog.getByRole("button", { name: "Request approval" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(postBodies[0], {
      machineId: "mac",
      commandId: "disk",
      requestId: postBodies[0]?.requestId,
    });
    assert.equal(typeof postBodies[0]?.requestId, "string");
    assert.equal(state.runs[0]?.status, "pending");
    await client.getByRole("button", { name: "Review request: Check storage on MacBook" }).click();
    await dialog.getByRole("button", { name: "Approve and run" }).click();
    await client.getByText("Approved · waiting to start", { exact: true }).waitFor();
    assert.deepEqual(postBodies[1], { id: "run-mac", decision: "approve" });

    await client.getByRole("button", { name: /Windows 5090/ }).click();
    await client.getByRole("heading", { name: "Windows 5090" }).waitFor();
    await client.getByText(windows.target, { exact: true }).waitFor();
    assert.equal(await client.getByText("Approved · waiting to start", { exact: true }).count(), 0);
    await client.getByText("Request a one-off command", { exact: true }).click();
    const oneOff = '  echo "<example>"\n  hostname  ';
    await client.getByRole("textbox", { name: "Exact command" }).fill(oneOff);
    await client
      .getByRole("textbox", { name: "What will this command change?" })
      .fill("Reads the machine name.");
    await client.getByRole("button", { name: "Review one-off command" }).click();
    assert.equal(await dialog.locator("pre").textContent(), oneOff);
    await dialog.getByText(windows.target, { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Request approval" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(postBodies[2], {
      machineId: "win",
      command: oneOff,
      consequences: "Reads the machine name.",
      requestId: postBodies[2]?.requestId,
    });
    await client.getByRole("button", { name: "Review request: One-off command on Windows 5090" }).click();
    await dialog.getByRole("button", { name: "Deny request" }).click();
    await client.getByText("Denied", { exact: true }).waitFor();
    assert.deepEqual(postBodies[3], { id: "run-win", decision: "deny" });
  },
);

test(
  "keeps mobile history scoped, presents timeouts honestly and renders bounded output as text",
  options,
  async (t) => {
    const { client, base, state } = await fixture(t, true);
    const code = '<img src=x onerror="alert(1)"> secret?\n';
    state.runs = [
      run(mac),
      run(nas, {
        status: "uncertain",
        error: "The command timed out after 5000 ms.",
        output: code + "x".repeat(33_000),
        truncated: true,
      }),
    ];
    const errors: Error[] = [];
    client.on("pageerror", (error) => errors.push(error));
    await client.goto(`${base}/machines`);
    await client.getByRole("button", { name: /NAS <img/ }).click();
    await client.getByRole("heading", { name: nas.label }).waitFor();
    assert.equal(await client.locator("#runs > li").count(), 1);
    await client.getByText("Outcome unknown", { exact: true }).click();
    await client.getByText("The command timed out after 5000 ms.", { exact: true }).waitFor();
    await client
      .getByText("Zorro couldn’t confirm whether the command finished.", { exact: false })
      .waitFor();
    await client.getByText("Output was truncated.", { exact: true }).waitFor();
    const output = await client.locator("#runs pre").last().textContent();
    assert.ok(output);
    assert.ok(output.startsWith(code));
    assert.equal(output.length, 32_768);
    assert.equal(await client.locator("#machines img").count(), 0);
    assert.equal(
      await client.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
    );
    await client.getByRole("button", { name: "All machines" }).click();
    assert.equal(await client.locator("#runs > li").count(), 2);
    await client.getByRole("button", { name: /Linux 4090/ }).click();
    await client.getByText("No command requests or runs in this view.", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  },
);

test(
  "shows request failures and stale data without resending, and exposes Machines from device settings",
  options,
  async (t) => {
    const { client, base, state, controls, postBodies } = await fixture(t);
    controls.fail = true;
    await client.goto(`${base}/machines`);
    await client.getByRole("alert").getByText("Machine state is temporarily unavailable.").waitFor();
    controls.fail = false;
    state.machines = [];
    await client.getByRole("button", { name: "Refresh", exact: true }).click();
    await client.getByText("No machines are configured.", { exact: false }).waitFor();
    state.machines = machines;
    await client.getByRole("button", { name: "Refresh", exact: true }).click();
    const review = client.getByRole("button", { name: "Review command: Check storage" });
    await review.waitFor();
    controls.fail = true;
    await client.getByRole("button", { name: "Refresh", exact: true }).click();
    await client.getByText("Showing the last successful refresh.", { exact: false }).waitFor();
    assert.equal(await review.isDisabled(), true);
    controls.fail = false;
    controls.noResponse = true;
    await client.getByRole("button", { name: "Refresh", exact: true }).click();
    await review.click();
    const dialog = client.getByRole("dialog");
    await dialog.getByRole("button", { name: "Request approval" }).click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(postBodies.length, 1);
    controls.noResponse = false;
    await dialog.getByRole("button", { name: "Request approval" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(postBodies[0], postBodies[1]);

    await client.goto(`${base}/settings-test`);
    const openDevices = () =>
      client.evaluate(() =>
        (window as Window & { zorroSettings?: (category: string) => void }).zorroSettings?.("devices"),
      );
    await openDevices();
    await client.getByRole("link", { name: /Machines Review and approve/ }).waitFor();
    await client.getByRole("link", { name: /Machines Review and approve/ }).click();
    await client.getByRole("heading", { name: "Machines", exact: true }).waitFor();
    controls.available = false;
    await client.goto(`${base}/settings-test`);
    await openDevices();
    await client.getByText("The plugin for this is off.", { exact: true }).waitFor();
    assert.equal(await client.getByRole("link", { name: /Machines Review and approve/ }).count(), 0);
  },
);

test("opens linked pending and retained runs for their own machines", options, async (t) => {
  const { client, base, state } = await fixture(t);
  state.machines = [mac, windows];
  state.runs = [
    run(windows, { id: "abc-pending", status: "pending" }),
    run(linux, { id: "def-history", output: "Available disk space" }),
  ];
  await client.goto(`${base}/machines#run-abc-pending`);
  await client.getByRole("heading", { name: "Windows 5090" }).waitFor();
  const review = client.getByRole("dialog", { name: "Review command request" });
  await review.getByText(windows.target, { exact: true }).waitFor();
  await review.getByRole("button", { name: "Cancel" }).click();
  await client.evaluate(() => {
    location.hash = "run-def-history";
  });
  await client.getByText(linux.target, { exact: true }).waitFor();
  await client.getByText("Available disk space", { exact: true }).waitFor();
  assert.equal(
    await client.locator("#run-def-history summary").evaluate((node) => node === document.activeElement),
    true,
  );
  assert.equal(await client.locator("#device").isVisible(), false);
  await client.evaluate(() => {
    location.hash = "run-unknown";
  });
  await client.getByText("This command request is no longer in recent activity.", { exact: true }).waitFor();
});
