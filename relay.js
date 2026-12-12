// SoapMaster Mobile — encrypted phone-to-desktop handoff.
//
// The phone and the clinic computer share only a short code. From that code
// both sides derive (PBKDF2) an AES-256-GCM key and a relay channel name, so
// the relay (ntfy.sh, a free public pub/sub service) only ever carries
// ciphertext on a channel nobody else can guess. Nothing here needs an account.

const RELAY_BASE   = "https://ntfy.sh";
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O, 1/I/L
const CODE_LENGTH  = 8;
const KDF_SALT     = "soapmaster-handoff-v1";
const KDF_ROUNDS   = 200000;
const CHUNK_CHARS  = 3000;  // ntfy turns bodies over 4096 bytes into attachments
const RELAY_SINCE  = "12h"; // ntfy.sh keeps messages about 12 hours

const SMRelay = (() => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  // The last character is a check digit over the first seven, so a typo on
  // the clinic computer is caught at once instead of silently opening an
  // empty channel that never receives anything.
  function checkChar(body) {
    let sum = 0;
    for (let i = 0; i < body.length; i++) sum += (i + 1) * CODE_ALPHABET.indexOf(body[i]);
    return CODE_ALPHABET[sum % CODE_ALPHABET.length];
  }

  function newCode() {
    const out = [];
    const buf = new Uint32Array(CODE_LENGTH - 1);
    crypto.getRandomValues(buf);
    for (const n of buf) out.push(CODE_ALPHABET[n % CODE_ALPHABET.length]);
    const body = out.join("");
    return body + checkChar(body);
  }

  // Accepts what a person types: spaces, dashes, lower case. Returns "" when
  // the code cannot be valid.
  function normaliseCode(raw) {
    const c = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (c.length !== CODE_LENGTH) return "";
    for (const ch of c) if (!CODE_ALPHABET.includes(ch)) return "";
    if (checkChar(c.slice(0, -1)) !== c.slice(-1)) return "";
    return c;
  }

  function prettyCode(code) {
    return code.slice(0, 4) + "-" + code.slice(4);
  }

  function toHex(bytes) {
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  }

  function b64(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }

  function unb64(str) {
    const s = atob(str);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  const channelCache = new Map();

  async function deriveChannel(code) {
    if (channelCache.has(code)) return channelCache.get(code);
    const base = await crypto.subtle.importKey("raw", enc.encode(code), "PBKDF2", false, ["deriveBits"]);
    const bits = new Uint8Array(await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: enc.encode(KDF_SALT), iterations: KDF_ROUNDS },
      base, 384));
    const key = await crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-GCM", false, ["encrypt", "decrypt"]);
    const topic = "smh_" + toHex(bits.slice(32, 48));
    const ch = { key, topic };
    channelCache.set(code, ch);
    return ch;
  }

  async function streamBytes(bytes, transform) {
    const stream = new Blob([bytes]).stream().pipeThrough(transform);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function seal(key, obj) {
    let data = enc.encode(JSON.stringify(obj));
    let z = 0;
    if (typeof CompressionStream === "function") {
      data = await streamBytes(data, new CompressionStream("gzip"));
      z = 1;
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data));
    return { z, iv: b64(iv), ct: b64(ct) };
  }

  async function open(key, sealed) {
    const pt = new Uint8Array(await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64(sealed.iv) }, key, unb64(sealed.ct)));
    const data = sealed.z ? await streamBytes(pt, new DecompressionStream("gzip")) : pt;
    return JSON.parse(dec.decode(data));
  }

  // Send one note. Returns the number of relay messages used.
  async function send(code, note) {
    const { key, topic } = await deriveChannel(code);
    const sealed = await seal(key, note);
    const body = sealed.z + "." + sealed.iv + "." + sealed.ct;
    const id = toHex(crypto.getRandomValues(new Uint8Array(6)));
    const n = Math.ceil(body.length / CHUNK_CHARS);
    for (let i = 0; i < n; i++) {
      const piece = JSON.stringify({ v: 1, id, i, n, d: body.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS) });
      let res;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        res = await fetch(`${RELAY_BASE}/${topic}`, { method: "POST", body: piece, signal: controller.signal });
      } catch (e) {
        throw new Error(e.name === "AbortError"
          ? "the relay (ntfy.sh) didn't answer within 20 seconds. Check the phone's signal and try again."
          : "couldn't reach the relay (ntfy.sh). Check the phone's internet connection.");
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        const t = await res.text().catch(() => "");
        throw new Error(`relay refused the note (HTTP ${res.status}${t ? ": " + t.slice(0, 120) : ""})`);
      }
    }
    return n;
  }

  // Desktop side. Calls onNote(note, meta) for each complete note, oldest
  // first, and onStatus(text, kind) as the connection changes. Returns a stop().
  function listen(code, { onNote, onStatus }) {
    let stopped = false;
    let es = null;
    let pollTimer = null;
    let lastId = "";
    const seen = new Set();          // relay message ids already handled
    const partial = new Map();       // note id -> { n, parts[], time }
    let channel = null;

    async function handleMessage(m) {
      if (!m || m.event !== "message" || seen.has(m.id)) return;
      seen.add(m.id);
      lastId = m.id;
      let p;
      try { p = JSON.parse(m.message); } catch { return; }
      if (!p || p.v !== 1 || typeof p.d !== "string") return;
      let entry = partial.get(p.id);
      if (!entry) { entry = { n: p.n, parts: new Array(p.n), time: m.time }; partial.set(p.id, entry); }
      entry.parts[p.i] = p.d;
      if (entry.parts.filter(x => x !== undefined).length < entry.n) return;
      partial.delete(p.id);
      const [z, iv, ct] = entry.parts.join("").split(".");
      try {
        const note = await open(channel.key, { z: Number(z), iv, ct });
        onNote(note, { id: p.id, relayTime: entry.time * 1000 });
      } catch (e) {
        console.warn("[SoapMaster] could not open a note:", e);
      }
    }

    async function poll() {
      const since = lastId || RELAY_SINCE;
      const res = await fetch(`${RELAY_BASE}/${channel.topic}/json?poll=1&since=${encodeURIComponent(since)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try { await handleMessage(JSON.parse(line)); } catch {}
      }
    }

    function startPolling() {
      if (pollTimer || stopped) return;
      onStatus("Connected (checking every 15 seconds)", "ok");
      pollTimer = setInterval(() => {
        poll().then(() => onStatus("Connected (checking every 15 seconds)", "ok"))
              .catch(() => onStatus("Can't reach the relay right now. Retrying…", "warn"));
      }, 15000);
    }

    function startStream() {
      if (stopped || typeof EventSource !== "function") { startPolling(); return; }
      let errors = 0;
      es = new EventSource(`${RELAY_BASE}/${channel.topic}/sse?since=${encodeURIComponent(lastId || RELAY_SINCE)}`);
      es.onopen = () => {
        errors = 0;
        onStatus("Connected. New notes appear here automatically.", "ok");
        // ntfy can take a few seconds to make a just-sent message visible to
        // ?since=, so a note sent moments before this page connected could
        // fall between the first poll and the live stream. Look once more.
        setTimeout(() => { if (!stopped) poll().catch(() => {}); }, 5000);
      };
      es.onmessage = (ev) => { try { handleMessage(JSON.parse(ev.data)); } catch {} };
      es.onerror = () => {
        errors += 1;
        if (errors >= 3) {        // a proxy that breaks streaming: fall back to polling
          es.close(); es = null;
          startPolling();
        } else {
          onStatus("Reconnecting…", "warn");
        }
      };
    }

    (async () => {
      onStatus("Unlocking…", "busy");
      channel = await deriveChannel(code);
      try {
        await poll();
      } catch (e) {
        onStatus("Can't reach the relay (ntfy.sh). This network may block it.", "error");
      }
      if (!stopped) startStream();
    })();

    return {
      checkNow: () => channel && poll().catch(() => {}),
      stop() {
        stopped = true;
        if (es) es.close();
        clearInterval(pollTimer);
      },
    };
  }

  return { newCode, normaliseCode, prettyCode, send, listen, _seal: seal, _open: open, _derive: deriveChannel };
})();
