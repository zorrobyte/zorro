/** The page at /help. It only ever reads: the report stays in this page until the owner copies or saves it. */
import { buildReport, readAttachment, toJson, toMarkdown } from "./report.js";

const $ = (id) => document.getElementById(id);

// ---- The guide ----

/** Links to pages that nothing serves here become plain text. A server that is away says nothing about them. */
async function checkLinks() {
  const links = [...document.querySelectorAll("a[data-page]")];
  const paths = [...new Set(links.map((link) => link.getAttribute("href")))];
  await Promise.all(
    paths.map(async (path) => {
      const response = await fetch(path, { method: "HEAD" }).catch(() => undefined);
      if (response?.status !== 404) return;
      for (const link of links)
        if (link.getAttribute("href") === path) link.replaceWith(`${link.textContent} (off here)`);
    }),
  );
}

// ---- The report ----

/** What can be ticked, as the server gave it. */
let fields = [];
let attachment;
/** The report as text. The preview, the copy and the file are all exactly this. */
let output = "";
/** Counts the chosen files, so that a slow one cannot replace a later choice. */
let choice = 0;
let reading = false;

const ticked = () => new Set([...$("fields").querySelectorAll("input:checked")].map(({ value }) => value));

function lock() {
  const locked = reading || !$("confirm").checked;
  $("copy").disabled = locked;
  $("save").disabled = locked;
}

/** After every change. The owner has to confirm again, because the text is no longer the one they read. */
function refresh() {
  const chosen = ticked();
  const report = buildReport({
    kind: $("kind").value,
    description: $("description").value,
    fields: fields.filter(({ id }) => chosen.has(id)),
    attachment,
  });
  output = $("json").checked ? toJson(report) : toMarkdown(report);
  $("preview").textContent = output;
  $("confirm").checked = false;
  $("confirm").disabled = reading;
  $("note").textContent = "";
  $("remove").hidden = !attachment;
  lock();
}

function drawFields(chosen) {
  $("fields").replaceChildren(
    ...fields.map(({ id, label, value }) => {
      const row = document.createElement("label");
      const box = document.createElement("input");
      const text = document.createElement("span");
      const name = document.createElement("strong");
      row.className = "choice";
      box.type = "checkbox";
      box.value = id;
      box.checked = chosen.has(id);
      name.textContent = `${label}: `;
      text.append(name, value);
      row.append(box, text);
      return row;
    }),
  );
}

async function load() {
  $("reload").disabled = true;
  try {
    const response = await fetch("/help/data");
    if (!response.ok) throw new Error();
    const answer = await response.json();
    fields = answer.fields;
    drawFields(ticked());
    $("fieldsNote").textContent = answer.note ?? "";
    refresh();
  } catch {
    if (!fields.length) $("fields").replaceChildren();
    $("fieldsNote").textContent =
      "Couldn’t read the state of Zorro. You can still make a report, or try again.";
  } finally {
    $("reload").disabled = false;
  }
}

async function attach() {
  const own = ++choice;
  const file = $("file").files[0];
  attachment = undefined;
  reading = !!file;
  $("fileNote").textContent = "";
  refresh();
  if (!file) return;
  let read;
  let problem = "";
  try {
    read = await readAttachment(file);
  } catch (error) {
    problem = error instanceof RangeError ? error.message : "This file could not be read.";
  }
  if (own !== choice) return;
  attachment = read;
  reading = false;
  if (problem) $("file").value = "";
  $("fileNote").textContent = problem;
  refresh();
}

async function copy() {
  try {
    await navigator.clipboard.writeText(output);
    $("note").textContent = "Copied. Nothing was sent.";
  } catch {
    // Browsers only offer the clipboard on secure pages.
    getSelection().selectAllChildren($("preview"));
    $("note").textContent = "Couldn’t copy. The report is selected, so you can copy it yourself.";
  }
}

function save() {
  const [name, type] = $("json").checked
    ? ["zorro-report.json", "application/json"]
    : ["zorro-report.md", "text/markdown"];
  const url = URL.createObjectURL(new Blob([output], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // Not at once: some browsers start to read it later.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  $("note").textContent = `Saving ${name}. Nothing was sent.`;
}

$("form").addEventListener("submit", (event) => event.preventDefault());
$("form").addEventListener("input", (event) => {
  if (event.target !== $("file")) refresh();
});
$("file").addEventListener("change", attach);
$("remove").addEventListener("click", () => {
  $("file").value = "";
  attach();
});
$("confirm").addEventListener("change", lock);
$("reload").addEventListener("click", load);
$("copy").addEventListener("click", copy);
$("save").addEventListener("click", save);

// A browser can bring back a form after a reload, but not the file that was read.
$("file").value = "";
refresh();
load();
checkLinks();
