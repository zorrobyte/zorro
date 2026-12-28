/** The page at /clips: choose images in order, ask for a clip, and follow, cancel or restart what was asked for. */
{
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };
  const { images: maxImages, total: maxTotal, audio } = $("form").dataset;
  const AUDIO = audio.split(" ");
  // A PNG that Zorro drew has no extension of its own.
  const PICTURES = [undefined, "png", "jpg", "webp"];
  const STATUS = {
    waiting: "Waiting for its turn.",
    making: "Being made…",
    cancelling: "Being cancelled. If it is already being saved, it can still arrive.",
    done: "Made, and kept in the library.",
    failed: "Not made.",
    cancelled: "Cancelled.",
  };
  const OPEN = ["waiting", "making", "cancelling"];

  /** Library images by id, and what is in the clip so far, in order. */
  let known = new Map();
  let picked = [];
  /** Names this draft, so that sending it again after a lost answer finds the same clip. */
  let requestId;
  let timer;
  let turn = 0;

  const note = (text, bad = false) => {
    $("note").textContent = text;
    $("note").className = bad ? "bad" : "dim";
  };
  async function call(path, body) {
    let response;
    try {
      response = await fetch(
        path,
        body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      );
    } catch {
      throw new Error("Couldn’t reach Zorro. Try again.");
    }
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(answer.error || "Something went wrong.");
    return answer;
  }
  /** With the button off while it runs. */
  const run = async (button, task) => {
    button.disabled = true;
    try {
      await task();
    } catch (error) {
      note(error.message, true);
    }
    button.disabled = false;
  };
  const changed = () => {
    requestId = undefined;
  };
  const nameOf = (id) => known.get(id)?.title ?? "An image that is no longer in the library";
  const thumbnail = (id) => {
    const item = known.get(id);
    const src = item ? `/library/view?id=${item.id}&version=${item.version}` : "";
    return el("img", { alt: "", loading: "lazy", ...(src ? { src } : {}) });
  };

  function drawCount() {
    const total = picked.reduce((sum, { seconds }) => sum + (Number(seconds) || 0), 0);
    const tooLong = total > Number(maxTotal);
    $("count").textContent = picked.length
      ? `${picked.length} of at most ${maxImages} images, ${Number(total.toFixed(1))} seconds${tooLong ? `. At most ${maxTotal} seconds fit.` : ""}`
      : "Choose images above, in the order they should appear.";
    $("make").disabled = !picked.length || tooLong;
  }
  function drawPicked() {
    const move = (index, by) => {
      const [card] = picked.splice(index, 1);
      picked.splice(index + by, 0, card);
      changed();
      drawPicked();
    };
    const button = (text, label, disabled, onclick) =>
      el("button", { type: "button", textContent: text, ariaLabel: label, disabled, onclick });
    $("picked").replaceChildren(
      ...picked.map((card, index) => {
        const name = nameOf(card.image);
        const seconds = el("input", {
          type: "number",
          min: $("seconds").min,
          max: $("seconds").max,
          step: "any",
          required: true,
          value: card.seconds,
          ariaLabel: `Seconds for ${name}`,
        });
        seconds.oninput = () => {
          card.seconds = seconds.value;
          changed();
          drawCount();
        };
        return el(
          "li",
          {},
          thumbnail(card.image),
          el("span", { className: "grow", textContent: `${index + 1}. ${name}` }),
          seconds,
          button("↑", `Move ${name} up`, index === 0, () => move(index, -1)),
          button("↓", `Move ${name} down`, index === picked.length - 1, () => move(index, 1)),
          button("✕", `Take ${name} out`, false, () => {
            picked.splice(index, 1);
            changed();
            drawPicked();
          }),
        );
      }),
    );
    drawCount();
  }

  async function loadLibrary() {
    const { items } = await call("/library");
    const images = items.filter(({ type, ext }) => type === "image" && PICTURES.includes(ext));
    known = new Map(images.map((item) => [item.id, item]));
    $("none").hidden = images.length > 0;
    $("images").replaceChildren(
      ...images.map(({ id, title }) =>
        el(
          "li",
          {},
          el(
            "button",
            {
              type: "button",
              title,
              ariaLabel: `Add ${title}`,
              onclick: () => {
                if (picked.length >= Number(maxImages)) return note(`At most ${maxImages} images fit in a clip.`, true);
                picked.push({ image: id, seconds: $("seconds").value || "3" });
                changed();
                drawPicked();
              },
            },
            thumbnail(id),
          ),
        ),
      ),
    );
    const chosen = $("narration").value;
    $("narration").replaceChildren(
      el("option", { value: "", textContent: "None" }),
      ...items
        .filter(({ type, ext }) => type === "file" && AUDIO.includes(ext))
        .map(({ id, title }) => el("option", { value: id, textContent: title })),
    );
    $("narration").value = chosen;
    if ($("narration").selectedIndex < 0) $("narration").value = "";
    drawPicked();
  }

  /** Puts a request back into the form, to change it and make another clip. */
  function reuse(clip) {
    picked = clip.images.map((image, index) => ({ image, seconds: String(clip.seconds[index]) }));
    for (const name of ["style", "shape", "fit", "title"]) $(name).value = clip[name];
    $("narration").value = clip.narration ?? "";
    const lost = $("narration").selectedIndex < 0;
    if (lost) $("narration").value = "";
    changed();
    drawPicked();
    note(lost ? "Its narration is no longer in the library." : "Change what you like, then make it as a new clip.");
    $("form").scrollIntoView();
  }

  function drawJobs(clips) {
    $("noJobs").hidden = clips.length > 0;
    $("jobs").replaceChildren(
      ...clips.map((clip) => {
        const act = (text, path) => {
          const button = el("button", { type: "button", textContent: text });
          button.onclick = () =>
            run(button, async () => {
              await call(path, { id: clip.id });
              await refresh();
            });
          return button;
        };
        const text = el(
          "div",
          { className: "grow" },
          el("strong", { textContent: clip.title }),
          el("p", {
            className: clip.status === "failed" ? "bad" : "dim",
            textContent: [STATUS[clip.status] ?? clip.status, clip.error].filter(Boolean).join(" "),
          }),
          el("p", {
            className: "dim",
            textContent: `${clip.images.length} images, ${Number(clip.length.toFixed(1))} seconds, ${new Date(clip.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`,
          }),
        );
        const actions = [];
        if (clip.result) actions.push(el("a", { href: clip.result.href, textContent: "Open" }));
        if (clip.status === "waiting" || clip.status === "making") actions.push(act("Cancel", "/clips/cancel"));
        if (clip.status === "failed" || clip.status === "cancelled")
          actions.push(act("Restart", "/clips/restart"));
        actions.push(el("button", { type: "button", textContent: "Change", onclick: () => reuse(clip) }));
        return el("li", {}, text, ...actions);
      }),
    );
  }

  let drawn = "";
  async function refresh() {
    clearTimeout(timer);
    const mine = ++turn;
    let again = false;
    try {
      const { enabled, problem = "", clips } = await call("/clips/jobs");
      if (mine !== turn) return;
      $("problem").hidden = enabled;
      $("problem").textContent = problem;
      $("fields").disabled = !enabled;
      // Drawing again would take the focus away.
      const next = JSON.stringify(clips);
      if (next !== drawn) drawJobs(clips);
      drawn = next;
      again = clips.some(({ status }) => OPEN.includes(status));
    } catch (error) {
      if (mine !== turn) return;
      note(error.message, true);
      again = true;
    }
    if (again && document.visibilityState !== "hidden") timer = setTimeout(refresh, 2_000);
  }

  $("allSeconds").onclick = () => {
    if (!$("seconds").reportValidity()) return;
    for (const card of picked) card.seconds = $("seconds").value;
    changed();
    drawPicked();
  };
  for (const name of ["style", "shape", "fit", "narration", "title"]) $(name).addEventListener("input", changed);
  $("form").onsubmit = (event) => {
    event.preventDefault();
    const narration = $("narration").value;
    const title = $("title").value.trim();
    // Works without HTTPS too, unlike crypto.randomUUID.
    requestId ??= `clips:${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    const body = {
      images: picked.map(({ image }) => image),
      seconds: picked.map(({ seconds }) => Number(seconds)),
      style: $("style").value,
      shape: $("shape").value,
      fit: $("fit").value,
      requestId,
      ...(title ? { title } : {}),
      ...(narration ? { narration } : {}),
    };
    run($("make"), async () => {
      await call("/clips", body);
      changed();
      note("Asked for. It appears below, and in the library once it is made.");
      await refresh();
    }).then(drawCount);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") refresh();
  });

  drawPicked();
  refresh();
  loadLibrary().catch((error) => note(`The library could not be read. ${error.message}`, true));
}
