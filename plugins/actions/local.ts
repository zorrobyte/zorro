import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { type Action, type ActionKind, apps } from "./types.ts";

const executeFile = promisify(execFile);
const mac = process.platform === "darwin";
const browser = mac ? "/usr/bin/open" : "/usr/bin/xdg-open";

const calendarScript = `
function run(argv) {
  const input = JSON.parse(argv[0])
  const calendar = Application("com.apple.iCal")
  const matches = calendar.calendars.whose({name: input.calendar})()
  if (matches.length !== 1) return "unavailable"
  const properties = {summary: input.title, startDate: new Date(input.start), endDate: new Date(input.end)}
  if (input.notes !== undefined) properties.description = input.notes
  matches[0].events.push(calendar.Event(properties))
  return "ok"
}`;

const reminderScript = `
function run(argv) {
  const input = JSON.parse(argv[0])
  const reminders = Application("com.apple.reminders")
  const matches = reminders.lists.whose({name: input.list})()
  if (matches.length !== 1) return "unavailable"
  const properties = {name: input.title}
  if (input.notes !== undefined) properties.body = input.notes
  if (input.due !== undefined) properties.dueDate = new Date(input.due)
  matches[0].reminders.push(reminders.Reminder(properties))
  return "ok"
}`;

const mailScript = `
on run argv
  set destination to item 1 of argv
  set titleText to item 2 of argv
  set bodyText to item 3 of argv
  set shouldSend to (item 4 of argv = "send")
  tell application id "com.apple.mail"
    set draftMessage to make new outgoing message with properties {subject:titleText, content:bodyText, visible:false}
    tell draftMessage
      make new to recipient at end of to recipients with properties {address:destination}
    end tell
    if shouldSend then
      if not (send draftMessage) then error "Mail did not report that it accepted the message."
    else
      save draftMessage
    end if
  end tell
end run
`;

export interface ActionAdapter {
  /** Whether the owner switched this kind on. Kinds that are off are never offered to the model. Absent means all. */
  enabled?(kind: ActionKind): boolean;
  available(kind: ActionKind): boolean;
  destination?(kind: ActionKind): string;
  execute(action: Action, signal: AbortSignal, id: string): Promise<ActionOutcome>;
}

export type ActionOutcome =
  { status: "succeeded"; result: string } | { status: "failed" | "uncertain"; error: string };

async function run(file: string, args: string[], signal: AbortSignal): Promise<string> {
  const { stdout } = await executeFile(file, args, { signal, timeout: 90_000, maxBuffer: 32_768 });
  return stdout.trim();
}

async function script(source: string, input: object, signal: AbortSignal) {
  return run("/usr/bin/osascript", ["-l", "JavaScript", "-e", source, "--", JSON.stringify(input)], signal);
}

export const localActions: ActionAdapter = {
  available(kind) {
    if (kind === "browser_open") {
      const desktop =
        process.platform === "linux" && Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
      return (mac || desktop) && existsSync(browser);
    }
    return mac && existsSync("/usr/bin/osascript");
  },

  async execute(action, signal) {
    switch (action.kind) {
      case "calendar_create": {
        const status = await script(calendarScript, action.args, signal);
        if (status === "unavailable")
          return { status: "failed", error: "The calendar name did not match exactly one calendar." };
        if (status !== "ok") throw new Error("Calendar did not confirm the event.");
        return { status: "succeeded", result: "Calendar created the event." };
      }
      case "reminder_create": {
        const status = await script(reminderScript, action.args, signal);
        if (status === "unavailable")
          return { status: "failed", error: "The list name did not match exactly one reminder list." };
        if (status !== "ok") throw new Error("Reminders did not confirm the reminder.");
        return { status: "succeeded", result: "Reminders created the reminder." };
      }
      case "email_draft":
      case "email_send": {
        const { to, subject, body } = action.args;
        const sending = action.kind === "email_send";
        await run(
          "/usr/bin/osascript",
          ["-e", mailScript, "--", to, subject, body, sending ? "send" : "draft"],
          signal,
        );
        return {
          status: "succeeded",
          result: sending ? "Mail accepted the message for sending." : "Saved a draft in Mail.",
        };
      }
      case "browser_open":
        await run(browser, [action.args.url], signal);
        return { status: "succeeded", result: "The URL was opened in the default browser." };
      case "app_open":
        await run("/usr/bin/open", ["-b", apps[action.args.app]!], signal);
        return { status: "succeeded", result: `${action.args.app} was opened.` };
    }
  },
};
