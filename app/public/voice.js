/**
 * Voice and notifications for the chat page: dictation, hands-free conversation, and alerts for hidden tabs.
 *
 * Speech goes one of two ways. With the owner's own speech service, `window.zorroSpeech` in call.js does the listening
 * and speaking, and it is the default once the server has one. Otherwise the browser does, and two of its features use
 * the network: speech recognition and "online" voices (never picked automatically). Either way the microphone is asked
 * about before its first use, and a failure never switches from one way to the other. See docs/voice.md.
 *
 * The microphone and the speaker are never on together, so Zorro cannot hear itself.
 *
 * All of it belongs to the open chat and ends when another one opens. Like nav.js, this uses names that page.html
 * declares: `thread`, `drafts` and `keepDraft`.
 */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const form = $("form"), text = $("text"), go = $("go"), log = $("log");
  if (!form || !text || !go || !log || $("voice")) return;

  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  const synth = "SpeechSynthesisUtterance" in window ? window.speechSynthesis : undefined;
  const lang = navigator.language || "en-US";
  const android = /android/i.test(navigator.userAgent);
  const SILENCE = 1500; // a pause this long ends what you are saying
  const TAIL = 400; // the speaker gets this long to fall silent before the microphone opens
  const QUIET = 5 * 60e3; // live mode ends itself after this long without speech
  // With the owner's own service, how long a pause ends the speech and how long to wait for any, in milliseconds.
  const DICTATING = { silence: 3000, patience: 15e3 }, TALKING = { silence: SILENCE, patience: 60e3 };
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));

  const memory = new Map();
  const store = {
    get(key) {
      try {
        return localStorage.getItem(`zorro.voice.${key}`) ?? memory.get(key) ?? "";
      } catch {
        return memory.get(key) ?? "";
      }
    },
    set(key, value) {
      memory.set(key, value);
      try {
        localStorage.setItem(`zorro.voice.${key}`, value);
      } catch {
        // Storage is blocked: the choice lasts until the page closes.
      }
    },
  };

  // ---- Interface ----

  const icon = (path) =>
    `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  const MIC = icon('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>');
  const STOP = icon('<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor"/>');
  const MORE = icon('<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.5"/><circle cx="8" cy="17" r="2.5"/>');

  const style = document.createElement("style");
  style.textContent = `
    #voice { max-width: 732px; width: 100%; margin: 0 auto; padding: 0 16px; font-size: 14px; }
    #voice [hidden], #voice-mic[hidden] { display: none; }
    #voice .v-row { display: flex; align-items: center; gap: 8px; min-height: 40px; }
    #voice .v-said { flex: 1; min-width: 0; display: flex; gap: 8px; color: var(--dim); }
    #voice-status.bad { color: var(--go); }
    #voice-heard { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
      direction: rtl; text-align: left; color: var(--fg); }
    #voice-heard bdi { unicode-bidi: isolate; }
    #voice button, #voice-mic { display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      color: var(--fg); background: transparent; border: 1px solid var(--line); }
    #voice button { min-height: 40px; min-width: 40px; padding: 0 12px; border-radius: 12px; font-size: 14px;
      align-self: center; white-space: nowrap; }
    #voice #voice-more { padding: 0; }
    #voice-mic { width: 44px; padding: 0; flex: none; }
    #voice button.on, #voice-mic.on, #voice button.main { color: var(--bg); background: var(--go); border-color: var(--go); }
    #voice button:disabled, #voice-mic[aria-disabled=true], #voice-live[aria-disabled=true] { opacity: .5; }
    #voice select:focus-visible, #voice input:focus-visible { outline: 2px solid var(--go); outline-offset: 1px; }
    #voice-ask, #voice-panel { border: 1px solid var(--line); border-radius: 14px; padding: 12px 14px; margin: 4px 0 8px;
      max-height: 45dvh; overflow-y: auto; }
    #voice p { margin: 0 0 10px; } #voice p:empty { display: none; }
    #voice .v-line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }
    #voice .v-line:last-child { margin-bottom: 0; }
    #voice .v-line > label:first-child { min-width: 48px; }
    #voice select { flex: 1; min-width: 0; max-width: 100%; min-height: 40px; font: inherit; font-size: 16px;
      color: inherit; background: var(--bg); border: 1px solid var(--line); border-radius: 10px; padding: 0 8px; }
    #voice input[type=range] { flex: 1; min-width: 100px; accent-color: var(--go); }
    #voice input[type=checkbox] { width: 20px; height: 20px; flex: none; margin: 0; accent-color: var(--go); }
    #voice .v-check { display: flex; align-items: center; gap: 10px; min-height: 40px; }
    @media (prefers-reduced-motion: no-preference) {
      #voice[data-mic=open] #voice-live.on, #voice-mic.on { animation: v-pulse 1.6s ease-in-out infinite; }
      @keyframes v-pulse { 50% { box-shadow: 0 0 0 5px color-mix(in srgb, var(--go) 25%, transparent); } }
    }`;
  document.head.append(style);

  const bar = document.createElement("section");
  bar.id = "voice";
  bar.setAttribute("aria-label", "Voice");
  bar.innerHTML = `
    <div id="voice-ask" role="group" aria-labelledby="voice-ask-text" hidden>
      <p id="voice-ask-text"></p>
      <div class="v-line"><button type="button" class="main" id="voice-yes">Use microphone</button>
        <button type="button" id="voice-no">Not now</button></div>
    </div>
    <div id="voice-panel" role="group" aria-label="Voice and notification settings" hidden>
      <p id="voice-hint" role="status"></p>
      <div class="v-line" id="voice-engine-line" hidden><label for="voice-engine">Speech</label><select id="voice-engine"></select></div>
      <div class="v-line" id="voice-input-line" hidden><label for="voice-input">Microphone</label><select id="voice-input"></select></div>
      <div class="v-line" data-needs="speech"><label for="voice-pick">Voice</label><select id="voice-pick"></select></div>
      <div class="v-line" data-needs="speech"><label for="voice-rate">Speed</label>
        <input type="range" id="voice-rate" min="0.7" max="1.6" step="0.1"><output id="voice-rate-out" for="voice-rate"></output>
        <button type="button" id="voice-test">Preview</button></div>
      <label class="v-check"><input type="checkbox" id="voice-notify">
        <span>Notify me about new messages while this tab is hidden</span></label>
    </div>
    <div class="v-row">
      <div class="v-said"><span id="voice-status" role="status"></span><span id="voice-heard" aria-hidden="true"></span></div>
      <button type="button" id="voice-skip" hidden>Talk now</button>
      <button type="button" id="voice-live"></button>
      <button type="button" id="voice-more" aria-label="Voice and notification settings" aria-expanded="false"
        aria-controls="voice-panel">${MORE}</button>
    </div>`;
  form.before(bar);

  const micButton = document.createElement("button");
  micButton.type = "button";
  micButton.id = "voice-mic";
  go.before(micButton);

  const status = $("voice-status"), heardLine = $("voice-heard"), liveButton = $("voice-live"), skip = $("voice-skip");
  const more = $("voice-more"), panel = $("voice-panel"), hintLine = $("voice-hint"), ask = $("voice-ask");
  const pick = $("voice-pick"), rate = $("voice-rate"), notifyBox = $("voice-notify"), test = $("voice-test");
  const enginePick = $("voice-engine"), input = $("voice-input");

  let dictation; // { before, after, original, stopping, waiting, timer }
  let live; // { phase, heard, hearing, listening, sending, awaiting, barge, fails, lastActive, timer, wait }
  let visits = 0; // counts the chats opened, so that what was started in one does not go on in the next
  let unsent = ""; // what live mode heard and is waiting to send
  // What to listen and speak with, as zorroSpeech.engine() tells it.
  let engine = { kind: "browser", offered: false, problem: "" };
  const local = () => engine.kind === "local";
  const canSpeak = () => !!synth || local();

  function say(message, bad = false) {
    // A screen reader announcing this into an open microphone would be taken for speech.
    status.setAttribute("aria-live", live || dictation ? "off" : "polite");
    status.className = bad ? "bad" : "";
    status.textContent = message;
  }
  function showHeard(words) {
    const line = document.createElement("bdi");
    line.textContent = words;
    heardLine.replaceChildren(line);
  }
  function paint() {
    const label = dictation ? "Stop dictation" : "Dictate a message";
    micButton.innerHTML = dictation ? STOP : MIC;
    micButton.setAttribute("aria-label", label);
    micButton.title = label;
    micButton.classList.toggle("on", !!dictation);
    micButton.hidden = !!live;
    liveButton.textContent = live ? "End live" : "Live";
    liveButton.setAttribute("aria-label", live ? "End live voice conversation" : "Live voice conversation");
    liveButton.classList.toggle("on", !!live);
    bar.dataset.mic = live?.phase === "listening" ? "open" : "";
    skip.hidden = !live || (live.phase !== "speaking" && live.phase !== "thinking");
    test.disabled = !!live || !!dictation;
  }
  function togglePanel(open) {
    panel.hidden = !open;
    more.setAttribute("aria-expanded", String(open));
    if (!open) return;
    notifyBox.checked = notifying();
    // What is under way keeps the speech it started with.
    if (live || dictation) void fillPanel();
    else void checkEngine().then(fillPanel);
  }
  function hint(message) {
    if (panel.hidden && message) togglePanel(true);
    hintLine.textContent = message;
  }

  function setText(value, caret) {
    text.value = value;
    if (caret !== undefined && document.activeElement === text) text.setSelectionRange(caret, caret);
    text.dispatchEvent(new Event("input", { bubbles: true })); // lets the page update its Send/Stop button
  }

  // A soft tone marks whose turn it is, for when nobody is looking at the screen.
  let audio;
  function wakeAudio() {
    try {
      audio ??= new AudioContext();
      void audio.resume().catch(() => {});
    } catch {
      // No tones here.
    }
    if (!synth) return;
    // Mobile browsers only let a page speak later if it first spoke during a tap.
    const silent = new SpeechSynthesisUtterance(" ");
    silent.volume = 0;
    synth.speak(silent);
  }
  function tone(frequency) {
    if (audio?.state !== "running") return;
    const wave = audio.createOscillator(), gain = audio.createGain(), at = audio.currentTime;
    wave.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.06, at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.13);
    wave.connect(gain).connect(audio.destination);
    wave.start(at);
    wave.stop(at + 0.15);
  }

  // ---- Which speech to use ----

  let checks = 0;
  /** Finds out what to listen and speak with now, and shows it. */
  async function checkEngine() {
    const check = ++checks, client = window.zorroSpeech;
    const found = client
      ? await client.engine()
      : store.get("engine") === "local"
        ? { kind: "local", offered: false, problem: "This server has no client for your own speech service." }
        : { kind: "browser", offered: false, problem: "" };
    if (check === checks && !live && !dictation) {
      engine = found;
      paintEngine();
    }
    return engine;
  }
  function paintEngine() {
    $("voice-engine-line").hidden = !engine.offered;
    $("voice-input-line").hidden = !local();
    for (const line of panel.querySelectorAll("[data-needs=speech]")) line.hidden = !canSpeak();
    const usable = engine.kind !== "browser" || !!Recognition;
    for (const button of [micButton, liveButton]) button.setAttribute("aria-disabled", String(!usable));
  }
  async function fillPanel() {
    const client = window.zorroSpeech;
    if (client) {
      enginePick.replaceChildren(...client.choices.map(([value, name]) => new Option(name, value)));
      enginePick.value = client.choice();
    }
    await Promise.all([fillVoices(), fillMicrophones()]);
  }
  async function fillMicrophones() {
    const client = window.zorroSpeech;
    if (!client || !local()) return;
    const found = await client.microphones(), chosen = client.microphone();
    // One that is unplugged stays chosen: another is never used in its place without a word.
    if (chosen && !found.some(([id]) => id === chosen)) found.push([chosen, "Chosen microphone, not connected"]);
    input.replaceChildren(...[["", "Browser default"], ...found].map(([id, name]) => new Option(name, id)));
    input.value = chosen;
  }

  // ---- Microphone ----

  const unspaced = /^(zh|yue|ja|th|lo|km|my)\b/i.test(lang);
  const join = (a, b) =>
    !a || !b || unspaced || /\s$/.test(a) || /^[\s.,!?;:]/.test(b) ? a + b : `${a} ${b}`;
  const transcript = (results) =>
    Array.from(results, (result) => result[0]?.transcript ?? "").reduce(join, "").trim();

  const problems = {
    "not-allowed": "Microphone blocked. Allow it in this site’s browser settings.",
    "service-not-allowed": "This browser has speech recognition turned off.",
    "audio-capture": "No microphone found.",
    network: "The browser’s speech service can’t be reached.",
    "language-not-supported": `Speech recognition doesn’t support ${lang} here.`,
    "start-failed": "Couldn’t start speech recognition.",
  };

  // Some browsers can recognize speech without sending audio anywhere. Use that when it is already installed.
  let onDevice = false;
  const probed = (async () => {
    try {
      if (!Recognition?.available || !("processLocally" in Recognition.prototype)) return;
      const answer = await Promise.race([Recognition.available({ langs: [lang], processLocally: true }), pause(1500)]);
      onDevice = answer === "available";
    } catch {
      // Treat it as an online service.
    }
  })();

  let mic, opening;
  let released = Promise.resolve();
  /** Closes the microphone at once; anything it still reports is ignored. */
  function release() {
    opening = undefined;
    const held = mic;
    if (!held) return;
    mic = undefined;
    if (held.local) return held.local.abort();
    released = new Promise((done) => {
      held.released = done;
      setTimeout(done, 1000);
    });
    try {
      held.recognition.abort();
    } catch {
      held.released();
    }
  }
  /** The owner's own service records one stretch of speech at a time and gives all of its words at once. */
  function listenLocally(limits, on) {
    const held = {};
    mic = held;
    const current = (action) => (value) => { if (mic === held) action?.(value); };
    held.local = window.zorroSpeech.listen({ device: window.zorroSpeech.microphone(), ...limits }, {
      start: current(on.start),
      speech: current(on.speech),
      busy: current(on.busy),
      words: current(on.words),
      end: current((message) => {
        mic = undefined;
        on.end("", message);
      }),
    });
  }
  async function listen(limits, on) {
    release();
    if (local()) return listenLocally(limits, on);
    const mine = {};
    opening = mine;
    await Promise.all([released, probed]);
    if (opening !== mine) return;
    opening = undefined;
    const recognition = new Recognition();
    const held = { recognition };
    mic = held;
    let problem = "";
    recognition.lang = lang;
    recognition.interimResults = true;
    recognition.continuous = !android; // Android repeats earlier phrases in continuous mode
    if (onDevice) recognition.processLocally = true;
    recognition.onstart = () => mic === held && on.start?.();
    recognition.onresult = (event) => mic === held && on.words(transcript(event.results));
    recognition.onerror = (event) => { problem = event.error; };
    recognition.onend = () => {
      held.released?.();
      if (mic !== held) return;
      mic = undefined;
      on.end(problem);
    };
    try {
      recognition.start();
    } catch {
      mic = undefined;
      on.end("start-failed");
    }
  }

  let afterConsent; // { action, key, value }: what to do and to remember once you agree
  /** Each kind of speech is agreed to on its own, because your voice goes somewhere else. */
  function withConsent(action) {
    const consent = store.get("consent");
    if (local() ? store.get("localConsent") === "yes" : consent === "online" || (consent === "device" && onDevice))
      return action();
    afterConsent = local()
      ? { action, key: "localConsent", value: "yes" }
      : { action, key: "consent", value: onDevice ? "device" : "online" };
    $("voice-ask-text").textContent = `${
      local()
        ? "Zorro passes what you say to your own speech service, which turns it into text. The recording is not kept."
        : onDevice
          ? "Your browser will turn speech into text on this device. Zorro only receives the text."
          : "Your browser’s speech service turns speech into text, and may send the audio to the browser’s maker. Zorro only receives the text."
    } The microphone is on only while it is marked here.`;
    ask.hidden = false;
    $("voice-yes").focus();
  }
  /** Everything that uses the microphone starts here, from a tap. */
  async function begin(action) {
    const visit = visits;
    window.zorroSpeech?.unlock();
    const { kind, problem } = await checkEngine();
    await probed;
    if (visit !== visits) return; // the tap was meant for a chat that is no longer open
    if (problem) return say(problem, true);
    if (kind === "browser" && !Recognition) return unsupported();
    return withConsent(action);
  }
  function closeAsk() {
    ask.hidden = true;
    afterConsent = undefined;
  }
  $("voice-yes").onclick = () => {
    const agreed = afterConsent;
    closeAsk();
    if (!agreed) return;
    store.set(agreed.key, agreed.value);
    wakeAudio();
    window.zorroSpeech?.unlock();
    agreed.action();
  };
  $("voice-no").onclick = () => {
    closeAsk();
    text.focus();
  };

  const unsupported = () => say("This browser has no speech recognition. Your keyboard’s dictation key may work.", true);

  // One tab at a time, or one tab's speaker would talk into another's microphone.
  const tabs = "BroadcastChannel" in window ? new BroadcastChannel("zorro-voice") : undefined;
  if (tabs)
    tabs.onmessage = () => {
      if (dictation) finishDictation("Voice moved to another tab.");
      if (live) endLive("Voice moved to another tab.");
    };

  // ---- Dictation: speech goes into the message box for you to check and send ----

  function startDictation() {
    if (dictation || live) return;
    hushSpeech();
    tabs?.postMessage("taken");
    const start = text.selectionStart ?? text.value.length, end = text.selectionEnd ?? start;
    const mine = { before: text.value.slice(0, start), after: text.value.slice(end), original: text.value };
    dictation = mine;
    paint();
    say("Starting microphone…");
    void listen(DICTATING, {
      start: () => say("Dictating. Press Esc to cancel."),
      busy() {
        mine.stopping = mine.waiting = true;
        say("Turning speech into text…");
      },
      words(words) {
        if (!words) return;
        const spoken = join(mine.before, words);
        setText(join(spoken, mine.after), spoken.length);
        text.scrollTop = text.scrollHeight;
        mine.heard = true;
      },
      end(problem, told) {
        const message = told || problems[problem];
        finishDictation(message ?? (mine.heard ? "" : "Didn’t hear anything."), !!message);
      },
    });
  }
  function stopDictation() {
    const mine = dictation;
    if (mine?.waiting) return cancelDictation(); // a second press gives up on the words
    if (!mine || mine.stopping) return;
    if (!mic) return finishDictation("");
    if (mic.local) return mic.local.stop();
    mine.stopping = true;
    say("Finishing…");
    mic.recognition.stop(); // unlike abort(), this still delivers the last words
    mine.timer = setTimeout(() => dictation === mine && finishDictation(""), 2000);
  }
  function finishDictation(message, bad) {
    const mine = dictation;
    if (!mine) return;
    clearTimeout(mine.timer);
    dictation = undefined;
    release();
    paint();
    say(message, bad);
    if (mine.heard && !document.hidden && matchMedia("(pointer: fine)").matches) text.focus();
  }
  function cancelDictation() {
    const { original } = dictation;
    finishDictation("Dictation cancelled.");
    setText(original, original.length);
  }
  micButton.onclick = () => {
    if (dictation) return stopDictation();
    void begin(startDictation);
  };
  // Typing or sending ends dictation, so late results can't overwrite an edit or refill a sent message.
  text.addEventListener("input", (event) => { if (event.isTrusted && dictation) finishDictation(""); });
  form.addEventListener("submit", () => { if (dictation) finishDictation(""); }, true);

  // ---- Speaking ----

  const queue = [];
  let speaking; // the utterance or sound under way, or the short silence after it
  const segmenter = "Segmenter" in Intl ? new Intl.Segmenter(lang, { granularity: "sentence" }) : undefined;

  /** Markdown as you would read it out. */
  const plain = (source) =>
    source
      .replace(/```[\s\S]*?(?:```|$)/g, "\nThe code is in the chat.\n")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/\S+/g, "link")
      .replace(/^\s*(?:#+|[-*+]|>)\s+/gm, "")
      .replace(/\*\*|__|~~/g, "")
      .replace(/(^|\s)[*_]([^*_\n]+)[*_]/g, "$1$2")
      .replace(/[|\t ]+/g, " ")
      .trim();

  /** Short pieces: browsers cut off long utterances, and a short one stops sooner. */
  function pieces(source) {
    const out = [];
    let current = "";
    const flush = () => {
      out.push(current.trim());
      current = "";
    };
    for (const line of source.split(/\n+/)) {
      const sentences = segmenter
        ? Array.from(segmenter.segment(line), (part) => part.segment)
        : (line.match(/.+?(?:[.!?。！？]+\s+|$)/g) ?? []);
      for (let sentence of sentences) {
        while (sentence.length > 220) {
          flush();
          const space = sentence.lastIndexOf(" ", 220);
          const cut = space > 60 ? space : 220;
          out.push(sentence.slice(0, cut).trim());
          sentence = sentence.slice(cut);
        }
        if (current.length + sentence.length > 220) flush();
        current += sentence;
      }
      flush();
    }
    return out.filter((piece) => /[\p{L}\p{N}]/u.test(piece));
  }

  const language = (tag) => tag.toLowerCase().split(/[-_]/)[0];
  const sameTag = (a, b) => a.replace("_", "-").toLowerCase() === b.replace("_", "-").toLowerCase();
  /** null means the system's own default; undefined means only online voices fit, which is yours to choose. */
  function chooseVoice() {
    const voices = synth.getVoices();
    if (!voices.length) return null;
    const chosen = voices.find((voice) => voice.voiceURI === store.get("voice"));
    if (chosen) return chosen;
    const local = voices.filter((voice) => voice.localService && language(voice.lang) === language(lang));
    return (
      local.find((voice) => voice.default) ?? local.find((voice) => sameTag(voice.lang, lang)) ?? local[0]
    );
  }
  async function fillVoices() {
    if (local()) {
      const client = window.zorroSpeech;
      if (!client) return;
      const { voices, problem } = await client.voices();
      if (!local()) return;
      pick.replaceChildren(
        new Option("Automatic", ""),
        ...voices.map(({ id, name, lang: tag }) => new Option(tag ? `${name} (${tag})` : name, id)),
      );
      if (problem) hintLine.textContent = problem;
      // A voice the service no longer has would make every reply fail.
      else if (!voices.some(({ id }) => id === client.voice())) client.setVoice("");
      pick.value = client.voice();
      return;
    }
    if (!synth) return;
    const voices = synth.getVoices();
    const mine = new Set([lang, ...(navigator.languages ?? [])].map(language));
    const groups = { "On this device": [], "On this device, other languages": [], "Online: replies are sent to the voice’s provider": [] };
    const [near, far, online] = Object.values(groups);
    for (const voice of voices) (!voice.localService ? online : mine.has(language(voice.lang)) ? near : far).push(voice);
    pick.replaceChildren(new Option("Automatic, on this device", ""));
    for (const [label, members] of Object.entries(groups)) {
      if (!members.length) continue;
      const group = document.createElement("optgroup");
      group.label = label;
      group.append(...members.map((voice) => new Option(`${voice.name} (${voice.lang})`, voice.voiceURI)));
      pick.append(group);
    }
    const wanted = store.get("voice");
    pick.value = voices.some((voice) => voice.voiceURI === wanted) ? wanted : "";
  }

  const speed = () => Number(store.get("rate")) || 1;
  function speakNext() {
    const words = queue.shift();
    if (!words) return settle();
    if (local()) {
      const turn = {};
      speaking = turn;
      turn.sound = window.zorroSpeech.speak(words, (problem) => {
        if (speaking !== turn) return;
        if (problem) {
          queue.length = 0;
          hint(problem);
        }
        speakNext();
      });
      return;
    }
    const voice = chooseVoice();
    if (voice === undefined) {
      queue.length = 0;
      hint(`No ${lang} voice on this device. Pick a voice to hear replies.`);
      return settle();
    }
    const utterance = new SpeechSynthesisUtterance(words);
    if (voice) utterance.voice = voice;
    utterance.lang = voice?.lang ?? lang;
    utterance.rate = speed();
    const turn = { utterance }; // holding the utterance keeps browsers from dropping its events
    speaking = turn;
    const next = () => {
      if (speaking !== turn) return;
      clearTimeout(turn.timer);
      speakNext();
    };
    const giveUp = () => {
      if (speaking !== turn) return;
      queue.length = 0;
      synth.cancel();
      hint("The browser didn’t play speech. Try Preview, or another voice.");
      next();
    };
    // Browsers sometimes never report the end, which would leave the conversation stuck.
    turn.timer = setTimeout(giveUp, 8000);
    utterance.onstart = () => {
      if (speaking !== turn) return;
      clearTimeout(turn.timer);
      turn.timer = setTimeout(() => {
        if (speaking !== turn) return;
        synth.cancel();
        next();
      }, 5000 + (words.length * 180) / utterance.rate);
    };
    utterance.onend = next;
    utterance.onerror = (event) => (event.error === "not-allowed" ? giveUp() : next());
    synth.speak(utterance);
  }
  function settle() {
    const silence = {};
    speaking = silence;
    setTimeout(() => {
      if (speaking !== silence) return;
      speaking = undefined;
      if (live) live.lastActive = Date.now();
      advance();
    }, TAIL);
  }
  function hushSpeech() {
    queue.length = 0;
    clearTimeout(speaking?.timer);
    speaking?.sound?.stop();
    speaking = undefined;
    synth?.cancel();
  }

  // ---- Live: listen, send, wait, speak, listen again ----

  let busy = false;
  const phases = {
    listening: "Listening",
    transcribing: "Turning speech into text…",
    thinking: "Zorro is thinking…",
    speaking: "Zorro is speaking",
    paused: "Paused while this tab is hidden",
  };
  function setPhase(phase) {
    if (live.phase === phase) return;
    live.phase = phase;
    if (phase === "listening") tone(740);
    if (phase === "thinking") tone(440);
    if (phase !== "thinking") showHeard("");
    say(phases[phase]);
    paint();
  }

  function startLive() {
    if (live) return;
    if (dictation) finishDictation("");
    hushSpeech();
    tabs?.postMessage("taken");
    live = { phase: "", heard: "", fails: 0, lastActive: Date.now() };
    log.setAttribute("aria-live", "off"); // replies are already read aloud
    if (!local() && synth && chooseVoice() === undefined) hint(`No ${lang} voice on this device. Pick a voice to hear replies.`);
    advance();
  }
  function endLive(message, bad) {
    if (!live) return;
    clearTimeout(live.timer);
    clearTimeout(live.wait);
    live = undefined;
    release();
    hushSpeech();
    log.setAttribute("aria-live", "polite");
    showHeard("");
    paint();
    say(message, bad);
  }

  /** Moves live mode to whatever should happen next. Safe to call at any time. */
  function advance() {
    if (!live || live.heard || live.hearing || live.sending || speaking) return; // let the current turn finish
    if (queue.length) {
      closeMic();
      setPhase("speaking");
      return speakNext();
    }
    if (live.awaiting || (busy && !live.barge && !live.listening)) {
      closeMic();
      return setPhase("thinking");
    }
    if (document.hidden) {
      closeMic();
      return setPhase("paused");
    }
    if (!live.listening) hear();
  }
  function closeMic() {
    live.listening = live.hearing = false;
    release();
  }
  function hear() {
    const mine = live, since = Date.now();
    mine.listening = true;
    setPhase("listening");
    void listen(TALKING, {
      speech: () => { mine.hearing = true; },
      busy: () => setPhase("transcribing"),
      words(words) {
        mine.heard = words;
        mine.fails = 0;
        mine.lastActive = Date.now();
        showHeard(words);
        clearTimeout(mine.timer);
        if (words) mine.timer = setTimeout(sendHeard, SILENCE);
      },
      end(problem, told) {
        mine.listening = mine.hearing = false;
        if (mine.heard) return void sendHeard();
        if (told) return endLive(told, true);
        if (problems[problem]) return endLive(problems[problem], true);
        if (Date.now() - mine.lastActive > QUIET) return endLive("Live ended after five quiet minutes.");
        mine.fails = Date.now() - since < 1000 ? mine.fails + 1 : 0;
        if (mine.fails >= 5) return endLive("Speech recognition keeps stopping. Try again in a moment.", true);
        setTimeout(() => live === mine && advance(), 250 + mine.fails * 500);
      },
    });
  }
  async function sendHeard() {
    const mine = live;
    if (!mine?.heard || mine.sending) return;
    const words = mine.heard;
    clearTimeout(mine.timer);
    clearTimeout(mine.wait);
    closeMic();
    Object.assign(mine, { heard: "", barge: false, sending: true, awaiting: true });
    setPhase("thinking");
    const sent = await submit(words, () => live === mine);
    if (live !== mine) return;
    mine.sending = false;
    if (!sent) return endLive("That message wasn’t confirmed. It’s in the message box.", true);
    // Normally the reply or a busy signal clears this first.
    mine.wait = setTimeout(() => {
      mine.awaiting = false;
      if (live === mine) advance();
    }, 10_000);
    advance();
  }
  /** Sends words through the page's own form, leaving any draft in the box alone. */
  async function submit(words, wanted) {
    const visit = visits;
    unsent = words;
    const keep = () => {
      if (visit !== visits) return false; // the box is another chat's, and the words are in the draft of their own
      unsent = "";
      setText(words + (text.value ? `\n${text.value}` : ""));
      return false;
    };
    // The page ignores a submit while an earlier one is in flight.
    for (let tries = 0; go.disabled; tries++) {
      if (tries > 150 || !wanted()) return keep();
      await pause(100);
    }
    if (!wanted()) return keep();
    unsent = "";
    const draft = text.value;
    text.value = words;
    form.requestSubmit();
    const taken = text.value !== words; // the page empties the box as soon as it accepts a message
    setText(draft);
    if (!taken) return keep();
    while (go.disabled) await pause(100);
    // After a failed send the page puts the message back in front of the draft.
    return draft.startsWith(words) || !text.value.startsWith(words);
  }

  liveButton.onclick = () => {
    if (live) return endLive("Live ended.");
    wakeAudio();
    void begin(startLive);
  };
  skip.onclick = () => {
    if (!live) return;
    live.barge = true;
    live.awaiting = false;
    if (!speaking && !queue.length) return advance();
    hushSpeech();
    settle();
  };

  // ---- Notifications ----

  const notifying = () =>
    store.get("notify") === "on" && "Notification" in window && Notification.permission === "granted";
  let shown;
  function show(body) {
    try {
      shown = new Notification("Zorro", { body, tag: "zorro-message", renotify: true });
      shown.onclick = () => {
        window.focus();
        shown?.close();
      };
      return true;
    } catch {
      return false; // Android only allows notifications from a service worker
    }
  }
  /** True for the first tab to claim any of these messages. */
  function claim(keys) {
    const take = () => {
      let known = [];
      try {
        known = JSON.parse(store.get("notified") || "[]");
      } catch {
        // Start over.
      }
      const fresh = keys.filter((key) => !known.includes(key));
      if (fresh.length) store.set("notified", JSON.stringify([...known, ...fresh].slice(-50)));
      return fresh.length > 0;
    };
    return navigator.locks ? navigator.locks.request("zorro-voice-notified", take) : take();
  }
  async function notify(messages) {
    if (!notifying()) return;
    const keys = messages.map((message) => `${message.id}:${message.at ?? ""}`);
    if (document.hidden && !live) await pause(300); // a visible tab goes first: the message was seen there
    const unseen = document.hidden && !live;
    if ((await claim(keys)) && unseen) show(plain(messages.at(-1).text).replace(/\s+/g, " ").slice(0, 180));
  }
  notifyBox.onchange = async () => {
    hint("");
    if (!notifyBox.checked) return store.set("notify", "");
    let permission = Notification.permission;
    if (permission === "default") permission = await Notification.requestPermission();
    if (permission !== "granted") {
      notifyBox.checked = false;
      return hint("Notifications are blocked. Allow them in this site’s browser settings.");
    }
    if (!show("Notifications are on.")) {
      notifyBox.checked = false;
      return hint("This browser doesn’t let web pages show notifications.");
    }
    store.set("notify", "on");
  };

  // ---- What the page tells us ----

  // The stream replays history on every reconnect, so only a higher id than any seen before counts as new.
  // The page may have drawn its first history before this script loaded.
  const rows = Array.from(log.querySelectorAll("[data-message]"), (row) => Number(row.dataset.message));
  let newest = rows.length ? Math.max(...rows) : undefined;

  function arrived(messages) {
    const replies = messages.filter((message) => message.role === "zorro" && message.text);
    if (!replies.length) return;
    if (live) {
      live.awaiting = false;
      live.lastActive = Date.now();
      if (canSpeak()) for (const reply of replies) queue.push(...pieces(plain(reply.text)));
      advance();
    }
    void notify(replies);
  }
  window.addEventListener("zorro-event", ({ detail: event }) => {
    if (event?.type === "history") {
      const seen = newest;
      newest = Math.max(0, ...event.messages.map((message) => Number(message.id)));
      if (seen !== undefined) arrived(event.messages.filter((message) => Number(message.id) > seen));
    } else if (event?.type === "message") {
      const id = Number(event.message.id);
      if (newest !== undefined && id <= newest) return;
      newest = id;
      arrived([event.message]);
    } else if (event?.type === "live") {
      const was = busy;
      busy = !!event.busy;
      if (!live) return;
      if (busy) live.awaiting = false;
      else live.barge = false;
      if (was && !busy && event.error && canSpeak()) queue.push("Sorry, that didn’t work.");
      if (was || busy) advance();
    }
  });

  const openChat = () => (typeof thread === "string" ? thread : "main");
  let chat = openChat();
  // Another chat is open. The page has already kept the old draft, with what was dictated, and filled the box anew.
  window.addEventListener("zorro-thread", () => {
    const left = chat, words = live?.heard || unsent;
    chat = openChat();
    visits++;
    unsent = "";
    busy = false; // the new chat's stream tells whether Zorro works there
    closeAsk();
    if (words) keepDraft(left, [words, drafts.get(left)].filter(Boolean).join("\n"));
    if (dictation) finishDictation("Dictation ended because you opened another chat.");
    if (live)
      endLive(`Live ended because you opened another chat.${words ? " What you said is in the other chat’s message box." : ""}`);
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) shown?.close();
    else if (dictation && !dictation.waiting) finishDictation(""); // while waiting, the microphone is already closed
    if (live?.heard && document.hidden) void sendHeard();
    else if (live?.hearing && document.hidden) mic?.local?.stop(); // what was said so far is still sent
    else advance();
  });
  window.addEventListener("pagehide", () => {
    finishDictation("");
    endLive("");
    hushSpeech();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
    if (!ask.hidden) {
      closeAsk();
      text.focus();
    } else if (dictation) cancelDictation();
    else if (live) endLive("Live ended.");
    else if (speaking) hushSpeech();
    else if (!panel.hidden) {
      togglePanel(false);
      more.focus();
    }
  });

  // ---- Settings ----

  more.onclick = () => {
    hintLine.textContent = "";
    togglePanel(panel.hidden);
  };
  const showRate = () => { $("voice-rate-out").textContent = `${speed().toFixed(1)}×`; };
  rate.value = String(speed());
  rate.oninput = () => {
    store.set("rate", rate.value);
    showRate();
  };
  pick.onchange = (event) => {
    if (!local()) store.set("voice", pick.value);
    else if (event?.isTrusted) window.zorroSpeech.setVoice(pick.value);
    else return void fillVoices(); // the settings page changed the browser's voice, which this list is not showing
    hint("");
  };
  enginePick.onchange = () => window.zorroSpeech.choose(enginePick.value);
  input.onchange = () => {
    window.zorroSpeech.setMicrophone(input.value);
    if (dictation) finishDictation("Microphone changed. Start again.");
    if (!live?.listening) return;
    closeMic();
    live.phase = "";
    advance();
  };
  // Someone chose another kind of speech, here, in the call or in the settings.
  window.addEventListener("zorro-speech", () => {
    const message = "You chose another kind of speech. Start again.";
    closeAsk();
    if (dictation) finishDictation(message);
    if (live) endLive(message);
    hushSpeech();
    hintLine.textContent = "";
    void checkEngine().then(({ problem }) => {
      if (panel.hidden) return;
      hintLine.textContent = problem;
      return fillPanel();
    });
  });
  test.onclick = async () => {
    hint("");
    hushSpeech();
    wakeAudio();
    window.zorroSpeech?.unlock();
    const { problem } = await checkEngine();
    if (problem) return hint(problem);
    if (live || dictation || speaking) return;
    queue.push("Hi, this is how I sound.");
    speakNext();
  };
  if (synth) synth.onvoiceschanged = () => { if (!local()) void fillVoices(); };
  if (!("Notification" in window)) {
    notifyBox.disabled = true;
    notifyBox.nextElementSibling.textContent = "This browser doesn’t support notifications";
  }
  showRate();
  void fillVoices();
  paintEngine();
  paint();
  // call.js, which has the client, runs after this file and before this event.
  document.addEventListener("DOMContentLoaded", () => void checkEngine());
})();
