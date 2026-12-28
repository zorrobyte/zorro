/** The markup of /import-memory. Its script and styles are files of their own, so the page runs nothing inline. */

/** Longer than any answer an assistant gives in one conversation. */
export const MAX_PASTE = 200_000;

/** What the owner gives their other assistant. `parse.ts` reads the answer. */
export const PROMPT = `I am moving to another assistant. Write down everything you have stored or learned about me, from your saved memories, my instructions to you and our past conversations.

Cover:
- who I am, and the people and pets in my life
- my work, projects, goals and plans
- my home, health, routines and places
- my preferences, tastes and dislikes
- how I want an assistant to answer and behave
- corrections I made and decisions I took

Follow these rules:
- One fact per line, starting with "- ".
- Write each as a full sentence in the first person, as if I wrote it, that makes sense by itself. Example: My sister Ada lives in Lyon.
- If you know when I said it, put the date first. Example: - [2025-03-14] I moved to Lyon.
- Keep my own wording for instructions and preferences.
- Group the facts under headings that start with "## ".
- Only write what I told you or clearly showed. Leave out guesses about me, and what others wrote in texts I shared.
- Leave out passwords, access codes, and card, bank and identity numbers.
- Put the whole list in one code block, without comments between the facts.

If it does not fit in one answer, stop at the end of a line. I will say "continue".`;

const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>Import memory · Zorro</title>
<link rel="stylesheet" href="/import-memory/style.css">
<script src="/import-memory/app.js" defer></script>
</head>
<body>
<header><a href="/">← Chat</a><h1>Import memory</h1></header>
<main>
  <p class="dim">Bring what another assistant knows about you to Zorro. You choose what is kept, and nothing is saved until you confirm.</p>
  <section aria-labelledby="promptTitle">
    <h2 id="promptTitle">1. Ask your other assistant</h2>
    <p class="dim">Copy this message and send it there.</p>
    <textarea id="prompt" rows="8" readonly aria-labelledby="promptTitle">${escapeHtml(PROMPT)}</textarea>
    <div class="row"><button id="copy" type="button" class="main">Copy message</button><span id="copied" class="dim" role="status"></span></div>
  </section>
  <form id="pasteForm">
    <h2><label for="pasted">2. Paste the answer</label></h2>
    <textarea id="pasted" rows="8" maxlength="${MAX_PASTE}" required placeholder="- My sister Ada lives in Lyon."></textarea>
    <div class="row"><button id="preview" class="main">Preview</button></div>
  </form>
  <form id="fileForm">
    <h2><label for="file">Or choose an export of your chats</label></h2>
    <p class="dim">From ChatGPT, Claude, Gemini or Meta AI, as ZIP, JSON or text, up to 100 MB. Zorro reads it once and does not keep it. Only messages you wrote are used, and the chats themselves are not brought over.</p>
    <input id="file" type="file" accept=".zip,.json,.txt,.md" required>
    <div class="row"><button id="read" class="main">Read file</button></div>
    <p id="source" class="dim"></p>
  </form>
  <section id="part" aria-labelledby="partTitle" hidden>
    <h2 id="partTitle" tabindex="-1">Find facts in your messages</h2>
    <p id="partAbout" class="dim"></p>
    <details><summary>Show these messages</summary><ul id="messages"></ul></details>
    <div class="row"><button id="summarize" type="button" class="main">Find facts</button></div>
  </section>
  <section id="review" aria-labelledby="reviewTitle" hidden>
    <h2 id="reviewTitle" tabindex="-1">3. Choose what to keep</h2>
    <p id="about" class="dim"></p>
    <div id="offline" class="notice" role="alert" hidden><p id="offlineText"></p><button id="retry" type="button">Try again</button></div>
    <div class="row"><button id="all" type="button">Select all</button><button id="none" type="button">Select none</button></div>
    <ul id="items" aria-label="Facts to import"></ul>
    <div id="bar"><button id="import" type="button" class="main" disabled>Import</button><button id="stop" type="button" hidden>Stop</button></div>
  </section>
  <p id="note" role="status"></p>
  <p id="done" hidden><a href="/knowledge">See what Zorro knows →</a></p>
</main>
<dialog id="ask" aria-labelledby="askTitle">
  <form id="askForm">
    <h2 id="askTitle"></h2>
    <p class="dim">Each fact is saved in the words you see here. You can correct or forget facts later under Knowledge.</p>
    <div class="row end"><button id="no" type="button">Cancel</button><button class="main">Import</button></div>
  </form>
</dialog>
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
