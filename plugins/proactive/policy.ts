export type InitiativeSettings = {
  enabled: boolean;
  pausedUntil: number | null;
  afterChat: boolean;
  quietAfterMinutes: number;
  reviewTimes: string[];
  quietStart: string;
  quietEnd: string;
  dailyLimit: number;
  modelDailyLimit: number;
  spacingMinutes: number;
  /** The least time between two messages from one source. What the owner thinks of a category stretches it. */
  sourceCooldownMinutes: number;
  /** Messages a day that may come from one source, within the daily limit. */
  sourceDailyLimit: number;
  preferences: string;
};

export type InitiativeEvent = {
  id: string;
  title: string;
  detail: string;
  source: string;
  /** What the owner can mute and rate it as. Without one it follows from the id and source. */
  category?: string;
  /** Where the original can be opened. */
  url?: string;
  urgent?: boolean;
  requested?: boolean;
  observedAt?: number;
  expiresAt?: number;
  /** Set by the plugin when a review came to nothing: the time from which its one other review may start. */
  retryAt?: number;
};

export const isExpired = ({ expiresAt = Number.POSITIVE_INFINITY }: InitiativeEvent, now: number) =>
  expiresAt <= now;

export const minute = 60_000;
export const day = 24 * 60 * minute;
const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
/** Only these fields change when the owner picks a pace. Quiet hours and pauses are independent. */
export const paces = {
  active: {
    reviewTimes: ["08:30", "10:45", "13:00", "15:15", "17:30", "19:45"],
    dailyLimit: 6,
    modelDailyLimit: 18,
    spacingMinutes: 45,
    sourceCooldownMinutes: 120,
    sourceDailyLimit: 3,
  },
  light: {
    reviewTimes: ["08:30", "13:00", "17:30"],
    dailyLimit: 2,
    modelDailyLimit: 6,
    spacingMinutes: 90,
    sourceCooldownMinutes: 180,
    sourceDailyLimit: 2,
  },
};
export const defaults: InitiativeSettings = {
  enabled: true,
  pausedUntil: null,
  afterChat: true,
  quietAfterMinutes: 20,
  quietStart: "21:00",
  quietEnd: "08:00",
  ...paces.active,
  preferences: "",
};

export function settingsPatch(value: unknown): Partial<InitiativeSettings> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a settings object.");
  for (const [key, item] of Object.entries(value)) {
    const limit = (maximum: number) =>
      typeof item === "number" && Number.isSafeInteger(item) && item >= 0 && item <= maximum;
    const valid = {
      enabled: () => typeof item === "boolean",
      pausedUntil: () => item === null || limit(8_640_000_000_000_000),
      afterChat: () => typeof item === "boolean",
      quietAfterMinutes: () => limit(1440),
      reviewTimes: () =>
        Array.isArray(item) &&
        item.length <= 12 &&
        item.every((entry) => typeof entry === "string" && time.test(entry)),
      quietStart: () => typeof item === "string" && time.test(item),
      quietEnd: () => typeof item === "string" && time.test(item),
      dailyLimit: () => limit(50),
      modelDailyLimit: () => limit(50),
      spacingMinutes: () => limit(1440),
      sourceCooldownMinutes: () => limit(7 * 1440),
      sourceDailyLimit: () => limit(50),
      preferences: () => typeof item === "string" && item.length <= 4000,
    };
    const field = key as keyof InitiativeSettings;
    if (!Object.hasOwn(valid, field) || !valid[field]())
      throw new Error(`Invalid initiative setting ${key}.`);
  }
  return value as Partial<InitiativeSettings>;
}

/** Lowercase words joined by dashes. The two names left out cannot be keys of a stored document. */
export const isCategory = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 60 &&
  value === value.toLowerCase() &&
  /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(value) &&
  !["constructor", "prototype"].includes(value);

/** The address, if it is one a page may link to. */
export function webAddress(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 1000 || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
}

export function categoryOf({
  id,
  source,
  category,
}: Pick<InitiativeEvent, "id" | "source" | "category">): string {
  if (category) return category;
  const feed = /^channel:(gmail|calendar):/.exec(id)?.[1];
  if (feed) return feed === "gmail" ? "email" : "calendar";
  if (id.startsWith("commitment:")) return "commitments";
  if (id.startsWith("watch:")) return "watches";
  if (source === "conversation") return "conversation";
  if (source === "scheduled review") return "reviews";
  const address = webAddress(source);
  const name = (address ? new URL(address).hostname : source)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .slice(0, 60)
    .replace(/^-|-$/g, "");
  return isCategory(name) ? name : "other";
}

export function eventFrom(value: unknown, now: number): InitiativeEvent {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an event object.");
  const event = value as Partial<InitiativeEvent>;
  const { id, title, detail, source, category, url, urgent, requested } = event;
  const { observedAt = now, expiresAt = now + day } = event;
  const text = (item: unknown, max: number) => typeof item === "string" && item.trim() && item.length <= max;
  if (
    !id ||
    !title ||
    !detail ||
    !source ||
    !text(id, 200) ||
    !text(title, 180) ||
    !text(detail, 4000) ||
    !text(source, 1000) ||
    (category !== undefined && !isCategory(category)) ||
    (url !== undefined && webAddress(url) === undefined) ||
    !Number.isSafeInteger(observedAt) ||
    observedAt > now + minute ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now ||
    expiresAt > now + 7 * day ||
    (urgent !== undefined && typeof urgent !== "boolean") ||
    (requested !== undefined && typeof requested !== "boolean")
  )
    throw new Error("Invalid initiative event.");
  return {
    id,
    title,
    detail,
    source,
    ...(category === undefined ? {} : { category }),
    ...(url === undefined ? {} : { url }),
    urgent: urgent === true,
    requested: requested === true,
    observedAt,
    expiresAt,
  };
}

export function clock(timeZone: string) {
  const date = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return (at: number) => ({ date: date.format(at), time: time.format(at) });
}

export function quiet(settings: InitiativeSettings, time: string) {
  const { quietStart: start, quietEnd: end } = settings;
  return start < end ? time >= start && time < end : start > end && (time >= start || time < end);
}

export function rank(event: InitiativeEvent) {
  if (event.requested) return 5;
  if (event.urgent) return 4;
  if (event.source === "conversation") return 2;
  return event.source === "scheduled review" ? 1 : 3;
}
