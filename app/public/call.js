/**
 * A spoken call with Zorro in the main chat: `window.zorroCall()` opens it, and nothing listens before Start is pressed.
 *
 * It takes turns: listen, send, wait, speak. The microphone is closed in every other phase, so Zorro cannot hear
 * itself. Only words the browser reports as final are sent, and only replies saved in the chat are spoken.
 *
 * Separate from voice.js, which dictates into the message box. They share the voice settings, and a channel that
 * keeps the two (and other tabs) from using the microphone at the same time.
 */
(() => {
  "use strict";
  if (window.zorroCall) return;

  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  const synth = "SpeechSynthesisUtterance" in window ? window.speechSynthesis : undefined;
  const devices = navigator.mediaDevices?.getUserMedia && navigator.mediaDevices.enumerateDevices ? navigator.mediaDevices : undefined;
  const lang = navigator.language || "en-US";
  const android = /android/i.test(navigator.userAgent ?? "");

  const SILENCE = 1200; // a pause this long after final words ends your turn
  const UNSETTLED = 2500; // words that stay provisional this long: ask the browser to settle them
  const TAIL = 400; // the speaker gets this long to fall silent before the microphone opens
  const QUIET = 5 * 60e3; // a call ends itself after listening this long without hearing anything
  const GRACE = 10e3; // how long a sent message may go without any sign of work on it
  const CONNECT_LIMIT = 15e3;
  const SEND_LIMIT = 20e3;
  const RECONNECT = 3000;
  const RELEASE_LIMIT = 1000; // some browsers never report that recognition ended

  const memory = new Map();
  const store = {
    get(key) {
      try {
        return localStorage.getItem(key) ?? memory.get(key) ?? "";
      } catch {
        return memory.get(key) ?? "";
      }
    },
    set(key, value) {
      memory.set(key, value);
      try {
        localStorage.setItem(key, value);
      } catch {
        // Storage is blocked: the choice lasts until the page closes.
      }
    },
  };
  const MIC_KEY = "zorro.call.microphone", SPEAKER_KEY = "zorro.call.speaker";

  // ---- Microphone ----

  const unspaced = /^(zh|yue|ja|th|lo|km|my)\b/i.test(lang);
  const join = (a, b) => (!a || !b || unspaced || /\s$/.test(a) || /^[\s.,!?;:]/.test(b) ? a + b : `${a} ${b}`);
  /** What the browser is sure of, and what it may still change. */
  function transcript(results) {
    const words = { final: "", interim: "" };
    for (const result of Array.from(results)) {
      const kind = result.isFinal ? "final" : "interim";
      words[kind] = join(words[kind], result[0]?.transcript ?? "");
    }
    return { final: words.final.trim(), interim: words.interim.trim() };
  }

  const problems = {
    "not-allowed": "Microphone blocked. Allow it in this site’s browser settings, then start again.",
    "service-not-allowed": "This browser has speech recognition turned off.",
    "audio-capture": "No microphone found.",
    "device-gone": "That microphone isn’t available. Choose another one and start again.",
    network: "The browser’s speech service can’t be reached.",
    "language-not-supported": `Speech recognition doesn’t support ${lang} here.`,
    "start-failed": "Couldn’t start speech recognition.",
  };

  function createMicrophone() {
    let held; // { recognition, stream, ended, released, timer }
    let released = Promise.resolve();
    const stopTracks = (stream) => { for (const track of stream?.getTracks() ?? []) track.stop(); };

    /** Lets go of the microphone at once; anything it still reports is ignored. */
    function close() {
      const mine = held;
      held = undefined;
      if (!mine) return;
      clearTimeout(mine.timer);
      stopTracks(mine.stream);
      if (!mine.recognition || mine.ended) return;
      released = new Promise((done) => {
        const limit = setTimeout(done, RELEASE_LIMIT);
        mine.released = () => {
          clearTimeout(limit);
          done();
        };
      });
      try {
        mine.recognition.abort();
      } catch {
        mine.released();
      }
    }

    /**
     * Starts with the chosen microphone; false when the browser only uses its default one. Browsers without support
     * ignore the argument instead of refusing it, so an object that is no track tells them apart: it is refused with
     * a TypeError where tracks are accepted, and otherwise starts the default microphone.
     */
    function begin(recognition, track) {
      if (!track) {
        recognition.start();
        return true;
      }
      try {
        recognition.start({});
        return false;
      } catch (error) {
        if (error?.name !== "TypeError") throw error;
      }
      recognition.start(track);
      return true;
    }

    async function open(deviceId, on) {
      close();
      const mine = {};
      held = mine;
      const finish = (problem) => {
        if (held !== mine) return;
        close();
        on.end(problem);
      };
      mine.finish = finish;
      await released;
      if (held !== mine) return;
      if (deviceId) {
        let stream;
        try {
          stream = await devices.getUserMedia({ audio: { deviceId: { exact: deviceId } } });
        } catch (error) {
          return finish(error?.name === "NotAllowedError" ? "not-allowed" : "device-gone");
        }
        // The call may have ended while the browser was asking.
        if (held !== mine) return stopTracks(stream);
        mine.stream = stream;
      }
      const track = mine.stream?.getAudioTracks()[0];
      if (track) track.onended = () => finish("device-gone");
      const recognition = new Recognition();
      mine.recognition = recognition;
      recognition.lang = lang;
      recognition.interimResults = true;
      recognition.continuous = !android; // Android repeats earlier phrases in continuous mode
      let problem = "";
      recognition.onstart = () => { if (held === mine) on.start(); };
      recognition.onresult = (event) => { if (held === mine) on.words(transcript(event.results)); };
      recognition.onerror = (event) => { problem = event.error; };
      recognition.onend = () => {
        mine.ended = true;
        mine.released?.();
        finish(problem);
      };
      try {
        if (begin(recognition, track)) return;
      } catch {
        mine.ended = true;
        return finish("start-failed");
      }
      if (track) track.onended = null;
      stopTracks(mine.stream);
      mine.stream = undefined;
      if (held === mine) on.defaultOnly();
    }

    /** Asks for the last words. Unlike `close`, this still delivers them. */
    function settle() {
      const mine = held;
      if (!mine?.recognition) return;
      clearTimeout(mine.timer);
      mine.timer =setTimeout(() => mine.finish(""), 2000);
      try {
        mine.recognition.stop();
      } catch {
        mine.finish("");
      }
    }
    return { open, close, settle };
  }

  // ---- Speaker ----

  /** Markdown as you would read it out. */
  const plain = (source) =>
    source
      .replace(/```[\s\S]*?(?:```|$)/g, "\nThe code is in the chat.\n")
      .replace(/^\s*\[\^[\w-]+\]:.*$/gm, "")
      .replace(/\[\^[\w-]+\]/g, "")
      .replace(/\[\[([^[\]]+)\]\]/g, "$1.")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/\S+/g, "link")
      .replace(/^\s*(?:#+|[-*+]|>)\s+/gm, "")
      .replace(/^\[[ xX]\]\s+/gm, "")
      .replace(/\*\*|__|~~/g, "")
      .replace(/(^|\s)[*_]([^*_\n]+)[*_]/g, "$1$2")
      .replace(/[|\t ]+/g, " ")
      .trim();

  /** Short pieces: browsers cut off long utterances, and a short one stops sooner. */
  function pieces(source, limit = 220) {
    const out = [];
    for (const line of source.split(/\n+/)) {
      let current = "";
      for (let sentence of line.match(/.+?(?:[.!?]+\s+|[。！？]+|$)/g) ?? []) {
        if (current.length + sentence.length > limit) {
          out.push(current);
          current = "";
        }
        while (sentence.length > limit) {
          const space = sentence.lastIndexOf(" ", limit);
          const cut = space > 60 ? space : limit;
          out.push(sentence.slice(0, cut));
          sentence = sentence.slice(cut);
        }
        current += sentence;
      }
      out.push(current);
    }
    return out.map((piece) => piece.trim()).filter((piece) => /[\p{L}\p{N}]/u.test(piece));
  }

  const language = (tag) => tag.toLowerCase().split(/[-_]/)[0];
  /** null is the system's own default; undefined means only online voices fit, which are not picked for you. */
  function chooseVoice() {
    const voices = synth.getVoices();
    if (!voices.length) return null;
    const chosen = voices.find((voice) => voice.voiceURI === store.get("zorro.voice.voice"));
    if (chosen) return chosen;
    const local = voices.filter((voice) => voice.localService && language(voice.lang) === language(lang));
    return local.find((voice) => voice.default) ?? local.find((voice) => voice.lang === lang) ?? local[0];
  }

  function createSpeaker(on) {
    const queue = [];
    let turn; // the utterance under way, or the short silence after it

    function settle() {
      queue.length = 0;
      clearTimeout(turn?.timer);
      const silence = {};
      turn = silence;
      silence.timer = setTimeout(() => {
        if (turn !== silence) return;
        turn = undefined;
        on.done();
      }, TAIL);
    }
    function fail(message) {
      settle();
      synth.cancel();
      on.problem(message);
    }
    function next() {
      const words = queue.shift();
      if (!words) return settle();
      const voice = chooseVoice();
      if (voice === undefined) return fail(`No ${lang} voice on this device. Replies are shown as text.`);
      const utterance = new SpeechSynthesisUtterance(words);
      if (voice) utterance.voice = voice;
      utterance.lang = voice?.lang ?? lang;
      utterance.rate = Number(store.get("zorro.voice.rate")) || 1;
      const mine = { utterance }; // holding the utterance keeps browsers from dropping its events
      turn = mine;
      const after = (action) => () => {
        if (turn !== mine) return;
        clearTimeout(mine.timer);
        action();
      };
      const silent = after(() => fail("The browser didn’t play the reply. It is shown as text."));
      // Browsers sometimes never report the start or the end, which would leave the call stuck.
      mine.timer = setTimeout(silent, 8000);
      utterance.onstart = after(() => {
        mine.timer = setTimeout(after(() => {
          synth.cancel();
          next();
        }), 5000 + (words.length * 180) / utterance.rate);
      });
      utterance.onend = after(next);
      utterance.onerror = (event) => (event.error === "not-allowed" ? silent() : after(next)());
      synth.speak(utterance);
    }

    return {
      active: () => turn !== undefined,
      /** Mobile browsers only let a page speak later if it first spoke during a tap. */
      unlock() {
        if (!synth) return;
        const silent = new SpeechSynthesisUtterance(" ");
        silent.volume = 0;
        synth.speak(silent);
      },
      say(text) {
        queue.push(...pieces(plain(text)));
        if (!turn) next();
      },
      /** Stops talking; `done` follows once the room is quiet. */
      skip() {
        if (!turn) return;
        settle();
        synth.cancel();
      },
      /** Stops talking for good. */
      hush() {
        queue.length = 0;
        clearTimeout(turn?.timer);
        turn = undefined;
        synth?.cancel();
      },
    };
  }

  // ---- Main chat ----

  const UNSURE = "Zorro didn’t confirm that message. Try again: it won’t be sent twice.";
  /** `sent` only when the server says so; `refused` when it certainly was not; otherwise `unsure`. */
  async function post(path, body) {
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SEND_LIMIT),
      });
      if (response.ok) return (await response.json())?.ok === true ? { outcome: "sent" } : { outcome: "unsure" };
      if (response.status >= 500) return { outcome: "unsure" };
      return { outcome: "refused", message: await response.text().catch(() => "") };
    } catch {
      return { outcome: "unsure" };
    }
  }

  // ---- Interface ----

  const CSS = `
    #zorro-call { --c-bg: #111113; --c-card: #1c1c1f; --c-line: #323237; --c-fg: #ececee; --c-dim: #9b9ba3;
      --c-go: #3b82f6; --c-bad: #f28b82; position: fixed; z-index: 40; right: max(16px, env(safe-area-inset-right));
      bottom: calc(104px + env(safe-area-inset-bottom)); display: flex; flex-direction: column; align-items: flex-end;
      gap: 12px; color: var(--c-fg); font: 15px/1.45 system-ui, sans-serif; color-scheme: dark; pointer-events: none; }
    #zorro-call[hidden], #zorro-call [hidden] { display: none !important; }
    #zorro-call > * { pointer-events: auto; }
    #zorro-call * { box-sizing: border-box; }
    #call-panel { width: min(340px, calc(100vw - 32px)); max-height: calc(100dvh - 200px); overflow-y: auto; padding: 16px;
      background: var(--c-bg); border: 1px solid var(--c-line); border-radius: 20px; box-shadow: 0 16px 48px rgb(0 0 0 / .5); }
    #zorro-call .c-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    #zorro-call .c-row + .c-row { margin-top: 8px; }
    #zorro-call .c-head { flex-wrap: nowrap; margin-bottom: 8px; }
    #call-status { flex: 1; min-width: 0; font-weight: 600; }
    #zorro-call .c-line { margin: 0 0 10px; overflow-wrap: anywhere; white-space: pre-wrap; }
    #zorro-call .c-line:empty { display: none; }
    #call-you { color: var(--c-dim); }
    #call-reply { max-height: 30dvh; overflow-y: auto; padding: 10px 12px; background: var(--c-card); border-radius: 14px; }
    #call-about, #call-note { color: var(--c-dim); font-size: 13px; }
    #call-note[data-bad="1"] { color: var(--c-bad); }
    #zorro-call label { display: block; margin: 0 0 10px; color: var(--c-dim); font-size: 13px; }
    #zorro-call select { display: block; width: 100%; min-height: 40px; margin-top: 4px; padding: 0 10px; font: inherit;
      font-size: 16px; color: var(--c-fg); background: var(--c-card); border: 1px solid var(--c-line); border-radius: 12px; }
    #zorro-call button { flex: 1; min-height: 44px; margin: 0; padding: 0 12px; font: inherit; font-size: 14px; font-weight: 600;
      color: var(--c-fg); background: var(--c-card); border: 1px solid var(--c-line); border-radius: 14px; cursor: pointer; }
    #zorro-call button:hover:not(:disabled) { border-color: var(--c-dim); }
    #zorro-call button:disabled { opacity: .45; cursor: default; }
    #zorro-call button[aria-pressed=true] { color: var(--c-go); border-color: var(--c-go); }
    #zorro-call button.c-go { color: #fff; background: var(--c-go); border-color: var(--c-go); }
    #zorro-call button.c-end { color: var(--c-bad); }
    #zorro-call #call-close { flex: none; width: 44px; padding: 0; background: transparent; border-color: transparent; }
    #zorro-call #call-avatar { flex: none; width: 60px; height: 60px; padding: 0; display: grid; place-items: center;
      background: var(--c-card); border: 2px solid var(--c-line); border-radius: 50%; box-shadow: 0 8px 24px rgb(0 0 0 / .45); }
    #call-avatar img { width: 32px; height: 32px; }
    #zorro-call[data-phase=listening] #call-avatar, #zorro-call[data-phase=speaking] #call-avatar { border-color: var(--c-go); }
    #zorro-call[data-phase=speaking] #call-avatar { background: color-mix(in srgb, var(--c-go) 30%, var(--c-card)); }
    #zorro-call[data-phase=unsent] #call-avatar { border-color: var(--c-bad); }
    #zorro-call :is(button, select):focus-visible { outline: 2px solid var(--c-go); outline-offset: 2px; }
    @media (prefers-reduced-motion: no-preference) {
      #zorro-call:is([data-phase=listening], [data-phase=speaking]) #call-avatar { animation: c-pulse 1.8s ease-in-out infinite; }
      #zorro-call:is([data-phase=sending], [data-phase=thinking], [data-phase=connecting]) #call-avatar { animation: c-breathe 1.8s ease-in-out infinite; }
      @keyframes c-pulse { 50% { box-shadow: 0 0 0 9px color-mix(in srgb, var(--c-go) 25%, transparent); } }
      @keyframes c-breathe { 50% { opacity: .6; } }
    }`;

  const phases = {
    ready: "Call Zorro",
    connecting: "Connecting…",
    listening: "Listening",
    sending: "Sending…",
    unsent: "Not confirmed",
    thinking: "Zorro is thinking…",
    speaking: "Zorro is speaking",
    stopping: "Stopping…",
    muted: "Microphone muted",
    paused: "Paused while this tab is hidden",
  };

  /** An element with properties; `aria` holds attributes that have no property everywhere. */
  function el(tag, { aria = {}, ...properties } = {}, ...children) {
    const node = Object.assign(document.createElement(tag), properties);
    for (const [name, value] of Object.entries(aria)) node.setAttribute(name, value);
    node.append(...children);
    return node;
  }
  const control = (id, label, onclick, className = "") =>
    el("button", { type: "button", id, textContent: label, className, onclick });

  function createView(act) {
    const view = {
      status: el("div", { id: "call-status", aria: { role: "status" } }),
      you: el("p", { id: "call-you", className: "c-line" }),
      reply: el("p", { id: "call-reply", className: "c-line" }),
      note: el("p", { id: "call-note", className: "c-line" }),
      about: el("p", {
        id: "call-about",
        className: "c-line",
        textContent:
          "Nothing is heard until you start. Your browser turns speech into text and may send the audio to its maker’s speech service. Zorro gets only the finished text, in the main chat.",
      }),
      mics: el("select", { id: "call-microphone", onchange: act.microphone }),
      start: control("call-start", "Start call", act.start, "c-go"),
      retry: control("call-retry", "Try again", act.retry, "c-go"),
      mute: control("call-mute", "Mute", act.mute),
      speaker: control("call-speaker", "Speaker", act.speaker),
      cancel: control("call-cancel", "Cancel", act.cancel),
      end: control("call-end", "End call", act.end, "c-end"),
      close: control("call-close", "✕", act.close),
    };
    view.close.setAttribute("aria-label", "Close call");
    view.micField = el("label", { hidden: !devices }, "Microphone", view.mics);
    view.controls = el("div", { className: "c-row" }, view.mute, view.speaker, view.cancel);
    view.panel = el(
      "div",
      { id: "call-panel", aria: { role: "group", "aria-label": "Call with Zorro" } },
      el("div", { className: "c-row c-head" }, view.status, view.close),
      view.you,
      view.reply,
      view.note,
      view.about,
      view.micField,
      view.controls,
      el("div", { className: "c-row" }, view.start, view.retry, view.end),
    );
    view.avatar = el(
      "button",
      { type: "button", id: "call-avatar", onclick: act.toggle, aria: { "aria-controls": "call-panel" } },
      el("img", { src: "/mark.svg", alt: "" }),
    );
    view.root = el("div", { id: "zorro-call", hidden: true, onkeydown: act.key }, view.panel, view.avatar);
    document.head.append(el("style", { textContent: CSS }));
    document.body.append(view.root);
    return view;
  }

  // ---- The call ----

  const unsupported = !Recognition
    ? "This browser has no speech recognition, so calls don’t work here. You can type in the chat instead."
    : window.isSecureContext === false
      ? "Browsers only allow the microphone on a secure (https) address, so calls don’t work here."
      : "";
  const microphone = createMicrophone();
  const speaker = createSpeaker({
    done: () => advance(),
    problem: (message) => note(message, true),
  });
  let view;
  let call; // { phase, ready, offline, busy, waiting, muted, listening, final, interim, fails, newest, turn, replies, source, tabs, timers }
  let opener;
  let defaultMicOnly = false; // learned the first time another microphone is asked for
  const speakerOn = () => !!synth && store.get(SPEAKER_KEY) !== "off";

  function note(message, bad = false) {
    view.note.dataset.bad = bad ? "1" : "";
    view.note.setAttribute("role", bad ? "alert" : "status");
    view.note.textContent = message;
  }
  function paint() {
    const phase = call?.phase ?? "ready", turn = call?.turn;
    const label = call?.offline && phase !== "connecting" ? "Reconnecting…"
      : phase === "thinking" && call.waiting ? "Waiting for an answer or a set time"
      : phases[phase];
    view.root.dataset.phase = phase;
    // A screen reader announcing each phase into an open microphone would be taken for speech.
    view.status.setAttribute("aria-live", call ? "off" : "polite");
    view.status.textContent = label;
    view.avatar.setAttribute("aria-label", `${label}. ${view.panel.hidden ? "Show" : "Hide"} call`);
    view.avatar.setAttribute("aria-expanded", String(!view.panel.hidden));
    view.start.hidden = view.about.hidden = !!call;
    view.start.disabled = !!unsupported;
    view.controls.hidden = view.end.hidden = !call;
    view.retry.hidden = phase !== "unsent";
    view.mute.textContent = call?.muted ? "Unmute" : "Mute";
    view.mute.setAttribute("aria-pressed", String(!!call?.muted));
    view.speaker.textContent = speakerOn() ? "Speaker on" : "Speaker off";
    view.speaker.setAttribute("aria-pressed", String(speakerOn()));
    view.speaker.disabled = !synth;
    view.cancel.textContent = phase === "speaking" ? "Skip" : phase === "thinking" ? "Stop" : "Cancel";
    view.cancel.disabled = !(phase === "speaking" || phase === "thinking" || phase === "unsent"
      || (phase === "sending" && !turn?.cancelled) || (phase === "listening" && (call.final || call.interim)));
    view.mics.disabled = defaultMicOnly;
  }
  function setPhase(phase) {
    call.phase = phase;
    paint();
  }
  /** One timer per purpose, all cleared when the call ends. */
  function later(name, wait, action) {
    const mine = call;
    clearTimeout(mine.timers[name]);
    mine.timers[name] = setTimeout(() => { if (call === mine) action(); }, wait);
  }
  const forget = (name) => clearTimeout(call.timers[name]);

  function start() {
    if (call) return;
    if (unsupported) return note(unsupported, true);
    speaker.hush();
    speaker.unlock();
    call = { phase: "connecting", busy: false, final: "", interim: "", fails: 0, newest: 0, replies: [], timers: {} };
    if ("BroadcastChannel" in window) {
      call.tabs = new BroadcastChannel("zorro-voice");
      call.tabs.onmessage = () => end("Voice moved elsewhere, so the call ended.");
      call.tabs.postMessage("taken");
    }
    view.you.textContent = view.reply.textContent = "";
    note(synth ? "" : "This browser can’t speak. Replies are shown as text.");
    connect();
    later("connect", CONNECT_LIMIT, () => end("Couldn’t reach Zorro. Try again in a moment.", true));
    advance();
    view.mute.focus();
  }
  /** Every way out of a call comes through here, so the microphone never outlives it. */
  function end(message, bad) {
    if (!call) return;
    const mine = call;
    call = undefined;
    microphone.close();
    speaker.hush();
    for (const timer of Object.values(mine.timers)) clearTimeout(timer);
    mine.source?.close();
    mine.tabs?.close();
    note(message, bad);
    const focused = view.root.contains(document.activeElement);
    paint();
    if (focused && !view.panel.hidden) view.start.focus(); // the button that had it is gone
    void listMicrophones();
  }

  /** Moves the call to whatever should happen next. Safe to call at any time. */
  function advance() {
    if (!call) return;
    const { turn } = call;
    if (!call.ready) return setPhase("connecting");
    if (speaker.active()) return setPhase("speaking");
    if (turn && ["sending", "unsent", "stopping"].includes(turn.state)) return setPhase(turn.state);
    if (call.final || call.interim) return paint(); // let the sentence finish
    if (call.replies.length) {
      closeMicrophone();
      setPhase("speaking");
      return speaker.say(call.replies.splice(0).join("\n\n"));
    }
    if (turn?.state === "thinking") {
      closeMicrophone();
      return setPhase("thinking");
    }
    if (call.muted || document.hidden) {
      closeMicrophone();
      return setPhase(call.muted ? "muted" : "paused");
    }
    if (!call.listening) hear();
  }

  // Listening

  function closeMicrophone() {
    call.listening = call.quiet = false;
    call.final = call.interim = "";
    for (const name of ["words", "quiet", "again"]) forget(name);
    microphone.close();
  }
  function hear() {
    const mine = call;
    const current = (action) => (value) => { if (call === mine) action(value); };
    mine.listening = true;
    setPhase("listening");
    if (!mine.quiet) {
      mine.quiet = true;
      later("quiet", QUIET, () => end("The call ended after five quiet minutes."));
    }
    void microphone.open(defaultMicOnly ? "" : chosenMicrophone(), {
      start: current(() => void listMicrophones()),
      defaultOnly: current(() => {
        defaultMicOnly = true;
        view.mics.value = "";
        note("This browser only uses its default microphone for speech. Change it in the browser’s settings.", true);
        paint();
      }),
      words: current(heard),
      end: current(stoppedHearing),
    });
  }
  function heard({ final, interim }) {
    Object.assign(call, { final, interim });
    if (final || interim) {
      call.fails = 0;
      call.quiet = false;
      forget("quiet");
      note("");
      view.you.textContent = join(final, interim);
      // Provisional words are never sent: the browser may still change them.
      if (interim) later("words", UNSETTLED, microphone.settle);
      else later("words", SILENCE, sendHeard);
    } else forget("words");
    paint();
  }
  function stoppedHearing(problem) {
    const { final, interim } = call;
    call.listening = false;
    forget("words");
    if (final && !interim) return sendHeard();
    if (interim) discardWords("Didn’t catch all of that, so nothing was sent. Please say it again.", true);
    if (problems[problem]) return end(problems[problem], true);
    call.fails = problem === "no-speech" ? 0 : call.fails + 1;
    if (call.fails >= 5) return end("Speech recognition keeps stopping. Try again in a moment.", true);
    later("again", 250 + call.fails * 500, advance);
  }
  function discardWords(message, bad) {
    call.final = call.interim = "";
    view.you.textContent = "";
    note(message, bad);
  }
  function sendHeard() {
    const { final, interim } = call;
    if (!final || interim) return;
    closeMicrophone();
    view.you.textContent = final;
    view.reply.textContent = "";
    call.turn = { id: crypto.randomUUID(), text: final };
    void deliver(call.turn);
  }

  // Sending, and waiting for the reply

  /** The same turn keeps its id, so the server takes a repeated send for the same message. */
  async function deliver(turn) {
    const mine = call;
    turn.state = "sending";
    note("");
    advance();
    const { outcome, message } = await post("/send", { text: turn.text, id: turn.id });
    if (turn.cancelled) return outcome === "refused" ? dropTurn(mine, turn, "Cancelled.") : stopTurn(mine, turn);
    // The chat itself may have confirmed the message before the answer to the request came.
    if (call !== mine || mine.turn !== turn || turn.state !== "sending") return;
    if (outcome === "sent") return confirm(turn);
    turn.state = "unsent";
    note(message || UNSURE, true);
    advance();
  }
  function confirm(turn) {
    turn.state = "thinking";
    note("");
    settleTurn();
    advance();
  }
  function dropTurn(mine, turn, message, bad) {
    if (call !== mine || mine.turn !== turn) return;
    mine.turn = undefined;
    mine.replies.length = 0;
    note(message, bad);
    advance();
  }
  async function stopTurn(mine, turn) {
    turn.state = "stopping";
    if (call === mine) {
      forget("grace");
      advance();
    }
    const { outcome } = await post("/stop", { thread: "main" });
    if (outcome === "sent") dropTurn(mine, turn, "Stopped.");
    else dropTurn(mine, turn, "Couldn’t stop Zorro. It may still be working.", true);
  }

  /** Decides whether Zorro is done with what you said. */
  function settleTurn(error) {
    const { turn } = call;
    if (turn?.state !== "thinking") return;
    forget("grace");
    if (call.busy) {
      if (turn.seen) turn.started = true;
      return;
    }
    if (turn.seen && (turn.replied || turn.started)) {
      turn.state = "done";
      if (turn.started && error) note(`That didn’t work: ${error}`, true);
      return;
    }
    later("grace", GRACE, () => {
      turn.state = "done";
      note("No reply yet. It will be in the main chat, and is read out if the call is still on.");
      advance();
    });
  }

  function receive(message) {
    const id = Number(message.id), { turn } = call;
    if (id <= call.newest) return; // history is sent again on every reconnect
    call.newest = id;
    if (message.role === "owner" && turn && !turn.seen && message.text === turn.text) {
      turn.seen = true;
      if (!turn.cancelled && (turn.state === "sending" || turn.state === "unsent")) confirm(turn);
    } else if (message.role === "zorro" && message.text && turn?.seen && (turn.state === "thinking" || turn.state === "done")) {
      turn.replied = true;
      view.reply.textContent = plain(message.text);
      if (speakerOn()) call.replies.push(message.text);
    }
  }
  function onEvent(event) {
    let error;
    if (event.type === "history") {
      call.offline = false;
      if (call.ready) event.messages.forEach(receive);
      else {
        call.newest = Math.max(0, ...event.messages.map((message) => Number(message.id)));
        call.ready = true;
        forget("connect");
      }
    } else if (event.type === "message") receive(event.message);
    else if (event.type === "live") {
      call.busy = !!event.busy;
      call.waiting = !!event.waiting;
      error = event.error;
    } else return;
    settleTurn(error);
    advance();
  }
  /** Its own stream, as other pages have none and the chat page may be showing another thread. */
  function connect() {
    const mine = call, source = new EventSource("/events");
    mine.source = source;
    const current = () => call === mine && mine.source === source;
    source.onmessage = ({ data }) => { if (current()) onEvent(JSON.parse(data)); };
    source.onerror = () => {
      if (!current()) return;
      mine.offline = true;
      paint();
      // The browser retries a dropped connection by itself, but not one that was refused.
      if (source.readyState === 2) later("reconnect", RECONNECT, connect);
    };
  }

  // Controls

  const chosenMicrophone = () => (known.size && !known.has(store.get(MIC_KEY)) ? "" : store.get(MIC_KEY));
  let known = new Set(); // browsers only name microphones once one has been allowed
  async function listMicrophones() {
    if (!devices) return;
    const all = await devices.enumerateDevices().catch(() => []);
    const mics = all.filter(({ kind, deviceId }) => kind === "audioinput" && deviceId && !["default", "communications"].includes(deviceId));
    known = new Set(mics.map(({ deviceId }) => deviceId));
    view.mics.replaceChildren(
      el("option", { value: "", textContent: "Browser default" }),
      ...mics.map(({ deviceId, label }, i) => el("option", { value: deviceId, textContent: label || `Microphone ${i + 1}` })),
    );
    view.mics.value = !defaultMicOnly && known.has(chosenMicrophone()) ? chosenMicrophone() : "";
  }
  function pickMicrophone() {
    store.set(MIC_KEY, view.mics.value);
    if (!call?.listening) return;
    closeMicrophone();
    discardWords("");
    advance();
  }
  function toggleMute() {
    if (!call) return;
    call.muted = !call.muted;
    if (call.muted && call.listening) {
      const lost = call.final || call.interim;
      closeMicrophone();
      if (lost) discardWords("Muted. What you were saying was not sent.");
    }
    advance();
  }
  function toggleSpeaker() {
    store.set(SPEAKER_KEY, speakerOn() ? "off" : "on");
    if (call && !speakerOn()) {
      call.replies.length = 0;
      speaker.skip();
    }
    paint();
  }
  function cancel() {
    if (!call) return;
    const { phase, turn } = call;
    if (phase === "speaking") {
      call.replies.length = 0;
      speaker.skip();
    } else if (phase === "listening") {
      closeMicrophone();
      discardWords("Discarded. Nothing was sent.");
      advance();
    } else if (phase === "sending") {
      turn.cancelled = true; // it may have arrived already, so it is stopped once that is known
      paint();
    } else if (phase === "unsent") dropTurn(call, turn, "Cancelled.");
    else if (phase === "thinking") void stopTurn(call, turn);
  }
  function togglePanel(open = view.panel.hidden) {
    view.panel.hidden = !open;
    paint();
  }
  function close() {
    end("");
    view.root.hidden = true;
    opener?.focus?.();
    opener = undefined;
  }

  function build() {
    view = createView({
      start,
      retry: () => { if (call?.phase === "unsent") void deliver(call.turn); },
      mute: toggleMute,
      speaker: toggleSpeaker,
      cancel,
      end: () => end("Call ended."),
      close,
      microphone: pickMicrophone,
      toggle: () => togglePanel(),
      key(event) {
        if (event.key !== "Escape" || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation(); // the page's own Escape would act on what is behind the call
        if (!call) return close();
        togglePanel(false);
        view.avatar.focus();
      },
    });
    devices?.addEventListener?.("devicechange", () => void listMicrophones());
    document.addEventListener("visibilitychange", () => {
      if (!call) return;
      if (document.hidden && call.listening) {
        if (call.final && !call.interim) return sendHeard();
        if (call.interim) discardWords("The tab was hidden, so what you were saying was not sent.");
        closeMicrophone();
      }
      advance();
    });
    window.addEventListener("pagehide", () => end(""));
  }

  window.zorroCall = () => {
    if (!view) build();
    if (view.root.hidden) {
      opener = document.activeElement;
      view.root.hidden = false;
      if (!call) note(unsupported, !!unsupported);
      void listMicrophones();
    }
    togglePanel(true);
    (call ? view.end : unsupported ? view.close : view.start).focus();
  };
})();
