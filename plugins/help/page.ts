/**
 * The markup of /help. The script and styles are files of their own, so the page runs nothing inline. Links marked with
 * data-page lead to pages of other plugins; app.js turns those that nothing serves into plain text.
 */

const page = (path: string, name = path) => `<a href="${path}" data-page>${name}</a>`;

const GUIDE = `
<details open>
  <summary>Which part does what</summary>
  <dl>
    <dt>Backend</dt>
    <dd>Does the work and keeps your data: chats, memory, tasks and plugins. Started with <code>npm run backend</code>, on port 7800 unless you changed it.</dd>
    <dt>App</dt>
    <dd>Shows the web pages, handles sign-in from other devices and passes requests to the backend. Started with <code>npm run app</code>, on port 7802. It keeps none of your data.</dd>
    <dt>Combined</dt>
    <dd>Both in one process, for use on one computer. Started with <code>npm start</code>. Never run it next to a backend on the same data folder.</dd>
    <dt>Model server</dt>
    <dd>Writes the answers. It is a separate program or service that you chose in <code>config.yaml</code>. Zorro cannot answer without it.</dd>
    <dt>Desktop and phone apps</dt>
    <dd>Windows onto the same web pages. They hold no data and no server.</dd>
    <dt>Composio</dt>
    <dd>Optional cloud service for connected apps such as Gmail. What Zorro reads or changes in those apps passes through it.</dd>
  </dl>
</details>

<details>
  <summary>Setting things up</summary>
  <ul>
    <li>${page("/status", "Status")} shows which parts work, and can check the model server.</li>
    <li>${page("/preferences", "Preferences")} has the name, persona, model and thinking level.</li>
    <li>${page("/connections", "Connections")} is for signing in to other apps, and ${page("/channels", "Channels")} for Telegram, Gmail and Calendar.</li>
    <li>${page("/knowledge", "Knowledge")} shows what Zorro remembers, and ${page("/import-memory", "Import memory")} brings facts from another assistant.</li>
    <li>${page("/tasks", "Tasks")} has reminders, scheduled work and its permissions.</li>
  </ul>
  <p>Models, keys and most plugins are set in <code>config.yaml</code> and <code>secrets.env</code> in Zorro’s data folder, normally <code>~/.zorro</code>. Restart the backend after changing them. The files <code>README.md</code> and <code>deploy/README.md</code> in the program’s folder explain every setting.</p>
</details>

<details>
  <summary>When something does not work</summary>
  <p>Look at ${page("/status", "Status")} first. If you can use a terminal in the program’s folder, <code>npm run doctor -- --check-model</code> checks the installation without changing it.</p>
  <dl>
    <dt>There is no answer, or an error instead of one</dt>
    <dd>Usually the model server is off, or its address, key or model name is wrong. Choose “Check now” on ${page("/status", "Status")}. A model that is listed there can still fail, for example when it is out of memory.</dd>
    <dt>“Zorro backend unavailable”</dt>
    <dd>The app runs but does not reach the backend. Start the backend, and check that <code>ZORRO_BACKEND_PORT</code> is the same number as <code>port</code> in <code>config.yaml</code>.</dd>
    <dt>An empty page with error 403, or “Invalid origin”</dt>
    <dd>Open exactly the address that is set as <code>ZORRO_ORIGIN</code>. With remote access on, <code>localhost</code> does not work either.</dd>
    <dt>A page is missing</dt>
    <dd>Its plugin is off in <code>config.yaml</code>. Links on this page say so.</dd>
    <dt>The microphone does not work</dt>
    <dd>Browsers allow it only over HTTPS or on the computer that runs Zorro.</dd>
    <dt>A connected app or channel stopped</dt>
    <dd>${page("/connections", "Connections")} and ${page("/channels", "Channels")} show the last problem. You may have to sign in to that app again.</dd>
    <dt>A result is “uncertain”</dt>
    <dd>It may or may not have happened. Look in the app concerned before you ask again, or it could happen twice.</dd>
  </dl>
  <p>The log of the backend has more detail. It can contain private text, so read it yourself before you show it to anyone.</p>
</details>

<details>
  <summary>Memory</summary>
  <ul>
    <li>Facts are kept as Markdown files in the data folder, one for each day, with two short summaries, <code>USER.md</code> and <code>MEMORY.md</code>.</li>
    <li>Zorro learns from what you write, usually about two minutes after a chat goes quiet. Your chat model picks out the facts, so it can miss or misread some.</li>
    <li>On ${page("/knowledge", "Knowledge")} you correct, add and forget facts, and pause learning. What you write during a pause is never learned.</li>
    <li>Messages that look like passwords or codes are left out. This goes by patterns and can miss some, so do not write secrets in a chat.</li>
    <li>Forgetting a fact does not remove it from old chats or backups.</li>
    <li>If memory has a problem, chats go on without it.</li>
  </ul>
</details>

<details>
  <summary>Approvals</summary>
  <ul>
    <li>${page("/approvals", "Approvals")} lists everything that waits for your decision. The first few are also below the chat.</li>
    <li>Changes in connected apps wait for you. The one exception is the Telegram channel, which can answer in your own chat while it is on.</li>
    <li>Kinds of local actions are off until you list them in <code>config.yaml</code>. Sending email always asks.</li>
    <li>Approving is not the same as done. ${page("/activity", "Activity")} shows what came of it.</li>
    <li>A local action that waits for 24 hours expires, unless you set another time. Ask again if you still want it.</li>
  </ul>
</details>

<details>
  <summary>Chats and sign-ins</summary>
  <ul>
    <li>There is one main chat that goes on for as long as you use Zorro, and as many side chats as you like. All are kept on your own computer.</li>
    <li>Closing the page does not stop an answer. Open the chat again to see it.</li>
    <li>On the computer that runs Zorro you may not need to sign in. From other devices you do, with the access key.</li>
    <li>A sign-in lasts seven days. Restarting the app ends all of them.</li>
    <li>${page("/devices", "Devices")} lists the devices that are signed in and can sign them out.</li>
    <li>After ten wrong keys in a minute, nobody can sign in until that minute is over.</li>
    <li>If someone else may know the access key, set a new <code>ZORRO_ACCESS_KEY</code> and restart the app. Signing devices out does not change the key.</li>
  </ul>
</details>
`;

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>Help &amp; support · Zorro</title>
<link rel="stylesheet" href="/help/style.css">
<script type="module" src="/help/app.js"></script>
</head>
<body>
<header><a href="/">← Chat</a><h1>Help &amp; support</h1></header>
<main>
  <p>You run Zorro yourself, so there is no support desk behind this page. The guide covers the usual questions. If you want help from someone else, make a report below and give it to them yourself.</p>
  <section id="guide" aria-labelledby="guideTitle">
    <h2 id="guideTitle">Guide</h2>
    ${GUIDE}
  </section>
  <section aria-labelledby="reportTitle">
    <h2 id="reportTitle">Report a problem or an idea</h2>
    <p>The report is put together in this browser. Nothing is sent or stored, and nothing from your chats or memory is put in.</p>
    <form id="form">
      <label for="kind">What is it about?</label>
      <select id="kind">
        <option value="problem">A problem</option>
        <option value="idea">An idea</option>
        <option value="question">A question</option>
      </select>
      <label for="description">Description (optional)</label>
      <textarea id="description" rows="6" maxlength="20000" aria-describedby="descriptionHint"></textarea>
      <p id="descriptionHint" class="dim">What did you do, what did you expect, and what happened? Your own words go in unchanged, so leave out names, passwords and other private things.</p>
      <fieldset>
        <legend>Diagnostics (optional)</legend>
        <p class="dim">Only the lines you tick go in, as you see them here. Addresses, paths, names and anything that looks like a key are taken out.</p>
        <div id="fields"><p class="dim">Loading…</p></div>
        <p id="fieldsNote" class="dim" role="status"></p>
        <button type="button" id="reload">Read again</button>
      </fieldset>
      <label for="file">Attachment (optional, up to 256 KB)</label>
      <input id="file" type="file" aria-describedby="fileHint">
      <p id="fileHint" class="dim">The file goes in whole and unchanged. A picture can show private things and hold the place where it was taken. Nothing is attached unless you choose it.</p>
      <button type="button" id="remove" hidden>Remove attachment</button>
      <p id="fileNote" class="bad" role="alert"></p>
      <fieldset>
        <legend>Format</legend>
        <label class="choice"><input type="radio" name="format" id="markdown" checked> Markdown, for reading</label>
        <label class="choice"><input type="radio" name="format" id="json"> JSON, for programs</label>
      </fieldset>
    </form>
    <h3 id="previewTitle">Preview</h3>
    <p class="dim">This is the whole report, exactly as it is copied or saved.</p>
    <pre id="preview" tabindex="0" aria-labelledby="previewTitle"></pre>
    <div class="warning">
      <p><strong>Check before you export.</strong> Once you share the report, you cannot take it back. The filter for diagnostics goes by patterns and can miss something. Your description and attachment are not filtered at all.</p>
      <label class="choice"><input type="checkbox" id="confirm"> I have read the preview, and it holds nothing I want to keep private</label>
    </div>
    <div class="row">
      <button type="button" id="copy" class="main" disabled>Copy</button>
      <button type="button" id="save" class="main" disabled>Save as file</button>
      <span id="note" role="status"></span>
    </div>
  </section>
</main>
</body>
</html>`;

export const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
