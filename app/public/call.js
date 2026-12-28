/**
 * A spoken call with Zorro: `window.zorroCall()` opens it, and nothing listens before Start is pressed. The call belongs
 * to the chat that is open at Start, or to the main chat on pages without one, and stays with it until it ends.
 *
 * It takes turns: listen, send, wait, speak. The microphone is closed in every other phase, so Zorro cannot hear
 * itself. Only final words are sent, and only replies saved in the chat are spoken.
 *
 * Separate from voice.js, which dictates into the message box. They share the voice settings, a channel that keeps the
 * two (and other tabs) from using the microphone at the same time, and `window.zorroSpeech`, the client of the owner's
 * own speech service. It is in this file because every page with voice.js has this one too. See docs/voice.md.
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

  // ---- The owner's own speech service ----

  /** Runs beside the page: passes the microphone on as mono blocks and plays nothing. */
  const CAPTURE = `registerProcessor("zorro-capture", class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.block = new Float32Array(2048);
      this.size = 0;
      this.open = true;
      this.port.onmessage = () => { this.open = false; };
    }
    process([channels]) {
      for (let i = 0; i < (channels[0]?.length ?? 0); i++) {
        let sum = 0;
        for (const channel of channels) sum += channel[i];
        this.block[this.size++] = sum / channels.length;
        if (this.size < this.block.length) continue;
        this.port.postMessage(this.block);
        this.size = 0;
      }
      return this.open;
    }
  });`;

  /**
   * The one client of the server's /speech routes, for calls and for dictation. It never uses the browser's speech
   * service: when something fails it says so, and the owner decides what to use instead.
   */
  function createSpeech() {
    const ENGINE_KEY = "zorro.voice.engine", VOICE_KEY = "zorro.voice.localVoice";
    const RATE = 16_000; // what /speech/stt takes, in samples a second
    const LONGEST = 110 * RATE; // the server refuses more than two minutes
    const LEAD = RATE / 2; // kept from before speech was noticed, so the first word is whole
    const ONSET = 120; // sound shorter than this, in milliseconds, is a click and not speech
    const STALL = 5000; // a microphone that sends nothing for this long is given up
    const CHECK_LIMIT = 12e3;
    const WORK_LIMIT = 90e3; // the first request loads a model
    const OTHER = "You can choose the browser’s speech instead.";
    const MIC_PROBLEMS = {
      NotAllowedError: "Microphone blocked. Allow it in this site’s browser settings, then start again.",
      NotFoundError: "No microphone found.",
      OverconstrainedError: "That microphone isn’t available. Choose another one and start again.",
      NotReadableError: "Another program is using the microphone.",
    };

    // Which speech to use

    let checking;
    /** What the server says about the service; undefined when it could not be asked. */
    async function status() {
      const mine = (checking ??= (async () => {
        try {
          const response = await fetch("/speech/status", { signal: AbortSignal.timeout(CHECK_LIMIT) });
          if (response.status === 404) return { enabled: false }; // the plugin is switched off
          const answer = response.ok ? await response.json() : undefined;
          return typeof answer?.enabled === "boolean" ? answer : undefined;
        } catch {
          return undefined;
        }
      })());
      const found = await mine;
      // Trouble may pass, so it is asked about again next time.
      if (checking === mine && found?.enabled !== false && !found?.ready) checking = undefined;
      return found;
    }
    const cannotRecord = () =>
      window.isSecureContext === false
        ? "Browsers only allow the microphone on a secure (https) address."
        : devices && window.AudioWorkletNode ? "" : "This browser can’t record for your own speech service.";

    /**
     * What to listen and speak with now: `kind` is "local", "browser", or "" when that could not be found out. With a
     * `problem` nothing may start. `offered` tells whether there is a choice to show.
     */
    async function engine() {
      const choice = store.get(ENGINE_KEY);
      if (choice === "browser") return { kind: "browser", offered: true, problem: "" };
      const found = await status();
      if (found?.enabled === false && choice !== "local") return { kind: "browser", offered: false, problem: "" };
      const kind = found ? "local" : choice;
      const problem = !found ? `Couldn’t check your own speech service, so nothing was started. ${OTHER}`
        : !found.ready ? `${found.detail || "Your own speech service is switched off."} ${OTHER}`
        : cannotRecord();
      return { kind, offered: true, problem };
    }

    // Requests

    /** `value`, or a `problem` that can be shown. */
    async function ask(path, init, controller, read) {
      const limit = setTimeout(() => controller.abort(), WORK_LIMIT);
      try {
        const response = await fetch(path, { ...init, signal: controller.signal });
        if (response.ok) return { value: await read(response) };
        const told = await response.json().catch(() => undefined);
        return { problem: typeof told?.error === "string" ? told.error : `Your speech service failed (HTTP ${response.status}).` };
      } catch {
        return { problem: controller.signal.aborted ? "Your speech service took too long." : "Your speech service can’t be reached." };
      } finally {
        clearTimeout(limit);
      }
    }

    // Sound

    let context, capture;
    /** Browsers only let a page use sound after a tap, so this belongs in the handler of one. */
    function unlock() {
      try {
        context ??= new AudioContext();
        void context.resume().catch(() => {});
      } catch {
        // `running` reports it.
      }
    }
    /** The sound system once it runs; undefined when the browser does not let it. */
    async function running() {
      unlock();
      if (!context) return undefined;
      await Promise.race([context.resume().catch(() => {}), new Promise((done) => setTimeout(done, 1000))]);
      return context.state === "running" ? context : undefined;
    }
    async function loadCapture(audio) {
      const url = URL.createObjectURL(new Blob([CAPTURE], { type: "text/javascript" }));
      try {
        await (capture ??= audio.audioWorklet.addModule(url));
      } catch (error) {
        capture = undefined;
        throw error;
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    /** Turns samples of any rate into 16-bit ones at RATE. Each is the average of the time it covers. */
    function converter(rate) {
      const step = rate / RATE;
      let missing = step, sum = 0;
      return (samples) => {
        const out = [];
        for (const sample of samples) {
          let share = 1;
          while (share >= missing) {
            const level = Math.max(-1, Math.min(1, (sum + sample * missing) / step));
            out.push(Math.round(level * 32767));
            share -= missing;
            missing = step;
            sum = 0;
          }
          sum += sample * share;
          missing -= share;
        }
        return Int16Array.from(out);
      };
    }

    /** Collects one stretch of speech. What was said before it, except for a moment, is dropped at once. */
    function createRecording(rate, silence, patience) {
      const convert = converter(rate);
      let chunks = [], size = 0, heard = false;
      let floor = 0.003, loud = 0, quiet = 0, waited = 0;
      return {
        heard: () => heard,
        /** "speech" when it begins, "done" when it is over, "nothing" when none came. */
        add(samples) {
          const pcm = convert(samples), time = (samples.length / rate) * 1000;
          const level = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
          // Follows the room: down at once, up slowly, so speech stands out and a fan does not.
          floor = Math.min(0.03, Math.max(0.003, level < floor ? level : floor * 1.01));
          const speaking = level > floor * 3;
          chunks.push(pcm);
          size += pcm.length;
          if (heard) {
            quiet = speaking ? 0 : quiet + time;
            return quiet >= silence || size >= LONGEST ? "done" : "";
          }
          while (size - chunks[0].length >= LEAD) size -= chunks.shift().length;
          loud = speaking ? loud + time : 0;
          waited += time;
          if (loud >= ONSET) {
            heard = true;
            return "speech";
          }
          return waited >= patience ? "nothing" : "";
        },
        /** The samples as the server takes them: every browser's machine is little-endian. */
        take() {
          const all = new Int16Array(size);
          let at = 0;
          for (const chunk of chunks) {
            all.set(chunk, at);
            at += chunk.length;
          }
          chunks = [];
          return all;
        },
      };
    }

    /**
     * Records one stretch of speech and asks for its words. Nothing is uploaded unless speech was heard. The
     * microphone is let go before the upload begins.
     *
     * Calls `on.start`, `on.speech` when speech begins, `on.busy` when it is over, `on.words(text)` when there are
     * any, and always last `on.end(problem)`. `stop` ends the speech now, `abort` drops everything without a word.
     */
    function listen({ device, silence, patience = Infinity }, on) {
      const request = new AbortController();
      let state = "opening"; // then "open", "asking", "over"
      let stream, source, node, stall, recording;

      function release() {
        clearTimeout(stall);
        if (node) {
          node.port.onmessage = null;
          node.port.postMessage("stop");
          node.disconnect();
        }
        source?.disconnect();
        for (const track of stream?.getTracks() ?? []) {
          track.onended = null;
          track.stop();
        }
        stream = source = node = undefined;
      }
      function finish(problem) {
        if (state === "over") return;
        state = "over";
        release();
        on.end(problem);
      }
      function stop() {
        if (state === "opening") return finish("");
        if (state !== "open") return;
        state = "asking";
        release();
        if (!recording.heard()) return finish("");
        on.busy?.();
        if (state === "asking") void transcribe();
      }
      async function transcribe() {
        const language = /^[a-z]{2,3}(?=-|$)/i.exec(lang)?.[0];
        const { value, problem } = await ask(
          `/speech/stt${language ? `?language=${language}` : ""}`,
          { method: "POST", headers: { "content-type": "application/octet-stream" }, body: recording.take() },
          request,
          (response) => response.json(),
        );
        if (state === "over") return;
        if (problem || typeof value?.text !== "string")
          return finish(`${problem ?? "Your speech service gave no usable answer."} What you said was dropped. ${OTHER}`);
        const words = value.text.trim();
        if (words) on.words(words);
        finish("");
      }
      function watch() {
        clearTimeout(stall);
        stall = setTimeout(() => finish("The microphone sends no sound. Choose another one and start again."), STALL);
      }
      async function open() {
        try {
          stream = await devices.getUserMedia({
            audio: {
              ...(device ? { deviceId: { exact: device } } : {}),
              channelCount: 1,
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
          });
        } catch (error) {
          return finish(MIC_PROBLEMS[error?.name] ?? "The microphone could not be opened.");
        }
        // It may be over while the browser was asking.
        if (state !== "opening") return release();
        for (const track of stream.getAudioTracks()) track.onended = () => finish(MIC_PROBLEMS.OverconstrainedError);
        try {
          const audio = await running();
          if (!audio) throw new Error("No sound");
          await loadCapture(audio);
          if (state !== "opening") return;
          recording = createRecording(audio.sampleRate, silence, patience);
          source = audio.createMediaStreamSource(stream);
          node = new AudioWorkletNode(audio, "zorro-capture");
          node.port.onmessage = ({ data }) => {
            if (state !== "open") return;
            watch();
            const news = recording.add(data);
            if (news === "speech") on.speech?.();
            else if (news) stop();
          };
          source.connect(node);
          node.connect(audio.destination); // silent, but browsers only run what leads to the speaker
        } catch {
          return finish("This browser couldn’t record from the microphone. Try again.");
        }
        state = "open";
        watch();
        on.start?.();
      }
      void open();
      return {
        stop,
        abort() {
          if (state === "over") return;
          state = "over";
          release();
          request.abort();
        },
      };
    }

    /** Says one piece of text, then calls `end(problem)`. After `stop` it stays silent and calls nothing. */
    function speak(words, end) {
      const request = new AbortController();
      let over = false, source, limit;
      const close = () => {
        over = true;
        clearTimeout(limit);
        request.abort();
        if (!source) return;
        source.onended = null;
        source.stop();
        source.disconnect();
      };
      const finish = (problem) => {
        if (over) return;
        close();
        end(problem);
      };
      void (async () => {
        const text = words.replace(/[^\P{Cc}\t\n\r]/gu, "");
        const voice = store.get(VOICE_KEY), speed = Number(store.get("zorro.voice.rate")) || 1;
        const { value, problem } = await ask(
          "/speech/tts",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text, ...(voice ? { voice } : {}), speed: Math.min(2, Math.max(0.5, speed)) }),
          },
          request,
          (response) => response.arrayBuffer(),
        );
        if (over) return;
        if (problem) return finish(problem);
        const audio = await running();
        const sound = await audio?.decodeAudioData(value).catch(() => undefined);
        if (over) return;
        if (!sound) return finish("The browser didn’t play speech.");
        source = audio.createBufferSource();
        source.buffer = sound;
        source.connect(audio.destination);
        source.onended = () => finish("");
        source.start();
        // Browsers can suspend sound without a word, which would leave the conversation stuck.
        limit = setTimeout(() => finish(""), sound.duration * 1000 + 3000);
      })();
      return { stop: () => { if (!over) close(); } };
    }

    return {
      engine,
      choices: [["", "Automatic"], ["local", "Your own speech service"], ["browser", "This browser’s speech"]],
      choice: () => store.get(ENGINE_KEY),
      /** Whatever is listening or speaking stops, here and in voice.js. */
      choose(kind) {
        store.set(ENGINE_KEY, kind);
        window.dispatchEvent(new Event("zorro-speech"));
      },
      /** `voices` with `id`, `name` and perhaps `lang`, or a `problem`. */
      async voices() {
        const { value, problem } = await ask("/speech/voices", {}, new AbortController(), (response) => response.json());
        return Array.isArray(value?.voices)
          ? { voices: value.voices }
          : { voices: [], problem: problem ?? "Your speech service gave no usable answer." };
      },
      voice: () => store.get(VOICE_KEY),
      setVoice: (id) => store.set(VOICE_KEY, id),
      /** Shared by calls and dictation. "" is the browser's default. */
      microphone: () => store.get(MIC_KEY),
      setMicrophone: (id) => store.set(MIC_KEY, id),
      /** `[id, name]` of each. Browsers only name microphones once one has been allowed. */
      async microphones() {
        const all = (await devices?.enumerateDevices().catch(() => [])) ?? [];
        return all
          .filter(({ kind, deviceId }) => kind === "audioinput" && deviceId && !["default", "communications"].includes(deviceId))
          .map(({ deviceId, label }, i) => [deviceId, label || `Microphone ${i + 1}`]);
      },
      unlock,
      listen,
      speak,
    };
  }
  const speech = createSpeech();
  window.zorroSpeech = speech;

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
    let held; // { recognition, stream, ended, released, timer }, or { local } with the owner's own service
    let released = Promise.resolve();
    const stopTracks = (stream) => { for (const track of stream?.getTracks() ?? []) track.stop(); };

    /** Lets go of the microphone at once; anything it still reports is ignored. */
    function close() {
      const mine = held;
      held = undefined;
      if (!mine) return;
      mine.local?.abort();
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

    async function open(local, deviceId, on) {
      close();
      const mine = {};
      held = mine;
      const finish = (problem, message) => {
        if (held !== mine) return;
        close();
        on.end(problem, message);
      };
      mine.finish = finish;
      await released;
      if (held !== mine) return;
      if (local) {
        // It hears the pause that ends your turn by itself, and its words are always final.
        mine.local = speech.listen({ device: deviceId, silence: SILENCE }, {
          start: on.start,
          speech: on.speech,
          busy: on.busy,
          words: (final) => on.words({ final, interim: "" }),
          end: (message) => finish("no-speech", message),
        });
        return;
      }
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
    let turn; // the utterance or sound under way, or the short silence after it

    function settle() {
      queue.length = 0;
      clearTimeout(turn?.timer);
      turn?.sound?.stop();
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
      synth?.cancel();
      on.problem(message);
    }
    function next() {
      const words = queue.shift();
      if (!words) return settle();
      if (on.local()) {
        const mine = {};
        turn = mine;
        mine.sound = speech.speak(words, (problem) => {
          if (turn !== mine) return;
          if (problem) fail(`${problem} The reply is shown as text.`);
          else next();
        });
        return;
      }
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
        speech.unlock();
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
        synth?.cancel();
      },
      /** Stops talking for good. */
      hush() {
        queue.length = 0;
        clearTimeout(turn?.timer);
        turn?.sound?.stop();
        turn = undefined;
        synth?.cancel();
      },
    };
  }

  // ---- The chat ----

  const MAIN = "main";
  const GONE = "This call’s side chat no longer exists, so the call ended. Nothing was sent to another chat.";
  /** The chat that is open: `thread` is the chat page's own. Other pages have none and use the main chat. */
  function openChat() {
    if (typeof thread === "undefined") return MAIN;
    return /^(?:main|\d{1,15})$/.test(thread) ? thread : undefined;
  }
  /** Only a 404 says that a chat was deleted. A server that is down or restarting says nothing about it. */
  const isGone = async (id) => id !== MAIN && (await fetch(`/history?thread=${id}&limit=1`, {
    signal: AbortSignal.timeout(SEND_LIMIT),
  }).then((response) => response.status === 404, () => false));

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
      return { outcome: "refused", status: response.status, message: await response.text().catch(() => "") };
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
    #call-about, #call-note, #call-chat { color: var(--c-dim); font-size: 13px; }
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
    #call-avatar img { width: 32px; height: 32px; border-radius: 50%; }
    #call-avatar img[src^="/identity/avatar"] { width: 48px; height: 48px; }
    #zorro-call[data-motion=off] #call-avatar { animation: none !important; }
    #zorro-call[data-phase=listening] #call-avatar, #zorro-call[data-phase=speaking] #call-avatar { border-color: var(--c-go); }
    #zorro-call[data-phase=speaking] #call-avatar { background: color-mix(in srgb, var(--c-go) 30%, var(--c-card)); }
    #zorro-call[data-phase=unsent] #call-avatar { border-color: var(--c-bad); }
    #zorro-call :is(button, select):focus-visible { outline: 2px solid var(--c-go); outline-offset: 2px; }
    @media (prefers-reduced-motion: no-preference) {
      #zorro-call:is([data-phase=listening], [data-phase=speaking]) #call-avatar { animation: c-pulse 1.8s ease-in-out infinite; }
      #zorro-call:is([data-phase=transcribing], [data-phase=sending], [data-phase=thinking],[data-phase=connecting]) #call-avatar { animation: c-breathe 1.8s ease-in-out infinite; }
      @keyframes c-pulse { 50% { box-shadow: 0 0 0 9px color-mix(in srgb, var(--c-go) 25%, transparent); } }
      @keyframes c-breathe { 50% { opacity: .6; } }
    }`;

  const phases = {
    ready: "Call Zorro",
    connecting: "Connecting…",
    listening: "Listening",
    transcribing: "Turning speech into text…",
    sending: "Sending…",
    unsent: "Not confirmed",
    thinking: "Zorro is thinking…",
    speaking: "Zorro is speaking",
    stopping: "Stopping…",
    muted: "Microphone muted",
    paused: "Paused while this tab is hidden",
  };

  /** Where your voice goes, for each kind of speech. */
  const ABOUT = {
    "": "Nothing is heard until you start.",
    browser:
      "Nothing is heard until you start. Your browser turns speech into text and may send the audio to its maker’s speech service. Zorro gets only the finished text, in the chat named above.",
    local:
      "Nothing is heard until you start. Zorro passes what you say to your own speech service, which turns it into text and speaks the replies. Only the text is kept, in the chat named above.",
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
      chat: el("p", { id: "call-chat", className: "c-line" }),
      you: el("p", { id: "call-you", className: "c-line" }),
      reply: el("p", { id: "call-reply", className: "c-line" }),
      note: el("p", { id: "call-note", className: "c-line" }),
      about: el("p", { id: "call-about", className: "c-line" }),
      engine: el(
        "select",
        { id: "call-engine", onchange: act.engine },
        ...speech.choices.map(([value, textContent]) => el("option", { value, textContent })),
      ),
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
    view.engineField = el("label", { hidden: true }, "Speech", view.engine);
    view.micField = el("label", { hidden: !devices }, "Microphone", view.mics);
    view.controls = el("div", { className: "c-row" }, view.mute, view.speaker, view.cancel);
    view.panel = el(
      "div",
      { id: "call-panel", aria: { role: "group", "aria-label": "Call with Zorro" } },
      el("div", { className: "c-row c-head" }, view.status, view.close),
      view.chat,
      view.you,
      view.reply,
      view.note,
      view.about,
      view.engineField,
      view.micField,
      view.controls,
      el("div", { className: "c-row" }, view.start, view.retry, view.end),
    );
    view.avatar = el(
      "button",
      { type: "button", id: "call-avatar", onclick: act.toggle, aria: { "aria-controls": "call-panel" } },
      el("img", { src: window.zorroAvatar?.current() ?? "/mark.svg", alt: "" }),
    );
    view.root = el("div", { id: "zorro-call", hidden: true, onkeydown: act.key }, view.panel, view.avatar);
    const motion = () => { view.root.dataset.motion = window.zorroCallMotion?.() ?? (store.get("zorro.voice.motion") || "on"); };
    motion();
    window.addEventListener("zorro-call-motion", motion);
    window.addEventListener("storage", motion);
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
    local: () => local(),
    done: () => advance(),
    problem: (message) => note(message, true),
  });
  let view;
  // `thread` and `title` are those of the chat the call belongs to. `thread` never changes.
  // { thread, title, phase, engine, ready, offline, busy, waiting, muted, listening, hearing, final, interim, fails, newest, turn, replies, source, tabs, timers }
  // `hearing` is "speech" or "text" while your own service has something you said that is not words yet.
  let call;
  let opener;
  let defaultMicOnly = false; // learned the first time another microphone is asked for
  let setup = { kind: "", offered: false, problem: "" }; // what the next call would use
  const local = () => call?.engine === "local";
  const canPickMic = () => !defaultMicOnly || setup.kind === "local";
  const canSpeak = () => !!synth || local();
  const speakerOn = () => canSpeak() && store.get(SPEAKER_KEY) !== "off";

  function note(message, bad = false) {
    view.note.dataset.bad = bad ? "1" : "";
    view.note.setAttribute("role", bad ? "alert" : "status");
    view.note.textContent = message;
  }
  const openTitle = () => document.getElementById("title")?.textContent.trim() ?? "";
  /** Which chat the call is in, or would be in. */
  function chatLabel() {
    const open = openChat(), id = call ? call.thread : open;
    if (!id) return "The open chat can’t take calls.";
    const title = id === MAIN ? "" : call ? call.title : openTitle();
    const name = id === MAIN ? "Main chat" : title ? `Side chat: ${title}` : "Side chat";
    return id === open ? name : `${name} (not the chat that is open)`;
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
    view.chat.textContent = chatLabel();
    view.avatar.setAttribute("aria-label", `${label}. ${view.panel.hidden ? "Show" : "Hide"} call`);
    view.avatar.setAttribute("aria-expanded", String(!view.panel.hidden));
    view.start.hidden = view.about.hidden = !!call;
    view.start.disabled = setup.kind === "browser" && !!unsupported;
    view.about.textContent = ABOUT[setup.kind];
    view.engineField.hidden = !!call || !setup.offered;
    view.engine.value = speech.choice();
    view.controls.hidden = view.end.hidden = !call;
    view.retry.hidden = phase !== "unsent";
    view.mute.textContent = call?.muted ? "Unmute" : "Mute";
    view.mute.setAttribute("aria-pressed", String(!!call?.muted));
    view.speaker.textContent = speakerOn() ? "Speaker on" : "Speaker off";
    view.speaker.setAttribute("aria-pressed", String(speakerOn()));
    view.speaker.disabled = !canSpeak();
    view.cancel.textContent = phase === "speaking" ? "Skip" : phase === "thinking" ? "Stop" : "Cancel";
    view.cancel.disabled = !(phase === "speaking" || phase === "thinking" || phase === "unsent" || phase === "transcribing"
      || (phase === "sending" && !turn?.cancelled) || (phase === "listening" && (call.final || call.interim || call.hearing)));
    view.mics.disabled = !canPickMic();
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

  let checks = 0;
  /** Finds out what a call would use, and shows it. */
  async function refresh() {
    const check = ++checks, found = await speech.engine();
    if (check !== checks) return setup;
    setup = { ...found, problem: found.problem || (found.kind === "browser" ? unsupported : "") };
    if (!call && setup.problem) note(setup.problem, true);
    paint();
    if (view.start.disabled && document.activeElement === view.start) view.close.focus();
    return setup;
  }
  /** Decides once for the whole call: it never changes to the other kind of speech by itself. */
  async function chooseEngine(mine) {
    const { kind, problem } = await refresh();
    if (call !== mine) return;
    if (problem) return end(problem, true);
    mine.engine = kind;
    if (!canSpeak()) note("This browser can’t speak. Replies are shown as text.");
    advance();
  }

  function start() {
    if (call) return;
    const chat = openChat();
    if (!chat) return note("A call can’t start in this chat. Open another one first.", true);
    speaker.hush();
    speaker.unlock();
    call = { thread: chat, title: openTitle(), phase: "connecting", busy: false, final: "", interim: "", fails: 0,
      newest: 0, replies: [], timers: {} };
    if ("BroadcastChannel" in window) {
      call.tabs = new BroadcastChannel("zorro-voice");
      call.tabs.onmessage = () => end("Voice moved elsewhere, so the call ended.");
      call.tabs.postMessage("taken");
    }
    view.you.textContent = view.reply.textContent = "";
    note("");
    connect();
    later("connect", CONNECT_LIMIT, () => end("Couldn’t reach Zorro. Try again in a moment.", true));
    advance();
    void chooseEngine(call);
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
  /** Without its chat a call ends. It never goes on in another one. */
  const endGone = (mine) => { if (call === mine) end(GONE, true); };

  /** Moves the call to whatever should happen next. Safe to call at any time. */
  function advance() {
    if (!call) return;
    const { turn } = call;
    if (!call.ready || !call.engine) return setPhase("connecting");
    if (speaker.active()) return setPhase("speaking");
    if (turn && ["sending", "unsent", "stopping"].includes(turn.state)) return setPhase(turn.state);
    if (call.final || call.interim || call.hearing) return paint(); // let the sentence finish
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
    call.final = call.interim = call.hearing = "";
    for (const name of ["words", "quiet", "again"]) forget(name);
    microphone.close();
  }
  function hear() {
    const mine = call;
    const current = (action) => (...values) => { if (call === mine) action(...values); };
    mine.listening = true;
    setPhase("listening");
    if (!mine.quiet) {
      mine.quiet = true;
      later("quiet", QUIET, () => end("The call ended after five quiet minutes."));
    }
    void microphone.open(local(), canPickMic() ? chosenMicrophone() : "", {
      start: current(() => void listMicrophones()),
      speech: current(() => {
        Object.assign(call, { hearing: "speech", fails: 0, quiet: false });
        forget("quiet");
        note("");
        paint();
      }),
      busy: current(() => {
        call.hearing = "text";
        setPhase("transcribing");
      }),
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
  function stoppedHearing(problem, message) {
    const { final, interim } = call;
    call.listening = false;
    call.hearing = "";
    forget("words");
    if (final && !interim) return sendHeard();
    if (message) return end(message, true);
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
    const { outcome, status, message } = await post("/send", {
      text: turn.text,
      id: turn.id,
      thread: mine.thread === MAIN ? undefined : mine.thread,
    });
    if (turn.cancelled) return outcome === "refused" ? dropTurn(mine, turn, "Cancelled.") : stopTurn(mine, turn);
    // The chat itself may have confirmed the message before the answer to the request came.
    if (call !== mine || mine.turn !== turn || turn.state !== "sending") return;
    if (outcome === "sent") return confirm(turn);
    if (status === 404 && mine.thread !== MAIN) return endGone(mine);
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
    const { outcome, status } = await post("/stop", { thread: mine.thread });
    if (status === 404 && mine.thread !== MAIN) return endGone(mine);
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
      note("No reply yet. It will be in the chat named above, and is read out if the call is still on.");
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
    } else {
      if (event.type === "threads") void checkChat(event.threads);
      return;
    }
    settleTurn(error);
    advance();
  }
  /** Follows a new name of the call's side chat, and notices when it was deleted. */
  async function checkChat(chats) {
    const mine = call;
    if (mine.thread === MAIN) return;
    const chat = chats.find(({ id }) => id === mine.thread);
    if (chat) {
      mine.title = chat.title;
      paint();
    } else if (await isGone(mine.thread)) endGone(mine); // a list can also be older than a new chat
  }
  /** Its own stream, as other pages have none and the chat page may be showing another thread. */
  function connect() {
    const mine = call;
    const source = new EventSource(mine.thread === MAIN ? "/events" : `/events?thread=${mine.thread}`);
    mine.source = source;
    const current = () => call === mine && mine.source === source;
    source.onmessage = ({ data }) => { if (current()) onEvent(JSON.parse(data)); };
    source.onerror = () => {
      if (!current()) return;
      mine.offline = true;
      paint();
      // The browser retries a dropped connection by itself, but not one that was refused.
      if (source.readyState !== 2) return;
      later("reconnect", RECONNECT, async () => {
        if (await isGone(mine.thread)) endGone(mine);
        else if (current()) connect();
      });
    };
  }

  // Controls

  const chosenMicrophone = () => (known.size && !known.has(store.get(MIC_KEY)) ? "" : store.get(MIC_KEY));
  let known = new Set(); // browsers only name microphones once one has been allowed
  async function listMicrophones() {
    if (!devices) return;
    const mics = await speech.microphones();
    known = new Set(mics.map(([id]) => id));
    view.mics.replaceChildren(
      ...[["", "Browser default"], ...mics].map(([value, textContent]) => el("option", { value, textContent })),
    );
    view.mics.value = canPickMic() && known.has(chosenMicrophone()) ? chosenMicrophone() : "";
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
      const lost = call.final || call.interim || call.hearing;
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
    } else if (phase === "listening" || phase === "transcribing") {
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
      engine: () => speech.choose(view.engine.value),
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
    window.addEventListener("zorro-speech", () => {
      if (call) end("You chose another kind of speech, so the call ended.");
      else note("");
      void refresh();
    });
    // Another chat was opened. A call stays where it is, and says so even if its panel was put away.
    window.addEventListener("zorro-thread", () => {
      if (call && call.thread !== openChat()) togglePanel(true);
      else paint();
    });
    devices?.addEventListener?.("devicechange", () => void listMicrophones());
    document.addEventListener("visibilitychange", () => {
      if (!call) return;
      if (document.hidden && call.listening) {
        if (call.final && !call.interim) return sendHeard();
        if (call.hearing === "text") return; // the microphone is already closed
        if (call.interim || call.hearing) discardWords("The tab was hidden, so what you were saying was not sent.");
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
      if (!call) {
        note("");
        void refresh();
      }
      void listMicrophones();
    }
    togglePanel(true);
    (call ? view.end : view.start.disabled ? view.close : view.start).focus();
  };
})();
