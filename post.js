// The plus button: adding an event, a task or an update from the phone.
//
// Everything is locked on the phone with a key that comes with the tasks, then handed to the
// service in ../notify/, which shows it to the team at once. The build saves it in the vault.

const PIECE = 1 << 20; // photos and videos go up in pieces, so a dropped connection costs little
const MAX_FILE = 60e6, MAX_FILES = 10, SIDE = 2000;
const text = new TextEncoder();
const b64 = (buf) => { let s = ""; for (const c of new Uint8Array(buf)) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const VIDEOS = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm" };

let sealed = null; // [key as text, key]
async function sealKey(k) {
  if (sealed?.[0] !== k) sealed = [k, await crypto.subtle.importKey("raw", unb64(k), "AES-GCM", false, ["encrypt", "decrypt"])];
  return sealed[1];
}
async function lock(key, bytes, about) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: text.encode(about) }, key, bytes));
  const out = new Uint8Array(12 + box.length);
  out.set(iv); out.set(box, 12);
  return out;
}
const unlock = (key, b, about) => crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12), additionalData: text.encode(about) }, key, b.slice(12));

// ---- Photos and videos ---------------------------------------------------

const jpeg = (canvas, q) => new Promise((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error("no picture"))), "image/jpeg", q));
function draw(source, w, h, side) {
  const k = Math.min(1, side / Math.max(w, h)), c = document.createElement("canvas");
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext("2d").drawImage(source, 0, 0, c.width, c.height);
  return c;
}
const soon = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("too slow")), ms))]);
const event = (n, name) => new Promise((ok, no) => { n.addEventListener(name, ok, { once: true }); n.addEventListener("error", () => no(new Error("can't read it")), { once: true }); });

// Drawing a photo again makes it a sensible size and drops where it was taken.
async function photo(file) {
  const img = new Image();
  img.src = URL.createObjectURL(file);
  try {
    await img.decode();
    const c = draw(img, img.naturalWidth, img.naturalHeight, SIDE);
    return { kind: "photo", type: "image/jpeg", w: c.width, h: c.height, main: await jpeg(c, .86) };
  } finally { URL.revokeObjectURL(img.src); }
}
async function video(file) {
  const type = Object.values(VIDEOS).includes(file.type) ? file.type : VIDEOS[file.name.split(".").pop().toLowerCase()];
  if (!type) throw new Error("this kind of video isn't supported");
  if (file.size > MAX_FILE) throw new Error(`it is ${Math.round(file.size / 1e6)} MB and the limit is ${MAX_FILE / 1e6} MB. Trim it in Photos first`);
  const out = { kind: "video", type, w: 1280, h: 720, seconds: 0, main: file, poster: null };
  const v = document.createElement("video");
  v.muted = true; v.playsInline = true; v.preload = "auto";
  v.src = URL.createObjectURL(file);
  try { // a still from the video, to show before it plays. It can do without one.
    v.load();
    await soon(event(v, "loadeddata"), 8000);
    Object.assign(out, { w: v.videoWidth, h: v.videoHeight, seconds: Math.round(v.duration) || 0 });
    const there = event(v, "seeked");
    v.currentTime = Math.min(1, v.duration / 3 || 0);
    await soon(there, 5000);
    out.poster = await jpeg(draw(v, out.w, out.h, 1280), .8);
  } catch { /* no still */ }
  finally { URL.revokeObjectURL(v.src); v.removeAttribute("src"); v.load(); }
  return out;
}

export function posting({ $, el, store, service, people, usual, day, changed, posted }) {
  let waiting = []; // what the service holds: [{ id, kind, at, d, files }]
  let form = null;

  async function call(path, { json, bytes, tries = 1, ms = 20000 } = {}) {
    for (let i = 1; ; i++) {
      const n = service();
      if (!n?.seal) throw new Error("not ready");
      try {
        const r = await fetch(n.url + path, { method: json || bytes ? "POST" : "GET", body: json ? JSON.stringify(json) : bytes, cache: "no-store",
          headers: { authorization: `Bearer ${n.join}`, ...(json && { "content-type": "application/json" }), ...(bytes && { "content-type": "application/octet-stream" }) }, signal: AbortSignal.timeout(ms) });
        if (r.ok) return r;
        const why = (await r.json().catch(() => ({}))).error;
        throw Object.assign(new Error(why || `HTTP ${r.status}`), { final: r.status < 500, why });
      } catch (e) {
        if (e.final || i >= tries) throw e;
        await new Promise((ok) => setTimeout(ok, 1500 * i));
      }
    }
  }

  // ---- Reading what others added -----------------------------------------

  async function open(list) {
    const n = service(), out = [];
    if (!n?.seal) return out;
    const key = await sealKey(n.seal);
    for (const p of list) {
      try { out.push({ ...p, d: JSON.parse(new TextDecoder().decode(await unlock(key, unb64(p.box), p.id))) }); }
      catch { /* locked with an older team code */ }
    }
    return out;
  }
  // The locked list is kept on the phone, so it also shows with no signal.
  async function load(fresh) {
    if (fresh) try { store.set("posts", JSON.stringify((await (await call("/posts")).json()).posts)); } catch { /* use the last one */ }
    try { waiting = await open(JSON.parse(store.get("posts")) || []); } catch { waiting = []; }
  }

  async function file(id, index) {
    const p = waiting.find((x) => x.id === id), key = await sealKey(service().seal), whole = [];
    if (!p) throw new Error("gone");
    for (let n = 0; n < p.files[index].parts; n++) {
      const r = await call(`/part?id=${id}&file=${index}&part=${n}`, { tries: 3, ms: 60000 });
      whole.push(await unlock(key, new Uint8Array(await r.arrayBuffer()), `${id}/${index}/${n}`));
    }
    return whole;
  }

  // The tasks and updates from the vault, plus whatever isn't in there yet.
  function merge(data) {
    const known = new Set([...data.tasks, ...(data.updates || [])].map((x) => x.id));
    const own = mine();
    const extra = waiting.filter((p) => !known.has(p.id)).sort((a, b) => b.at - a.at);
    const undo = (p) => (own[p.id] ? () => remove(p.id) : null);
    return {
      ...data,
      tasks: [...data.tasks, ...extra.filter((p) => p.kind !== "update").map((p) => {
        const at = p.d.date ? p.d.date + (p.d.time ? `T${p.d.time}` : "") : null, meeting = p.kind === "event" && p.d.time;
        return { id: p.id, path: null, title: p.d.title, status: "open", priority: p.d.high ? "high" : "normal", due: meeting ? null : at, scheduled: meeting ? at : null, completed: null,
          tags: p.d.people || [], projects: [], contexts: [], estimate: null, recurrence: null, doneDays: [], skippedDays: [], by: p.d.by, note: p.d.text || "", undo: undo(p) };
      })],
      updates: [...extra.filter((p) => p.kind === "update").map((p) => ({
        id: p.id, title: p.d.title, by: p.d.by, date: p.d.day, text: p.d.text || "", undo: undo(p),
        shots: (p.d.shots || []).map((s) => ({ ...s, file: `${p.id}/${s.file}`, poster: s.poster == null ? null : `${p.id}/${s.poster}` })),
      })), ...(data.updates || [])],
    };
  }

  // ---- Taking it back ------------------------------------------------------

  // Only this phone knows the secret for what it added.
  function mine(id, secret) {
    let m = {};
    try { m = JSON.parse(store.get("mine")) || {}; } catch { /* none */ }
    if (id) {
      if (secret) m[id] = secret; else delete m[id];
      store.set("mine", JSON.stringify(Object.fromEntries(Object.entries(m).slice(-100))));
    }
    return m;
  }
  async function remove(id) {
    const { ok } = await (await call("/remove", { json: { id, secret: mine()[id] }, tries: 2 })).json();
    if (!ok) throw new Error("It is saved in the vault now, so delete the note there.");
    mine(id, null);
    await load(true);
    changed();
  }
  // Asks once more before deleting.
  function undoButton(undo, cls, after) {
    const b = el("button", { type: "button", class: cls }, "Delete");
    let sure = false;
    b.addEventListener("click", async () => {
      if (!sure) { sure = true; b.textContent = "Tap again to delete"; return; }
      b.disabled = true; b.textContent = "Deleting";
      try { await undo(); after?.(); }
      catch (e) { b.disabled = false; sure = false; b.textContent = /vault/.test(e.message) ? e.message : "Couldn't delete it. Tap to try again."; }
    });
    return b;
  }

  // ---- The form ------------------------------------------------------------

  function build() {
    let kind = "event", files = [], sending = false;
    const label = (t, input, extra) => el("label", { class: "field" }, el("span", {}, t, extra && el("i", {}, extra)), input);
    const title = el("input", { type: "text", maxlength: "100", required: true, autocomplete: "off", enterkeyhint: "done" });
    const date = el("input", { type: "date" }), time = el("input", { type: "time" });
    const words = el("textarea", { rows: "3", maxlength: "4000" });
    const high = el("input", { type: "checkbox" });
    const from = el("select", { required: true });
    const who = el("div", { class: "who", role: "group", "aria-label": "Who it is for" });
    const picker = el("input", { type: "file", accept: "image/*,video/*", multiple: true, class: "sr" });
    const thumbs = el("div", { class: "thumbs" });
    const msg = el("p", { class: "msg", role: "status" });
    const go = el("button", { class: "btn", type: "submit" });
    const dateLabel = label("Date", date), textLabel = label("Notes", words, " (optional)");
    const say = (t, bad) => { msg.textContent = t; msg.classList.toggle("bad", !!bad); };

    const kinds = [["event", "Event"], ["task", "Task"], ["update", "Update"]].map(([k, t]) => {
      const b = el("button", { type: "button", "data-kind": k }, t);
      b.addEventListener("click", () => { if (!sending) set(k); });
      return b;
    });
    const planned = el("div", { class: "planned" },
      el("div", { class: "pair" }, dateLabel, label("Time", time, " (optional)")),
      el("div", { class: "field" }, el("span", {}, "Who", el("i", {}, " (nobody picked means everyone)")), who),
      el("label", { class: "choice" }, high, el("span", {}, el("b", {}, "High priority"), el("span", {}, "Marked with a red !"))));
    const media = el("div", { class: "media" }, thumbs, el("label", { class: "btn quiet pickfile" }, picker, el("span", {}, "Add photos or videos")),
      el("p", { class: "about" }, "Up to 10. Videos up to 60 MB each. Nothing under NDA or export controlled."));

    function set(k) {
      kind = k;
      for (const b of kinds) b.setAttribute("aria-pressed", String(b.dataset.kind === k));
      planned.hidden = k === "update"; media.hidden = k !== "update";
      date.required = k === "event";
      dateLabel.querySelector("span").replaceChildren(k === "task" ? "Due" : "Date", ...(k === "task" ? [el("i", {}, " (optional)")] : []));
      textLabel.querySelector("span").firstChild.textContent = k === "update" ? "Words" : "Notes";
      go.textContent = { event: "Add event", task: "Add task", update: "Post update" }[k];
      say("");
    }
    function team() {
      const names = [...people()].sort((a, b) => a.localeCompare(b)), was = from.value || store.get("me") || usual() || "";
      from.replaceChildren(el("option", { value: "" }, "Choose your name"), ...names.map((p) => el("option", { value: p }, p)));
      from.value = names.includes(was) ? was : "";
      const on = new Set([...who.querySelectorAll('[aria-pressed="true"]')].map((b) => b.dataset.name));
      who.replaceChildren(...names.map((p) => {
        const b = el("button", { type: "button", "data-name": p, "aria-pressed": String(on.has(p)) }, `#${p}`);
        b.addEventListener("click", () => b.setAttribute("aria-pressed", String(b.getAttribute("aria-pressed") !== "true")));
        return b;
      }));
    }
    function showThumbs() {
      thumbs.replaceChildren(...files.map((f, i) => {
        const cover = f.poster || (f.kind === "photo" ? f.main : null);
        f.url ||= cover && URL.createObjectURL(cover);
        const x = el("button", { type: "button", "aria-label": `Remove ${f.kind} ${i + 1}` }, "×");
        x.addEventListener("click", () => { if (sending) return; if (f.url) URL.revokeObjectURL(f.url); files = files.filter((o) => o !== f); showThumbs(); });
        return el("div", {}, f.url ? el("img", { src: f.url, alt: "" }) : null, f.kind === "video" ? el("span", { class: "play", "aria-hidden": "true" }) : null, x);
      }));
      media.querySelector(".pickfile span").textContent = files.length ? "Add more" : "Add photos or videos";
    }
    picker.addEventListener("change", async () => {
      const list = [...picker.files];
      picker.value = "";
      if (!list.length) return;
      let bad = files.length + list.length > MAX_FILES ? `Only ${MAX_FILES} fit in one update, so some were left out.` : "";
      go.disabled = true;
      for (const f of list.slice(0, MAX_FILES - files.length)) {
        say("Getting them ready");
        const film = f.type.startsWith("video/") || VIDEOS[f.name.split(".").pop().toLowerCase()];
        try { files.push(await (film ? video(f) : photo(f))); showThumbs(); }
        catch (e) { bad = `Couldn't add "${f.name}"${/MB|supported/.test(e.message) ? `: ${e.message}.` : ". Try another one."}`; }
      }
      go.disabled = false;
      say(bad, !!bad);
    });

    async function send() {
      const id = (send.id ||= crypto.randomUUID()), secret = (send.secret ||= b64(crypto.getRandomValues(new Uint8Array(18))));
      const key = await sealKey(service().seal);
      const d = { title: title.value.replace(/\s+/g, " ").trim(), by: from.value, text: words.value.trim() }, blobs = [];
      if (kind === "update") {
        const add = (b) => blobs.push(b) - 1;
        d.day = day.today();
        d.shots = files.map((f) => ({ kind: f.kind, type: f.type, w: f.w, h: f.h, seconds: f.seconds, bytes: f.main.size, file: add(f.main), poster: f.poster ? add(f.poster) : null }));
      } else Object.assign(d, { date: date.value, time: date.value ? time.value : "", people: [...who.querySelectorAll('[aria-pressed="true"]')].map((b) => b.dataset.name), high: high.checked });
      const parts = blobs.map((b) => Math.max(1, Math.ceil(b.size / PIECE))), all = parts.reduce((a, b) => a + b, 0);
      const sent = await call("/post", { tries: 3, json: { id, secret, kind, by: d.by, title: d.title, people: d.people, date: d.date, time: d.time, box: b64(await lock(key, text.encode(JSON.stringify(d)), id)), files: parts.map((n) => ({ parts: n })) } });
      mine(id, secret);
      if (blobs.length && (await sent.json()).ready) return d; // an earlier try got through after all
      let done = 0;
      for (const [f, b] of blobs.entries()) for (let n = 0; n < parts[f]; n++) {
        const piece = new Uint8Array(await b.slice(n * PIECE, (n + 1) * PIECE).arrayBuffer());
        await call(`/part?id=${id}&file=${f}&part=${n}`, { tries: 4, ms: 90000, bytes: await lock(key, piece, `${id}/${f}/${n}`) });
        say(`Sending, ${Math.round((++done / all) * 100)}%. Keep the app open.`);
      }
      if (all) await call("/ready", { json: { id }, tries: 4 });
      return d;
    }

    const f = el("form", { class: "adder" }, el("div", { class: "kinds", role: "group", "aria-label": "What to add" }, kinds),
      label("Title", title), planned, media, textLabel, label("Your name", from), go, msg);
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (sending || !title.value.trim()) return;
      if (kind === "update" && !files.length && !words.value.trim()) return say("Add a photo, a video or some words.", true);
      sending = true; go.disabled = true; say("Sending");
      try {
        const d = await send(), was = kind;
        store.set("me", d.by);
        for (const x of files) if (x.url) URL.revokeObjectURL(x.url);
        form = null; // the next one starts empty
        await load(true);
        $("adder").close();
        posted(was, d);
      } catch (err) { say(err.why ? `Couldn't add it: ${err.why}.` : "Couldn't send it. Check your connection and try again. Nothing you typed is lost.", true); }
      finally { sending = false; go.disabled = false; }
    });
    // Changing anything after a failed try makes it a new post, so the two don't mix.
    f.addEventListener("input", () => { send.id = send.secret = null; });
    f.addEventListener("click", (e) => { if (!sending && e.target.closest(".who, .thumbs, .kinds")) send.id = send.secret = null; });
    return { f, set, team, date };
  }

  function start(view) {
    const isNew = !form;
    form ||= build();
    form.team();
    if (isNew) { form.set(view === "updates" ? "update" : "event"); if (view === "calendar") form.date.value = day.picked(); }
    $("adder").replaceChildren(el("div", { class: "sheet-top" }, el("h2", { id: "adder-title" }, "Add to Orynth"),
      el("button", { type: "button", class: "close", "aria-label": "Close", onclick: () => $("adder").close() }, "×")), form.f);
    $("adder").showModal();
    $("adder").scrollTop = 0;
  }
  $("adder").addEventListener("click", (e) => { if (e.target === $("adder")) $("adder").close(); });
  return { load, merge, file, start, undoButton, canPost: () => !!service()?.seal };
}
