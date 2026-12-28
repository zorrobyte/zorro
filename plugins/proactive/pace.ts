/** The settings in force, and the owner's clock that quiet hours and daily limits go by. */
import { clock, defaults, type InitiativeSettings, settingsPatch } from "./policy.ts";

export function createPace(timezone: string, configured: unknown = {}) {
  const local = clock(timezone);
  const baseline: InitiativeSettings = { ...defaults, ...settingsPatch(configured) };
  return {
    timezone,
    local,
    show: (at: number) =>
      new Date(at).toLocaleString("en-US", { timeZone: timezone, dateStyle: "medium", timeStyle: "short" }),
    /** Tells whether a time is on the same day as `now` for the owner. */
    sameDay: (now: number) => {
      const { date } = local(now);
      return (at: number) => local(at).date === date;
    },
    /** What the owner set, over the configuration file, over the defaults. */
    settingsOf: (state: { readonly settings?: Readonly<Partial<InitiativeSettings>> } | undefined) =>
      ({ ...baseline, ...state?.settings }) as InitiativeSettings,
  };
}
export type Pace = ReturnType<typeof createPace>;

/** Whether Zorro may write by itself at all now. */
export const isAllowed = ({ enabled, pausedUntil }: InitiativeSettings, now: number) =>
  enabled && (pausedUntil === null || pausedUntil <= now);
