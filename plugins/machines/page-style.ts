/** Theme tokens come from the shared shell. Fallbacks also cover backend-only installations. */
export const STYLE = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body {
    margin: 0; min-height: 100dvh; display: grid; grid-template-columns: var(--rail, 64px) minmax(0, 1fr);
    background: var(--bg, #0e0e10); color: var(--fg, #ececee);
    font: calc(1rem * var(--zorro-size, 1))/1.5 system-ui, sans-serif;
  }
  body:has(#rail:empty) { grid-template-columns: minmax(0, 1fr); }
  #rail:empty { display: none; }
  main {
    width: min(100%, 1200px); margin: 0 auto; min-width: 0;
    padding: 26px clamp(16px, 3vw, 48px) calc(40px + env(safe-area-inset-bottom));
  }
  h1, h2, h3, h4, p { margin: 0; overflow-wrap: anywhere; }
  h1 { font-size: 2rem; font-weight: 690; line-height: 1.12; letter-spacing: -.045em; }
  h2 { font-size: 1.12em; line-height: 1.25; letter-spacing: -.02em; }
  h3 { font-size: 1em; line-height: 1.35; }
  h4 { font-size: .9em; line-height: 1.4; }
  a { color: var(--go, #4c9dff); text-underline-offset: 3px; }
  :focus-visible { outline: 2px solid var(--go, #4c9dff); outline-offset: 3px; }
  .muted, dt { color: var(--dim, #9c9ca4); font-size: .875em; }
  .page-header, .section-header { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; }
  .page-header { border-bottom: 1px solid var(--line, #313136); padding-bottom: 17px; margin-bottom: 22px; }
  .back { display: inline-flex; align-items: center; min-height: 44px; text-decoration: none; font-size: .875em; }
  .back:hover { text-decoration: underline; }
  .refresh { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; }
  #last-refresh:empty { display: none; }
  #last-refresh { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .page-note { margin-bottom: 16px; }
  .page-note:empty { display: none; }
  .notice {
    background: var(--paper, #1c1c1f); border: 1px solid var(--line, #313136); border-radius: 10px;
    padding: 9px 12px; font-size: .875em;
  }
  .error { color: var(--bad, #ff8f7a); }
  .workspace { display: grid; grid-template-columns: minmax(205px, .84fr) minmax(0, 2.16fr); gap: clamp(14px, 2.5vw, 28px); align-items: start; }
  .inventory, .machine-workspace { min-width: 0; }
  .inventory > h2 { margin: 3px 0 12px; }
  .device-list, .run-list, .command-list { display: grid; gap: 8px; list-style: none; margin: 0; padding: 0; }
  .device-list > li, .run-list > li, .command-list > li { min-width: 0; }
  .device-list button {
    display: grid; width: 100%; grid-template-columns: minmax(0, 1fr) auto; gap: 3px 8px; padding: 12px;
    background: var(--side, #131316); text-align: start; font-weight: 400; border-radius: 12px;
  }
  .device-list button[aria-pressed=true] { border-color: var(--go, #4c9dff); background: var(--tint, #1b2a3d); }
  .device-list strong { grid-column: 1; font-size: 1.05em; overflow-wrap: anywhere; }
  .device-list .muted { grid-column: 1 / -1; }
  .device-list .count { align-self: start; grid-column: 2; grid-row: 1; }
  .device-panel { border: 1px solid var(--line, #313136); border-radius: 16px; background: var(--side, #131316); }
  .device-heading, .operations { padding: clamp(14px, 2.5vw, 22px); }
  .device-heading { border-bottom: 1px solid var(--line, #313136); }
  .device-title { font-size: 1.5em; }
  .device-heading .contact-note { margin-top: 10px; }
  .facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 20px; margin: 14px 0 0; }
  .facts > div { min-width: 0; }
  dd { margin: 1px 0 0; overflow-wrap: anywhere; unicode-bidi: isolate; }
  .operations > h3 { margin-bottom: 10px; }
  .command, .request {
    display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px 14px;
    padding: 11px 13px; border: 1px solid var(--line, #313136); border-radius: 11px; background: var(--paper, #1c1c1f);
  }
  .command > div, .request > div { flex: 1 1 170px; min-width: 0; }
  .command p, .request p { margin-top: 2px; }
  .activity { margin-top: 26px; }
  .machine-workspace > .activity:first-child, .device-panel[hidden] + .activity { margin-top: 0; }
  .section-header { border-bottom: 1px solid var(--line, #313136); padding-bottom: 10px; margin-bottom: 11px; align-items: center; }
  .pending { margin-bottom: 18px; }
  .pending h3 { margin: 0 0 8px; }
  .request { border-inline-start: 3px solid var(--go, #4c9dff); }
  .run { border: 1px solid var(--line, #313136); border-radius: 12px; background: var(--side, #131316); }
  summary { cursor: pointer; min-height: 44px; font-weight: 620; padding: 10px 12px; }
  summary:focus-visible { outline-offset: -2px; border-radius: inherit; }
  .run summary .pill, .run summary .muted { margin-inline-start: 8px; font-weight: 500; }
  .run summary strong { overflow-wrap: anywhere; }
  .run-info { padding: 0 14px 14px; }
  .run-info > *, #review-details > * { margin-top: 11px; }
  .run-info p, .review-consequences { white-space: pre-wrap; }
  .pill, .count {
    display: inline-block; padding: 2px 7px; border: 1px solid var(--line, #313136); border-radius: 8px;
    background: var(--paper, #1c1c1f); color: var(--dim, #9c9ca4); font-size: .75em; overflow-wrap: anywhere;
  }
  .pill[data-tone=attention] { color: var(--bad, #ff8f7a); }
  .pill[data-tone=active], .count { color: var(--go, #4c9dff); }
  button, textarea {
    border: 1px solid var(--line, #313136); background: var(--paper, #1c1c1f); border-radius: 9px; color: inherit;
    font: inherit; font-size: .875em; padding: 7px 12px; min-height: 44px; max-width: 100%;
  }
  button { cursor: pointer; font-weight: 580; overflow-wrap: anywhere; }
  button:not(:disabled):hover { border-color: var(--go, #4c9dff); }
  button:disabled { opacity: .55; cursor: default; }
  .primary, #activity-scope[aria-pressed=true] { color: var(--go, #4c9dff); background: var(--tint, #1b2a3d); }
  .danger { color: var(--bad, #ff8f7a); }
  #older { margin-top: 10px; }
  .one-off { margin-top: 12px; border-top: 1px solid var(--line, #313136); }
  .one-off:first-child { margin-top: 0; border-top: 0; }
  .one-off > summary { padding-inline: 0; }
  .one-off form { display: grid; gap: 10px; }
  .one-off button { justify-self: start; }
  label { display: grid; gap: 4px; font-size: .875em; }
  textarea { width: 100%; resize: vertical; font-size: max(1em, 16px); }
  pre, textarea.command-entry { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  pre {
    min-width: 0; max-height: 16rem; overflow: auto; overscroll-behavior: contain; margin: 4px 0 0; padding: 10px 12px;
    border: 1px solid var(--line, #313136); border-radius: 8px; background: var(--bg, #0e0e10);
    font-size: .82em; white-space: pre-wrap; overflow-wrap: anywhere; unicode-bidi: isolate;
  }
  dialog {
    color: inherit; background: var(--side, #131316); border: 1px solid var(--line, #313136); border-radius: 16px;
    font: inherit; padding: clamp(14px, 4vw, 24px); width: min(100% - 24px, 580px);
    max-height: min(88dvh, 720px); overscroll-behavior: contain;
  }
  dialog::backdrop { background: rgb(0 0 0 / .64); }
  #review-instruction, #review-error { margin-top: 8px; }
  .review-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 16px; }
  @media (max-width: 720px) {
    body { display: block; }
    #rail { display: none; }
    main { padding-top: max(8px, env(safe-area-inset-top)); }
    .workspace { grid-template-columns: minmax(0, 1fr); gap: 16px; }
    .device-list { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .device-list button { height: 100%; }
  }
  @media (max-width: 390px) {
    .facts { grid-template-columns: minmax(0, 1fr); gap: 6px; }
    .device-list button { padding: 10px; }
  }
`;
