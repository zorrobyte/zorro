/** The part of /knowledge with people and groups: whom facts are about, by the labels the owner puts on them. */

export const PEOPLE_HTML = `
  <section aria-labelledby="peopleTitle">
    <h2 id="peopleTitle">People and groups</h2>
    <p class="dim">Only the ones you name yourself, with Label on a fact below. Zorro does not guess them.</p>
    <div id="people" class="row"></div>
    <p id="peopleNote" class="dim"></p>
    <button id="everyone" type="button" hidden>Show all facts</button>
  </section>
`;

// Joined to the script of the page, whose helpers it uses. It must not contain backslashes, backticks or a dollar sign
// before a brace.
export const PEOPLE_SCRIPT = `
  const NEWLINE = String.fromCharCode(10);
  const named = ({ type, name }) => name + (type === "group" ? " (group)" : "");

  /** Lists the facts about one person or group, or all facts again. */
  async function showAbout(label) {
    about = label;
    $("everyone").hidden = !label;
    note("");
    await load();
  }
  $("everyone").onclick = run(() => showAbout());

  /** Never fails: the facts are worth showing without it. */
  async function loadPeople() {
    const mine = ++peopleTicket;
    const found = await call("/knowledge/people").catch(() => undefined);
    if (mine !== peopleTicket) return;
    const all = found ? [
      ...found.people.map((one) => ({ ...one, type: "person" })),
      ...found.groups.map((one) => ({ ...one, type: "group" })),
    ] : [];
    $("people").replaceChildren(...all.map(({ type, name, facts }) => {
      const button = el("button", {
        type: "button", textContent: named({ type, name }) + " · " + facts + (facts === 1 ? " fact" : " facts"),
      });
      button.setAttribute("aria-pressed", String(about?.type === type && about.name === name));
      button.onclick = run(() => showAbout({ type, name }));
      return button;
    }));
    $("peopleNote").textContent = !found ? "People and groups could not be read." : all.length ? "" : "Nobody yet.";
  }

  /** Puts a form for the labels of a fact in its place in the list. */
  function editLabels(fact, item, opener) {
    const field = (type, label) => {
      const given = (fact.about ?? []).filter((one) => one.type === type);
      const node = el("textarea", { value: given.map(({ name }) => name).join(NEWLINE) });
      node.setAttribute("aria-label", label);
      return node;
    };
    const names = (type, node) => node.value.split(NEWLINE).map((name) => name.trim()).filter(Boolean)
      .map((name) => ({ type, name }));
    const people = field("person", "People, one per line"), groups = field("group", "Groups, one per line");
    const cancel = el("button", { type: "button", textContent: "Cancel" });
    const form = el("form", {}, el("p", { textContent: fact.text }),
      el("p", { textContent: "People, one per line", className: "dim" }), people,
      el("p", { textContent: "Groups, one per line", className: "dim" }), groups,
      el("div", { className: "row" }, el("button", { className: "main", textContent: "Save" }), cancel));
    const kept = [...item.childNodes];
    cancel.onclick = () => { item.replaceChildren(...kept); opener.focus(); };
    form.onsubmit = run(async () => {
      note("Saving…");
      await call("/knowledge/label", { id: fact.id, about: [...names("person", people), ...names("group", groups)] });
      await load();
      note("Labels saved.");
    });
    item.replaceChildren(form);
    people.focus();
  }
`;
