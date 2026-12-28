export type ActionArgs = {
  calendar_create: { calendar: string; title: string; start: string; end: string; notes?: string };
  reminder_create: { list: string; title: string; due?: string; notes?: string };
  email_draft: { to: string; subject: string; body: string };
  email_send: { to: string; subject: string; body: string };
  browser_open: { url: string };
  app_open: { app: string };
};

export type ActionKind = keyof ActionArgs;
export type Action = { [K in ActionKind]: { kind: K; args: ActionArgs[K] } }[ActionKind];

export const apps: Record<string, string> = {
  Calendar: "com.apple.iCal",
  Finder: "com.apple.finder",
  Mail: "com.apple.mail",
  Notes: "com.apple.Notes",
  Reminders: "com.apple.reminders",
  Safari: "com.apple.Safari",
};

export const definitions = {
  calendar_create: { standing: true, description: "Create a dated event in a named Apple Calendar." },
  reminder_create: { standing: true, description: "Create an Apple Reminder in a named list." },
  email_draft: { standing: true, description: "Save an outgoing draft in Apple Mail." },
  email_send: { standing: false, description: "Send one email from Apple Mail's default sending account." },
  browser_open: { standing: true, description: "Open an HTTP or HTTPS address in the default browser." },
  app_open: { standing: true, description: "Open Calendar, Finder, Mail, Notes, Reminders, or Safari." },
} satisfies Record<ActionKind, { standing: boolean; description: string }>;

function bounded(value: string, label: string, max = 250): string {
  if (!value.trim() || value.length > max || value.includes("\0"))
    throw new Error(`${label} must contain 1–${max} characters.`);
  return value;
}

function date(value: string): string {
  const parts = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts || !Number.isFinite(Date.parse(value)) || !Number.isFinite(Date.parse(parts[1]!)))
    throw new Error("Dates must be valid ISO 8601 timestamps with a timezone offset.");
  if (new Date(parts[1]!).toISOString().slice(0, 10) !== parts[1])
    throw new Error("The timestamp contains an invalid calendar date.");
  return new Date(value).toISOString();
}

export function validate(action: Action): Action {
  switch (action.kind) {
    case "calendar_create": {
      const { calendar, title, start, end, notes } = action.args;
      bounded(calendar, "Calendar name");
      bounded(title, "Event title");
      if (notes !== undefined) bounded(notes, "Notes", 8_000);
      const from = date(start);
      const to = date(end);
      if (Date.parse(to) <= Date.parse(from)) throw new Error("The event must end after it starts.");
      return { kind: action.kind, args: { ...action.args, start: from, end: to } };
    }
    case "reminder_create": {
      const { list, title, due, notes } = action.args;
      bounded(list, "Reminder list");
      bounded(title, "Reminder title");
      if (notes !== undefined) bounded(notes, "Notes", 8_000);
      return {
        kind: action.kind,
        args: due === undefined ? action.args : { ...action.args, due: date(due) },
      };
    }
    case "email_draft":
    case "email_send": {
      const { to, subject, body } = action.args;
      if (!/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+$/i.test(to) || to.length > 254)
        throw new Error("Use one plain email address.");
      if (/[\r\n]/.test(subject)) throw new Error("The subject must fit on one line.");
      bounded(subject, "Subject", 998);
      bounded(body, "Body", 20_000);
      return action;
    }
    case "browser_open": {
      const address = new URL(bounded(action.args.url, "URL", 2_048));
      if (!["http:", "https:"].includes(address.protocol) || address.username || address.password)
        throw new Error("Use an HTTP or HTTPS URL without credentials.");
      return { kind: action.kind, args: { url: address.href } };
    }
    case "app_open":
      if (!Object.hasOwn(apps, action.args.app)) throw new Error("Choose a supported application.");
      return action;
  }
}

export function scope(action: Action): string {
  switch (action.kind) {
    case "calendar_create":
      return action.args.calendar;
    case "reminder_create":
      return action.args.list;
    case "email_draft":
    case "email_send":
      return action.args.to;
    case "browser_open":
      return new URL(action.args.url).origin;
    case "app_open":
      return action.args.app;
  }
}

export function summarize(action: Action): string {
  switch (action.kind) {
    case "calendar_create":
      return `Create “${action.args.title}” in ${action.args.calendar}`;
    case "reminder_create":
      return `Add “${action.args.title}” to ${action.args.list}`;
    case "email_draft":
      return `Draft “${action.args.subject}” to ${action.args.to}`;
    case "email_send":
      return `Send “${action.args.subject}” to ${action.args.to}`;
    case "browser_open":
      return `Open ${action.args.url}`;
    case "app_open":
      return `Open ${action.args.app}`;
  }
}

const fields = {
  calendar_create: { required: ["calendar", "title", "start", "end"], optional: ["notes"] },
  reminder_create: { required: ["list", "title"], optional: ["due", "notes"] },
  email_draft: { required: ["to", "subject", "body"], optional: [] },
  email_send: { required: ["to", "subject", "body"], optional: [] },
  browser_open: { required: ["url"], optional: [] },
  app_open: { required: ["app"], optional: [] },
} satisfies Record<ActionKind, { required: string[]; optional: string[] }>;

export function isActionKind(value: unknown): value is ActionKind {
  return typeof value === "string" && Object.hasOwn(definitions, value);
}

export function parseAction(kind: ActionKind, value: unknown): Action {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected action arguments.");
  const input = value as Record<string, unknown>;
  const { required, optional } = fields[kind];
  const allowed = [...required, ...optional];
  if (
    required.some((key) => !Object.hasOwn(input, key)) ||
    Object.entries(input).some(([key, item]) => !allowed.includes(key) || typeof item !== "string")
  )
    throw new Error("Unexpected or missing action arguments.");
  const args = Object.fromEntries(
    allowed.filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]]),
  );
  return validate({ kind, args } as Action);
}
