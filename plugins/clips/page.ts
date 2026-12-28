/** The markup of /clips. Its script is app.js, so the page runs nothing inline. */
import { MAX_IMAGES, MAX_SECONDS, MAX_TOTAL, MIN_SECONDS } from "./request.ts";
import { AUDIO } from "./service.ts";

const STYLE = `
  :root { color-scheme: dark; --bg: #0d0e10; --panel: #15161a; --soft: #22242a; --line: #2d3037; --fg: #ececef;
    --dim: #9b9ea8; --go: #2f6feb; --link: #7aa7ff; --bad: #ff8a80; }
  * { box-sizing: border-box; } [hidden] { display: none !important; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  a { color: var(--link); text-decoration: none; }
  header { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); }
  header a { display: inline-flex; align-items: center; min-height: 44px; }
  h1 { font-size: 18px; margin: 0; } h2 { font-size: 16px; margin: 0; }
  main { max-width: 900px; margin: 0 auto; padding: 16px 16px calc(32px + env(safe-area-inset-bottom)); display: grid;
    gap: 16px; }
  form, fieldset { display: grid; gap: 16px; border: 0; margin: 0; padding: 0; min-width: 0; }
  button { font: inherit; font-size: 14px; font-weight: 600; color: var(--fg); background: var(--soft); border: 0;
    border-radius: 12px; padding: 0 14px; min-height: 44px; cursor: pointer; }
  button.main { color: #fff; background: var(--go); }
  :disabled { opacity: .5; cursor: default; }
  :focus-visible { outline: 2px solid var(--link); outline-offset: 1px; }
  input, select { font: inherit; color: inherit; background: var(--panel); border: 1px solid var(--line);
    border-radius: 12px; padding: 8px 12px; min-height: 44px; max-width: 100%; }
  input[type=number] { width: 96px; }
  label { display: grid; gap: 4px; font-size: 13px; color: var(--dim); } label > * { font-size: 16px; color: var(--fg); }
  .row { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; } .dim { color: var(--dim); font-size: 13px; }
  .bad { color: var(--bad); } p { margin: 0; overflow-wrap: anywhere; }
  ul, ol { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  #images { grid-template-columns: repeat(auto-fill, minmax(104px, 1fr)); max-height: 340px; overflow-y: auto; }
  #images button { width: 100%; padding: 4px; } #images img { width: 100%; height: 84px; object-fit: cover; }
  img { display: block; border-radius: 8px; background: var(--soft); }
  #picked li, #jobs li { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 8px;
    background: var(--panel); border-radius: 12px; }
  #picked img { width: 72px; height: 48px; object-fit: contain; }
  .grow { flex: 1 1 160px; min-width: 0; overflow-wrap: anywhere; }
`;

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>Clips · Zorro</title>
<style>${STYLE}</style>
<script src="/clips/app.js" defer></script>
</head>
<body>
<header><a href="/gallery?view=videos">← Library</a><h1>Clips</h1></header>
<main>
  <p id="problem" class="bad" role="alert" hidden></p>
  <form id="form" data-images="${MAX_IMAGES}" data-total="${MAX_TOTAL}" data-audio="${AUDIO.join(" ")}">
    <fieldset id="fields" disabled>
      <h2>Images</h2>
      <p id="none" class="dim" hidden>There are no PNG, JPEG or WebP images in the library yet.</p>
      <ul id="images" aria-label="Images in the library"></ul>
      <h2>In the clip</h2>
      <p id="count" class="dim" role="status"></p>
      <ol id="picked"></ol>
      <div class="row">
        <label>Seconds for each <input id="seconds" type="number" min="${MIN_SECONDS}" max="${MAX_SECONDS}" step="any" value="3"></label>
        <button id="allSeconds" type="button">Set for all</button>
      </div>
      <div class="row">
        <label>Style <select id="style"><option value="cards">Still</option><option value="motion">Slow zoom</option></select></label>
        <label>Shape <select id="shape"><option value="landscape">Landscape</option><option value="portrait">Portrait</option><option value="square">Square</option></select></label>
        <label>Images that do not fit <select id="fit"><option value="pad">Show whole, with bars</option><option value="crop">Cut to fill</option></select></label>
      </div>
      <label>Narration <select id="narration"></select></label>
      <p class="dim">The clip is as long as its images. A longer narration is cut off at the end.</p>
      <label>Title <input id="title" maxlength="200" autocomplete="off" placeholder="Clip"></label>
      <div class="row"><button id="make" class="main">Make clip</button></div>
    </fieldset>
  </form>
  <p id="note" class="dim" role="status"></p>
  <h2>Requests</h2>
  <ul id="jobs"></ul>
  <p id="noJobs" class="dim" hidden>Nothing yet.</p>
</main>
</body>
</html>`;

export const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'unsafe-inline'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
