/**
 * How the app looks in this browser: theme, accent, text size and motion. The chat and the desk load this in their head,
 * without "defer", so that the choice is there before anything is drawn. The colours are in appearance.css, which goes by
 * the attributes that are set here. settings.js has the controls:
 *
 *   zorroAppearance.choices.theme            every value with its name
 *   zorroAppearance.get("theme")             what was chosen, or the default
 *   zorroAppearance.set("theme", "light")    keeps it and applies it, here and in the other tabs
 *   zorroAppearance.reset()
 */
(() => {
  "use strict";
  if (window.zorroAppearance) return;

  const CHOICES = {
    theme: { dark: "Dark", light: "Light", system: "Match this device" },
    accent: { blue: "Blue", green: "Green", purple: "Purple", orange: "Orange", pink: "Pink" },
    size: { "0.9": "Small", "": "Normal", "1.15": "Large", "1.3": "Extra large" },
    motion: { "": "Full", less: "Reduced" },
  };
  const DEFAULTS = { theme: "dark", accent: "blue", size: "", motion: "" };
  /** The browser's own bar around the page: --bg of each theme. */
  const BAR = { dark: "#0e0e10", light: "#faf9f7" };

  const key = (name) => `zorro.look.${name}`;
  /** What the browser refused to store. It lasts until the page closes. */
  const unsaved = new Map();
  function get(name) {
    let value = unsaved.get(name);
    try {
      value ??= localStorage.getItem(key(name));
    } catch {
      // Storage is blocked.
    }
    return Object.hasOwn(CHOICES[name], value ?? "") ? value ?? "" : DEFAULTS[name];
  }
  function set(name, value) {
    if (!Object.hasOwn(CHOICES[name], value)) throw new Error("There is no such choice.");
    try {
      localStorage.setItem(key(name), value);
      unsaved.delete(name);
    } catch {
      unsaved.set(name, value);
    }
    apply();
  }
  function reset() {
    for (const [name, value] of Object.entries(DEFAULTS)) set(name, value);
  }

  const light = matchMedia("(prefers-color-scheme: light)");
  function apply() {
    const root = document.documentElement, chosen = get("theme"), size = get("size");
    const theme = chosen === "system" ? (light.matches ? "light" : "dark") : chosen;
    root.dataset.zorroTheme = theme;
    root.dataset.zorroAccent = get("accent");
    root.dataset.zorroMotion = get("motion") || "full";
    root.dataset.zorroSize = size || "1";
    root.style.setProperty("--zorro-size", size || "1");
    const bar = document.querySelector('meta[name="theme-color"]');
    if (bar) bar.content = BAR[theme];
  }

  apply();
  light.addEventListener?.("change", apply);
  window.addEventListener("storage", apply); // another tab
  // A phone freezes the tabs it does not show, and those may not hear of a change made meanwhile.
  window.addEventListener("pageshow", apply);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) apply(); });

  window.zorroAppearance = Object.freeze({ choices: CHOICES, get, set, reset });
})();
