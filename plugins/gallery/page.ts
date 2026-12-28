/**
 * The markup of /gallery. Its scripts and styles are files of their own, so the page runs nothing inline.
 *
 * The rail is the one of the chat and the desk: the web client's shell.js draws it and shell.css styles it. A backend
 * without the web client serves neither. The page then keeps these plain links to what plugins serve, without the chat
 * and the desk, which are part of the client too. app.js hides those that lead nowhere.
 */
const PLUGIN_PAGES = [
  ["/gallery", "Library"],
  ["/spaces", "Spaces"],
  ["/files", "Files"],
  ["/preferences", "Settings"],
] as const;
const rail = PLUGIN_PAGES.map(
  ([href, name]) => `<a href="${href}"${href === "/gallery" ? ' aria-current="page"' : ""}>${name}</a>`,
).join("");

const section = (view: string, name: string) =>
  `<a href="/gallery${view === "all" ? "" : `?view=${view}`}" data-view="${view}">${name}</a>`;

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>Gallery · Zorro</title>
<link rel="stylesheet" href="/gallery/style.css">
<link rel="stylesheet" href="/shell.css">
<script type="module" src="/gallery/app.js"></script>
<script src="/shell.js" defer></script>
</head>
<body>
<nav id="rail" aria-label="Main">${rail}</nav>
<nav id="library" aria-label="Library">
  ${section("all", "Library")}
  <h2>Files</h2>
  ${section("spaces", "Spaces")}${section("documents", "Documents")}
  <h2>Media</h2>
  ${section("images", "Images")}${section("videos", "Videos")}${section("podcasts", "Podcasts")}
  <h2>Computer</h2>
  ${section("system", "System files")}
</nav>
<main>
  <section id="browse" aria-labelledby="heading">
    <header>
      <h1 id="heading">Library</h1>
      <div class="row" id="make">
        <button id="newImage" type="button" class="main">New image</button>
        <button id="newVideo" type="button" class="main">New video</button>
        <a id="newClip" class="button" href="/clips" hidden>Make a clip</a>
        <button id="newPodcast" type="button" class="main">New podcast</button>
        <a id="manage" class="button" href="/files">Write or upload in Files</a>
        <a id="workspace" class="button" href="/workspace">Manage in Workspace</a>
      </div>
    </header>
    <div id="tools">
      <div id="tabs" class="switch" role="group" aria-label="Which files">
        <button type="button" data-tab="recent">Recent</button><button type="button" data-tab="all">All</button>
      </div>
      <input id="find" type="search" placeholder="Search" aria-label="Search this section" autocomplete="off">
      <div id="layout" class="switch" role="group" aria-label="Layout">
        <button type="button" data-layout="grid">Grid</button><button type="button" data-layout="list">List</button>
      </div>
      <button id="select" type="button" aria-pressed="false">Select</button>
    </div>
    <div id="crumbs" class="row" hidden></div>
    <div id="picked" class="row" hidden>
      <strong id="count" role="status"></strong>
      <button id="downloadPicked" type="button">Download</button>
      <button id="askPicked" type="button">Ask Zorro</button>
      <button id="trashPicked" type="button" class="bad">Move to trash</button>
    </div>
    <details id="jobs" hidden>
      <summary id="jobsTitle">Image requests</summary>
      <p id="jobsProblem" class="bad" hidden></p>
      <ul id="jobList" class="jobs"></ul>
      <button id="jobsMore" type="button" hidden></button>
    </details>
    <div id="clipNote" class="dim" role="status" hidden></div>
    <p id="problem" class="dim" hidden></p>
    <ul id="cards" class="grid"></ul>
    <p id="empty" class="dim" hidden></p>
  </section>
  <section id="reader" aria-labelledby="title" hidden>
    <header>
      <a id="back" class="button" href="/gallery">← Back</a>
      <div class="name"><h1 id="title"></h1><div id="meta" class="dim"></div></div>
      <div class="row" id="actions">
        <button id="edit" type="button" class="main">Edit with Zorro</button>
        <button id="ask" type="button">Ask Zorro</button>
        <a id="manageOne" class="button">Open in Files</a>
        <button id="copy" type="button">Copy image</button>
        <a id="download" class="button" download>Download</a>
        <button id="trash" type="button" class="bad">Move to trash</button>
      </div>
    </header>
    <div id="clipLinks" class="dim" hidden></div>
    <div id="stage"></div>
    <div id="film" hidden>
      <button id="previous" type="button" aria-label="Previous image">‹</button>
      <div id="strip" role="group" aria-label="Images"></div>
      <button id="next" type="button" aria-label="Next image">›</button>
    </div>
  </section>
</main>
<aside id="composer" aria-labelledby="composerTitle" hidden>
  <header><h2 id="composerTitle"></h2><button id="closeComposer" type="button" aria-label="Close draft">✕</button></header>
  <div id="conversation">
    <div id="target" hidden></div>
    <p id="direct" class="dim"></p>
    <details id="setup" hidden>
      <summary>How to switch it on</summary>
      <ol id="setupSteps"></ol>
      <pre id="setupConfig"></pre>
    </details>
    <div id="bubble" hidden><small>Draft, not sent</small><p id="draftText"></p></div>
    <div id="started" role="status" tabindex="-1" hidden><ul id="startedList" class="jobs"></ul></div>
  </div>
  <form id="composerForm">
    <textarea id="description" rows="5" maxlength="4000" aria-label="Description"></textarea>
    <div class="row" id="options">
      <label>Shape <select id="shape">
        <option value="">Any</option><option value="square">Square</option>
        <option value="landscape">Landscape</option><option value="portrait">Portrait</option>
      </select></label>
      <label id="lengthField">Length <select id="seconds">
        <option value="">Any</option><option value="5">5 seconds</option><option value="10">10 seconds</option>
        <option value="30">30 seconds</option><option value="60">1 minute</option>
      </select></label>
    </div>
    <p id="makeProblem" class="bad" role="alert" hidden></p>
    <div class="row">
      <button id="makeNow" type="button" class="main" disabled hidden>Make image now</button>
      <button id="continue" class="main" disabled>Continue in chat</button>
      <button id="discard" type="button">Clear</button>
    </div>
  </form>
</aside>
<p id="note" role="status"></p>
<dialog id="podcast" aria-labelledby="podcastTitle">
  <h2 id="podcastTitle">New podcast</h2>
  <div id="podcastWay" class="switch" role="group" aria-label="Who writes the words">
    <button type="button" data-way="write">Zorro writes it</button><button type="button" data-way="script">I have a script</button>
  </div>
  <form id="podcastForm">
    <label>Topic <input id="topic" maxlength="200" autocomplete="off" placeholder="What should it be about?" autofocus required></label>
    <label>How often <select id="cadence" required>
      <option value="">Choose…</option><option value="once">Once</option>
      <option value="daily">Every day</option><option value="weekly">Every week</option>
    </select></label>
    <p id="voice" class="dim" role="status"></p>
    <p id="podcastStep" class="dim"></p>
    <div class="row end">
      <button id="cancelPodcast" type="button">Cancel</button>
      <button id="podcastGo" class="main" disabled>Prepare episode</button>
    </div>
  </form>
  <form id="scriptForm" hidden>
    <p class="dim">Your words are read aloud exactly as you write them. The recording is private: it is kept in your library and not published.</p>
    <label>Title (optional) <input id="scriptTitle" maxlength="150" autocomplete="off" placeholder="Taken from the first words"></label>
    <label>Script <textarea id="scriptText" rows="7" maxlength="8000" placeholder="The exact words to speak, as plain text" required></textarea></label>
    <div class="pair">
      <label>Voice <select id="scriptVoice"><option value="">Usual voice</option></select></label>
      <label>Speed <select id="scriptSpeed">
        <option value="0.8">Slower</option><option value="" selected>Normal</option><option value="1.2">Faster</option>
      </select></label>
    </div>
    <p id="scriptState" class="dim" role="status"></p>
    <div id="sampleSound" hidden></div>
    <p id="scriptProblem" class="bad" role="alert" hidden></p>
    <p id="recorded" role="status" tabindex="-1" hidden></p>
    <div class="row end">
      <button id="closeScript" type="button">Close</button>
      <button id="sample" type="button" disabled>Hear the start</button>
      <button id="record" class="main" disabled>Record</button>
    </div>
  </form>
</dialog>
<dialog id="confirm" aria-labelledby="question">
  <form id="confirmForm">
    <p id="question"></p>
    <div class="row end">
      <button id="cancelConfirm" type="button">Cancel</button>
      <button id="confirmGo" class="main">Move to trash</button>
    </div>
  </form>
</dialog>
</body>
</html>`;

export const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  // Video and audio play from memory: the file routes send downloads, which players cannot seek in.
  "media-src blob:",
  "connect-src 'self'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
