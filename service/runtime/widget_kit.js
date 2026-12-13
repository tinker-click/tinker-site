(() => {
  "use strict";
  // Small helpers every generated app tends to rewrite. Exposed as window.tk.
  // Works without the bridge (exported pages): storage falls back to localStorage.
  const bridge = window.tinker;
  const report = (err, where) => {
    try {
      bridge ? bridge.reportError(err, where) : console.error(where || "", err);
    } catch {}
  };

  // tk.synth: General MIDI instruments played from the SoundFont the person chose in
  // /soundfonts (src/soundfonts.rs). The synthesizer and the font load on first use.
  // A saved page (no bridge) carries the built-in font and loads the synthesizer from a CDN.
  const synth = (() => {
    const STANDALONE = {
      module: "https://esm.sh/spessasynth_lib@4.3.14",
      worklet: "https://cdn.jsdelivr.net/npm/spessasynth_lib@4.3.14/dist/spessasynth_processor.min.js",
    };
    const NAMES = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
    let ctx, out, lib, engine, info, loading, song;
    const queue = [];

    /** 60, "C4", "F#3", "Bb5" -> a MIDI note number (C4 = 60). */
    const midi = (n) => {
      if (typeof n === "number") return Math.round(n);
      const m = /^([a-g])([#b]?)(-?\d)$/i.exec(String(n).trim());
      if (!m) throw new Error(`Not a note: ${n}. Use a MIDI number or a name like "C4" or "F#3".`);
      return (Number(m[3]) + 1) * 12 + NAMES[m[1].toLowerCase()] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0);
    };
    const context = () => {
      if (!ctx) {
        ctx = new AudioContext({ latencyHint: "interactive" });
        out = ctx.createGain();
        out.gain.value = 0.8;
        out.connect(ctx.destination);
      }
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
      return ctx;
    };
    // Browsers start audio only after a user action: resume on the first one.
    for (const type of ["pointerdown", "keydown", "touchstart"])
      addEventListener(type, () => ctx?.state === "suspended" && ctx.resume().catch(() => {}), { capture: true, passive: true });

    const fontInfo = async () => {
      if (bridge) return bridge.soundfont();
      if (!window.__tkSoundfont) throw new Error("This page has no SoundFont to play.");
      return { ...STANDALONE, ...window.__tkSoundfont };
    };
    const fontBytes = async (url) => {
      const r = await fetch(url);
      if (!r.ok) throw new Error("Could not load the SoundFont.");
      return r.arrayBuffer();
    };
    const script = (src) =>
      new Promise((ok, fail) => {
        const s = document.createElement("script");
        s.src = src;
        s.onload = ok;
        s.onerror = () => fail(new Error("Could not load the synthesizer."));
        document.head.append(s);
      });
    const load = () =>
      (loading ||= (async () => {
        context();
        info = await fontInfo();
        lib = window.SpessaSynth || (info.module ? await import(info.module) : (await script(info.synth), window.SpessaSynth));
        const [, bytes] = await Promise.all([ctx.audioWorklet.addModule(info.worklet), fontBytes(info.url)]);
        const s = new lib.WorkletSynthesizer(ctx);
        s.connect(out);
        await s.isReady;
        await s.soundBankManager.addSoundBank(bytes, "main");
        engine = s;
        for (const fn of queue.splice(0)) fn(s);
        return s;
      })().catch((e) => {
        loading = null;
        queue.length = 0;
        report(e, "load the instruments");
        throw e;
      }));
    // Calls made before the synthesizer is ready wait for it.
    const send = (fn) => (engine ? fn(engine) : (queue.push(fn), load().catch(() => {})));
    const at = (time) => (time == null ? undefined : { time });

    // The person picked another font in /soundfonts: swap it in under the running app.
    addEventListener("message", (e) => {
      if (e.source !== parent || e.data?.__tenkts !== "soundfont" || !engine) return;
      fontInfo()
        .then(async (next) => {
          if (next.url === info.url) return;
          await engine.soundBankManager.addSoundBank(await fontBytes(next.url), "main");
          info = next;
        })
        .catch((err) => report(err, "switch the SoundFont"));
    });

    const bytesOf = (data) => {
      if (data instanceof ArrayBuffer) return data;
      if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      if (typeof data === "string") return Uint8Array.from(atob(data.replace(/^data:[^,]*,/, "")), (c) => c.charCodeAt(0)).buffer;
      throw new Error("playMidi takes the bytes of a .mid file: an ArrayBuffer, a Uint8Array or base64.");
    };

    return Object.freeze({
      /** Load the synthesizer and the font; call it at startup or on the first user action. */
      ready: () => load().then(() => undefined),
      /** The AudioContext the instruments play in (for scheduling with ctx.currentTime). */
      get ctx() {
        return context();
      },
      /** Its current time in seconds (0 before any sound). */
      now: () => (ctx ? ctx.currentTime : 0),
      /** The master gain node: connect it to an AnalyserNode or a MediaStreamDestination. */
      get output() {
        context();
        return out;
      },
      /** The font playing: {name, author, license, license_url, homepage}, once loaded. */
      get font() {
        return info ? { name: info.name, author: info.author, license: info.license, license_url: info.license_url, homepage: info.homepage } : null;
      },
      midi,
      /**
       * Play a MIDI keyboard (or every connected input) through the SoundFont: notes, controllers,
       * program changes and pitch bend. Call it from a user action; the user is asked once.
       * `input` is a MIDIInput, its id or part of its name. Answers {stop(), inputs}.
       */
      async connectMidi(input) {
        if (!navigator.requestMIDIAccess) throw new Error("MIDI is not available here.");
        const [access] = await Promise.all([navigator.requestMIDIAccess(), load()]);
        const wanted = (p) =>
          input == null || p === input || p.id === input || (typeof input === "string" && p.name.toLowerCase().includes(input.toLowerCase()));
        const bound = new Set();
        const onMessage = (e) => {
          const [status, a = 0, b = 0] = e.data;
          const ch = status & 15;
          switch (status & 0xf0) {
            case 0x90:
              if (b > 0) return send((s) => s.noteOn(ch, a, b, at()));
            case 0x80:
              return send((s) => s.noteOff(ch, a, at()));
            case 0xb0:
              return send((s) => s.controllerChange(ch, a, b, at()));
            case 0xc0:
              return send((s) => s.programChange(ch, a, at()));
            case 0xe0:
              return send((s) => s.pitchWheel(ch, (b << 7) | a, at()));
          }
        };
        const bind = () => {
          for (const p of access.inputs.values()) {
            if (!bound.has(p) && wanted(p)) {
              bound.add(p);
              p.addEventListener("midimessage", onMessage);
            }
          }
        };
        access.addEventListener("statechange", bind);
        bind();
        return {
          get inputs() {
            return [...bound].map((p) => p.name);
          },
          stop() {
            access.removeEventListener("statechange", bind);
            for (const p of bound) p.removeEventListener("midimessage", onMessage);
            bound.clear();
          },
        };
      },
      /** Choose the General MIDI instrument (0-127) of a channel (0-15). Channel 9 is drums. */
      program: (ch, program, time) => send((s) => s.programChange(ch, program, at(time))),
      noteOn(ch, note, velocity = 100, time) {
        const n = midi(note);
        send((s) => s.noteOn(ch, n, velocity, at(time)));
      },
      noteOff(ch, note, time) {
        const n = midi(note);
        send((s) => s.noteOff(ch, n, at(time)));
      },
      /** A note of `duration` seconds, now or at `time` (ctx time). */
      play(ch, note, duration = 0.5, velocity = 100, time) {
        const n = midi(note);
        send((s) => {
          const t = time ?? ctx.currentTime;
          s.noteOn(ch, n, velocity, { time: t });
          s.noteOff(ch, n, { time: t + duration });
        });
      },
      /** A MIDI controller: 7 volume, 10 pan, 64 sustain pedal (127 down, 0 up), 1 modulation, 91 reverb, 93 chorus. */
      cc: (ch, controller, value, time) => send((s) => s.controllerChange(ch, controller, value, at(time))),
      /** Pitch bend from -1 to 1 of the bend range (2 semitones unless bendRange changes it). */
      bend: (ch, amount, time) =>
        send((s) => s.pitchWheel(ch, Math.round(8192 + Math.max(-1, Math.min(1, amount)) * 8191), at(time))),
      bendRange: (ch, semitones) => send((s) => s.pitchWheelRange(ch, semitones)),
      /** Release every note (a panic button, or when the window loses focus). */
      allOff: () => send((s) => s.stopAll(false)),
      /** Master volume, 0 to 1. */
      volume(v) {
        context();
        out.gain.setTargetAtTime(Math.max(0, Math.min(1, Number(v) || 0)), ctx.currentTime, 0.02);
      },
      /** The font's instruments: [{bank, program, name, drums}]. */
      async presets() {
        const s = await load();
        return s.presetList.map((p) => ({ bank: p.bankMSB, program: p.program, name: p.name, drums: !!p.isDrum }));
      },
      /** Play a .mid file; answers {pause(), resume(), stop(), time, duration, paused}. */
      async playMidi(data, opts = {}) {
        const s = await load();
        song ||= new lib.Sequencer(s);
        song.loopCount = opts.loop ? 1e9 : 0;
        song.loadNewSongList([{ binary: bytesOf(data), fileName: opts.name || "song.mid" }]);
        song.play();
        const seq = song;
        return Object.freeze({
          pause: () => seq.pause(),
          resume: () => seq.play(),
          stop() {
            seq.pause();
            seq.currentTime = 0;
            s.stopAll(true);
          },
          get time() {
            return seq.currentTime;
          },
          set time(t) {
            seq.currentTime = t;
          },
          get duration() {
            return seq.duration;
          },
          get paused() {
            return seq.paused;
          },
        });
      },
    });
  })();

  // tk.speech: speaking is speechSynthesis (the system's voices, and a model's when one is in
  // use); listening is the Web Speech API served by a Whisper model. Both models are downloaded in
  // /speech (see widget_runtime.js).
  const speech = (() => {
    const synthesis = () => (typeof speechSynthesis !== "undefined" ? speechSynthesis : null);
    const voices = () =>
      new Promise(async (resolve) => {
        const ss = synthesis();
        if (!ss) return resolve([]);
        await window.__tinkerVoicesAsked;
        const list =() => ss.getVoices().map((v) => ({ name: v.name, lang: v.lang, local: v.localService, default: v.default }));
        if (ss.getVoices().length) return resolve(list());
        // Android's come from the host, whose engine can take longer to start than the wait below.
        if (ss._voicesReady) return ss._voicesReady.then(() => resolve(list()));
        const done = () => resolve(list());
        ss.addEventListener("voiceschanged", done, { once: true });
        setTimeout(done, 1500);
      });
    return Object.freeze({
      /** True where the system can speak / where a recognizer exists. */
      get canSpeak() {
        return !!synthesis();
      },
      get canListen() {
        return typeof window.SpeechRecognition === "function";
      },
      /** The voices: [{name, lang, local, default}], the model's first when a voice model is in use. */
      voices,
      /** Speak `text`; resolves when it has been said. opts: {lang, voice (name), rate, pitch, volume}. Call it from a user action. */
      async say(text, opts = {}) {
        const ss = synthesis();
        if (!ss) throw new Error("Speaking is not available here.");
        const u = new SpeechSynthesisUtterance(String(text));
        if (opts.lang) u.lang = opts.lang;
        for (const k of ["rate", "pitch", "volume"]) if (opts[k] != null) u[k] = opts[k];
        if (opts.voice) {
          if (ss._voicesReady) await ss._voicesReady;
          const v = ss.getVoices().find((x) => x.name === opts.voice) || ss.getVoices().find((x) => x.name.toLowerCase().includes(String(opts.voice).toLowerCase()));
          if (v) u.voice = v;
        }
        return new Promise((resolve, reject) => {
          u.onend = () => resolve();
          u.onerror = (e) => (e.error === "canceled" || e.error === "interrupted" ? resolve() : reject(new Error("Could not speak: " + e.error)));
          ss.speak(u);
        });
      },
      /** Stop speaking at once. */
      stop() {
        synthesis()?.cancel();
      },
      /**
       * Listen to the microphone. opts: {lang, continuous, onText(text, isFinal), onError(code, message), onEnd()}.
       * Answers {stop()}. Errors: "not-allowed", "audio-capture", "no-speech", "service-not-allowed" (no model installed yet).
       */
      listen(opts = {}) {
        const SR = window.SpeechRecognition;
        if (!SR) throw new Error("Listening is not available here.");
        const r = new SR();
        r.lang = opts.lang || "";
        r.continuous = !!opts.continuous;
        r.interimResults = true;
        r.onresult = (e) => {
          const res = e.results[e.resultIndex];
          opts.onText?.(res[0].transcript, res.isFinal);
        };
        r.onerror = (e) => opts.onError?.(e.error, e.message);
        r.onend = () => opts.onEnd?.();
        r.start();
        return { stop: () => r.stop(), abort: () => r.abort() };
      },
    });
  })();

  let toastEl, toastTimer;
  const tk = {
    synth,
    speech,
    /** Element builder: h("button", {class: "tk-btn", onclick: fn, style: {color: "red"}}, "Text", child). Strings become text nodes, never HTML. */
    h(tag, props, ...kids) {
      const el = document.createElement(tag);
      for (const [k, v] of Object.entries(props || {})) {
        if (v == null || v === false) continue;
        if (k === "class") el.className = v;
        else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
        else if (k === "text") el.textContent = v;
        else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
        else if (k in el && k !== "list") el[k] = v;
        else el.setAttribute(k, v === true ? "" : v);
      }
      el.append(...kids.flat(Infinity).filter((c) => c != null && c !== false));
      return el;
    },
    $: (sel, root = document) => root.querySelector(sel),
    $$: (sel, root = document) => [...root.querySelectorAll(sel)],
    /** Escape text for use inside an HTML string. Prefer h() or textContent. */
    esc: (s) =>
      String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]),
    clamp: (n, lo, hi) => Math.min(hi, Math.max(lo, n)),
    debounce(fn, ms = 250) {
      let t;
      return (...a) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...a), ms);
      };
    },
    /** 1536 -> "1.5 KB" */
    fmtSize(n) {
      const u = ["B", "KB", "MB", "GB", "TB"];
      let i = 0;
      n = Number(n) || 0;
      while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
      return (i ? n.toFixed(n < 10 ? 1 : 0) : n) + " " + u[i];
    },
    /** Short, locale-aware date ("Oct 11, 2026"); pass {time: true} to add the time. */
    fmtDate(d, opts = {}) {
      d = d instanceof Date ? d : new Date(d);
      if (isNaN(d)) return "";
      return d.toLocaleString(undefined, {
        year: "numeric", month: "short", day: "numeric",
        ...(opts.time ? { hour: "2-digit", minute: "2-digit" } : {}),
      });
    },
    /** Brief message at the bottom of the screen. */
    toast(msg, ms = 2200) {
      if (!toastEl) toastEl = tk.h("div", { class: "tk-toast" });
      toastEl.textContent = msg;
      document.body.append(toastEl);
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toastEl.remove(), ms);
    },
    /** Wrap fn so a failure goes to tinker.reportError(err, where) and a short toast; the result is a function with fn's arguments. Use it for every handler and the startup call. safe(fn) and safe(fn, where) work too. */
    safe(where, fn) {
      if (typeof where === "function") [where, fn] = [typeof fn === "string" ? fn : where.name || "", where];
      return (...a) => {
        const fail = (e) => {
          report(e, where);
          tk.toast("Something went wrong.");
        };
        try {
          const r = fn(...a);
          return r && typeof r.then === "function" ? r.catch(fail) : r;
        } catch (e) {
          fail(e);
        }
      };
    },
    /** addEventListener with safe(): tk.on(el, "click", fn, "what it does"). */
    on(el, type, fn, where = type) {
      el.addEventListener(type, tk.safe(where, fn));
    },
    /** Keyboard shortcuts: tk.keys({Enter: fn, Escape: fn, "ctrl+z": fn, ArrowLeft: fn}). Ignored while typing in a field unless the key is Enter or Escape. */
    keys(map) {
      addEventListener("keydown", (e) => {
        const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
        const name = (e.ctrlKey || e.metaKey ? "ctrl+" : "") + (e.shiftKey && e.key.length > 1 ? "shift+" : "") + e.key;
        const fn = map[name] || map[name.toLowerCase()];
        if (!fn || (typing && e.key !== "Enter" && e.key !== "Escape" && !e.ctrlKey && !e.metaKey)) return;
        e.preventDefault();
        tk.safe("key " + name, fn)(e);
      });
    },
    /** Persistent state: const s = await tk.store("notes", {items: []}); s.data.items.push(x); s.save(). Saves are debounced and answer a promise that settles once written (failures are reported, never thrown); data is the stored value or a copy of the default. */
    async store(key, init) {
      let data;
      try {
        data = bridge ? await bridge.storage.get(key) : JSON.parse(localStorage.getItem("tk:" + key));
      } catch (e) {
        report(e, "load " + key);
      }
      if (data == null) data = structuredClone(init);
      const write = async () => {
        try {
          if (bridge) await bridge.storage.set(key, data);
          else localStorage.setItem("tk:" + key, JSON.stringify(data));
        } catch (e) {
          report(e, "save " + key);
        }
      };
      // Debounced, but every caller gets a promise (apps write `s.save().catch(...)`).
      let timer, waiting = [];
      const save = () =>
        new Promise((done) => {
          waiting.push(done);
          clearTimeout(timer);
          timer = setTimeout(() => {
            const settle = waiting;
            waiting = [];
            write().then(() => settle.forEach((f) => f()));
          }, 200);
        });
      return { data, save, saveNow: write };
    },
  };
  // Configurable, so an app's own `const tk = window.tk` shadows it instead of failing to load.
  Object.defineProperty(window, "tk", { value: Object.freeze(tk), configurable: true });
  // Apps often call these bare (jQuery habit); give them the kit's unless the app has its own.
  for (const name of ["$", "$$", "toast"]) if (!(name in window)) window[name] = tk[name];
})();
