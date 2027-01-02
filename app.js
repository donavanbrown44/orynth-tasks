import { swarm } from "./swarm.js";
import { notifications } from "./notify.js";
import { posting } from "./post.js";

const $ = (id) => document.getElementById(id);

// ---- Small helpers -------------------------------------------------------

// Builds elements with textContent only, so nothing typed in a note runs as HTML.
function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  n.append(...kids.flat().filter((x) => x != null && x !== false));
  return n;
}
function mark(cls) {
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("class", cls);
  s.setAttribute("aria-hidden", "true");
  const u = document.createElementNS(ns, "use");
  u.setAttribute("href", "#mark");
  s.append(u);
  return s;
}
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ } },
};

// ---- Dates (always the phone's own day) ----------------------------------

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromYmd = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const today = () => ymd(new Date());
const daysBetween = (a, b) => Math.round((fromYmd(b) - fromYmd(a)) / 864e5);
const fmt = (d, o) => new Intl.DateTimeFormat("en-US", o).format(d);
const longDay = (s) => fmt(fromYmd(s), { weekday: "long", month: "long", day: "numeric", ...(s.slice(0, 4) !== today().slice(0, 4) && { year: "numeric" }) });

// "2027-01-04" is a day. With a time it is a moment, shown in local time.
function when(v) {
  if (!v) return null;
  if (v.length <= 10) return { day: v, time: null };
  const d = new Date(v.replace(" ", "T"));
  if (isNaN(d)) return { day: v.slice(0, 10), time: null };
  return { day: ymd(d), time: fmt(d, { hour: "numeric", minute: "2-digit" }) };
}
function relative(day) {
  const n = daysBetween(today(), day);
  if (n === 0) return "Today";
  if (n === 1) return "Tomorrow";
  if (n === -1) return "1 day late";
  return n < 0 ? `${-n} days late` : `In ${n} days`;
}

// ---- Team code and stored key --------------------------------------------

const KDF = { salt: "orynth-tasks-v1", iterations: 600000 }; // must match build.mjs

async function deriveKey(code) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey("raw", enc.encode(code), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: enc.encode(KDF.salt), iterations: KDF.iterations },
    base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
}
// The phone keeps a key that can't be read back out, never the code itself.
function keyDb(mode, fn) {
  return new Promise((res, rej) => {
    const o = indexedDB.open("orynth-tasks", 1);
    o.onupgradeneeded = () => o.result.createObjectStore("k");
    o.onerror = () => rej(o.error);
    o.onsuccess = () => {
      const t = o.result.transaction("k", mode);
      const r = fn(t.objectStore("k"));
      t.oncomplete = () => { res(r?.result); o.result.close(); };
      t.onerror = () => rej(t.error);
    };
  });
}
const loadKey = () => keyDb("readonly", (s) => s.get("key")).catch(() => null);
const saveKey = (k) => keyDb("readwrite", (s) => s.put(k, "key")).catch(() => {});
const dropKey = () => keyDb("readwrite", (s) => s.delete("key")).catch(() => {});

const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function decrypt(key, box) {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(box.iv) }, key, bytes(box.data));
  return JSON.parse(new TextDecoder().decode(plain));
}
async function fetchBox() {
  const r = await fetch(`tasks.enc?t=${Date.now()}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return { box: await r.json(), offline: r.headers.get("x-from-cache") === "1" };
}

// ---- State ---------------------------------------------------------------

let vault = null; // what the build published. `data` adds what the team posted since.
let key = null, data = null, lastIv = null, checkedAt = null, offline = false, busy = false;
const VIEWS = { due: "Due", calendar: "Calendar", updates: "Updates" };
// A tapped notification opens the app at ./?view=...
const asked = new URLSearchParams(location.search).get("view");
if (asked) history.replaceState(null, "", location.pathname);
let view = [asked, store.get("view")].find((v) => VIEWS[v]) || "due";
let tag = store.get("tag");
let tagShown = false; // the saved tag is scrolled into view once, on opening
let month = today().slice(0, 7), picked = today(), shownDay = today();

const isDone = (t) => t.status === "done" || t.status === "cancelled";
const tasks = () => data.tasks.filter((t) => !tag || t.tags.includes(tag));

// ---- Repeating tasks -----------------------------------------------------

const utc = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
function repeats(t, from, to) {
  try {
    const start = /DTSTART[^:]*:(\d{4})(\d{2})(\d{2})/.exec(t.recurrence);
    const first = start ? start.slice(1).join("-") : when(t.scheduled || t.due)?.day;
    const rule = t.recurrence.replace(/DTSTART[^;\n]*[;\n]?/, "").replace(/^RRULE:/, "").trim();
    if (!first || !rule) return [];
    const { RRule } = window.rrule;
    return new RRule({ ...RRule.parseString(rule), dtstart: utc(first) })
      .between(utc(from), utc(to), true)
      .map((d) => d.toISOString().slice(0, 10))
      .filter((d) => !t.skippedDays.includes(d));
  } catch { return []; }
}

// The next date of a repeating task with no deadline, so it lists under that day and
// moves on by itself.
function nextDate(t) {
  if (!t.recurrence || t.due) return null;
  const end = new Date(); end.setFullYear(end.getFullYear() + 1);
  const day = repeats(t, today(), ymd(end)).find((d) => !t.doneDays.includes(d));
  return day ? { day, time: when(t.scheduled)?.time } : null;
}

// Everything on the calendar between two days: { day: [{t, kind, done, time}] }
function events(from, to) {
  const map = {};
  const put = (day, e) => { if (day >= from && day <= to) (map[day] ||= []).push(e); };
  for (const t of tasks()) {
    const due = when(t.due), sch = when(t.scheduled);
    if (due) put(due.day, { t, kind: "due", done: isDone(t), time: due.time });
    if (t.recurrence) {
      for (const d of repeats(t, from, to)) put(d, { t, kind: "work", done: t.doneDays.includes(d), time: sch?.time });
    } else if (sch && sch.day !== due?.day) {
      put(sch.day, { t, kind: "work", done: isDone(t), time: sch.time });
    }
  }
  const rank = (e) => (e.done ? 2 : 0) + (e.kind === "due" ? 0 : 1);
  for (const d in map) map[d].sort((a, b) => rank(a) - rank(b) || a.t.title.localeCompare(b.t.title));
  return map;
}

// ---- Rendering -----------------------------------------------------------

const PRI = { high: 0, normal: 1, low: 2, none: 3 };
const STATUS = { "in-progress": "In progress", open: "Open", none: "No status", done: "Done", cancelled: "Cancelled" };
const label = (s) => STATUS[s] || s.charAt(0).toUpperCase() + s.slice(1).replace(/-/g, " ");

function facts(t, extra = []) {
  const f = [...extra];
  if (t.priority === "high" && !isDone(t)) f.push(el("strong", {}, "High priority"));
  if (!["open", "none", "done"].includes(t.status)) f.push(label(t.status));
  for (const g of t.tags) if (g !== tag) f.push(el("span", { class: "tag" }, `#${g}`));
  return f.length ? el("span", { class: "facts" }, f.map((x) => (typeof x === "string" ? el("span", {}, x) : x))) : null;
}
function row(t, extra, done = isDone(t)) {
  const urgent = t.priority === "high" && !done;
  return el("li", {}, el("button", { type: "button", class: `task${done ? " done" : ""}`, onclick: () => openSheet(t) },
    el("span", { class: "name" }, urgent && el("span", { class: "urgent", "aria-hidden": "true" }, "!"), el("span", {}, t.title)), facts(t, extra)));
}

function renderDue() {
  const open = tasks().filter((t) => !isDone(t));
  const byDay = {};
  const dates = new Map(open.map((t) => [t, when(t.due) || nextDate(t)]));
  for (const t of open) if (dates.get(t)) (byDay[dates.get(t).day] ||= []).push(t);
  const now = today();
  const out = [];
  for (const d of Object.keys(byDay).sort()) {
    const date = fromYmd(d);
    byDay[d].sort((a, b) => (PRI[a.priority] ?? 1) - (PRI[b.priority] ?? 1) || a.title.localeCompare(b.title));
    out.push(el("section", { class: `day${d < now ? " late" : d === now ? " now" : ""}` },
      el("h2", { "aria-label": `${longDay(d)}, ${relative(d)}` },
        el("span", { class: "num" }, String(date.getDate())),
        el("span", { class: "sub" }, el("b", {}, fmt(date, { month: "long" })), fmt(date, { weekday: "long" }))),
      el("div", { class: "stack" },
        el("p", { class: "rel", "aria-hidden": "true" }, relative(d)),
        el("ul", {}, byDay[d].map((t) => row(t, dates.get(t).time ? [dates.get(t).time] : []))))));
  }
  const loose = open.filter((t) => !dates.get(t)).sort((a, b) => (a.scheduled || "9").localeCompare(b.scheduled || "9"));
  if (!out.length && !loose.length) {
    out.push(el("div", { class: "empty" }, mark("empty-mark found"),
      el("h2", {}, tag ? `Nothing open for #${tag}` : "Nothing open"),
      el("p", {}, posts.canPost() ? "Tap the plus to add an event or a task." : "New tasks show up here a few minutes after someone adds them in TaskNotes.")));
  }
  if (loose.length) {
    out.push(el("section", { class: "loose" }, el("h2", {}, "No deadline"),
      el("ul", {}, loose.map((t) => row(t, t.scheduled ? [`Planned for ${fmt(fromYmd(when(t.scheduled).day), { month: "short", day: "numeric" })}`] : [])))));
  }
  const cut = new Date(); cut.setDate(cut.getDate() - 14);
  const recent = tasks().filter((t) => isDone(t) && t.completed && t.completed >= ymd(cut))
    .sort((a, b) => b.completed.localeCompare(a.completed));
  if (recent.length) {
    out.push(el("details", { class: "recent" }, el("summary", {}, `Done in the last two weeks (${recent.length})`),
      el("ul", {}, recent.map((t) => row(t)))));
  }
  $("view").replaceChildren(...out);
}

function renderCalendar() {
  const [y, m] = month.split("-").map(Number);
  const first = new Date(y, m - 1, 1);
  const start = new Date(y, m - 1, 1 - ((first.getDay() + 6) % 7)); // weeks start Monday, as in TaskNotes
  const weeks = Math.ceil((((first.getDay() + 6) % 7) + new Date(y, m, 0).getDate()) / 7);
  const days = Array.from({ length: weeks * 7 }, (_, i) => ymd(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)));
  const ev = events(days[0], days.at(-1));
  const now = today();
  const step = (n) => { const d = new Date(y, m - 1 + n, 1); month = ymd(d).slice(0, 7); picked = month === now.slice(0, 7) ? now : ymd(d); renderCalendar(); };

  const cells = days.map((d) => {
    const list = ev[d] || [];
    const n = (k) => list.filter((e) => !e.done && e.kind === k).length;
    const say = [longDay(d), n("due") && `${n("due")} due`, n("work") && `${n("work")} planned`].filter(Boolean).join(", ");
    return el("button", {
      type: "button", "data-day": d, "aria-label": say, "aria-pressed": String(d === picked), "aria-current": d === now ? "date" : null,
      class: `cell${d.slice(0, 7) !== month ? " out" : ""}${d < now && n("due") ? " late" : ""}`,
      onclick: () => {
        picked = d;
        if (d.slice(0, 7) !== month) month = d.slice(0, 7);
        renderCalendar();
        $("view").querySelector(`[data-day="${d}"]`)?.focus({ preventScroll: true });
      },
    }, d === now ? mark("ring") : null, el("span", { class: "n" }, String(Number(d.slice(8)))),
      el("span", { class: "pips" }, list.slice(0, 3).map((e) => el("i", { class: `${e.kind}${e.done ? " done" : ""}` })), list.length > 3 ? el("b", {}, "+") : null));
  });

  const list = (events(picked, picked)[picked]) || [];
  const group = (kind, title) => {
    const g = list.filter((e) => e.kind === kind);
    return g.length ? el("section", { class: "pick" }, el("h3", {}, el("i", { class: kind }), title), el("ul", {}, g.map((e) => row(e.t, e.time ? [e.time] : [], e.done)))) : null;
  };
  $("view").replaceChildren(
    el("div", { class: "month" },
      el("h2", {}, fmt(first, { month: "long" }), " ", el("span", {}, String(y))),
      month !== now.slice(0, 7) || picked !== now ? el("button", { type: "button", class: "link", onclick: () => { month = now.slice(0, 7); picked = now; renderCalendar(); } }, "Today") : null,
      el("button", { type: "button", class: "step", "aria-label": "Previous month", onclick: () => step(-1) }, "‹"),
      el("button", { type: "button", class: "step", "aria-label": "Next month", onclick: () => step(1) }, "›")),
    el("div", { class: "grid" }, ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((w) => el("span", { class: "wd", "aria-hidden": "true" }, w)), cells),
    el("div", { class: "agenda" }, el("h2", {}, longDay(picked)),
      list.length ? [group("due", "Due"), group("work", "Planned")] : el("p", { class: "none" }, "Nothing due or planned.")));
}

function renderTags() {
  // Everyone on the team first, then any other tag in use.
  const byName = (a, b) => a.localeCompare(b);
  const people = [...(data.people || [])].sort(byName);
  const used = data.tasks.filter((t) => !isDone(t)).flatMap((t) => t.tags).sort(byName);
  const all = [...new Set([...people, ...used])];
  if (tag && !all.includes(tag)) all.push(tag);
  $("tags").hidden = !all.length || view === "updates";
  $("tags").replaceChildren(...[null, ...all].map((g) =>
    el("button", { type: "button", "aria-pressed": String(g === tag), onclick: () => { tag = g; store.set("tag", g); render(); } }, g ? `#${g}` : "All")));
  if (!tagShown && !$("tags").hidden) {
    const show = () => $("tags").querySelector('[aria-pressed="true"]')?.scrollIntoView({ inline: "center", block: "nearest" });
    show();
    document.fonts.ready.then(show); // the buttons get wider when the font arrives
  }
  tagShown ||= !$("tags").hidden;
}

function renderSync() {
  const at = checkedAt && fmt(checkedAt, { hour: "numeric", minute: "2-digit" });
  $("sync-text").textContent = busy ? "Checking" : offline ? "Offline" : at ? `Checked ${at}` : "";
  // The site rebuilds at least daily, so an old build means publishing broke.
  const age = data ? (Date.now() - new Date(data.builtAt)) / 36e5 : 0;
  $("stale").hidden = !(offline || age > 48);
  $("stale").textContent = data && `${offline ? "No connection. " : ""}Showing tasks from ${fmt(new Date(data.builtAt), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}.`;
}

function render() {
  if (!data) return;
  $("lock").hidden = true;
  $("app").hidden = false;
  $("view-title").textContent = VIEWS[view];
  for (const b of document.querySelectorAll(".tabs button")) b.setAttribute("aria-current", b.dataset.view === view ? "page" : "false");
  renderTags();
  renderSync();
  alerts.changed();
  $("add").hidden = !alerts.ready()?.seal;
  if (view === "updates") return renderUpdates();
  $("view").dataset.updates = "";
  view === "due" ? renderDue() : renderCalendar();
}

// ---- Updates -------------------------------------------------------------

const openFiles = new Map(); // file name -> address of the decrypted copy

function openFile(name, type) {
  if (!openFiles.has(name)) {
    const p = (async () => {
      const [id, index] = name.split("/"); // not in the vault yet, so it comes from the service
      if (index) return URL.createObjectURL(new Blob(await posts.file(id, Number(index)), { type }));
      const r = await fetch(`media/${name}.enc`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const b = new Uint8Array(await r.arrayBuffer());
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, key, b.slice(12));
      return URL.createObjectURL(new Blob([plain], { type }));
    })();
    p.catch(() => openFiles.delete(name)); // so a tap can try again
    openFiles.set(name, p);
  }
  return openFiles.get(name);
}

// Each picture loads when it is about to scroll into view.
const nearby = new IntersectionObserver((seen) => {
  for (const { isIntersecting, target } of seen) if (isIntersecting) { nearby.unobserve(target); target.load(); }
}, { rootMargin: "600px" });

// Data saved by an older version of the app has one picture and no list.
const shotsOf = (u) => u.shots || [u];

function shot(u, title) {
  const img = el("img", { alt: "", width: u.w, height: u.h });
  const say = el("span", { class: "say", hidden: true });
  const frame = el("button", { type: "button", class: "shot", "aria-label": `${u.kind === "video" ? "Play video" : "Open photo"}: ${title}` }, img, say);
  frame.load = async () => {
    say.hidden = true;
    if (u.kind === "video" && !u.poster) return;
    try { img.src = await openFile(u.poster || u.file, "image/jpeg"); }
    catch { say.textContent = "Couldn't load this. Tap to try again."; say.hidden = false; frame.failed = true; }
  };
  if (u.kind === "video") frame.append(el("span", { class: "play", "aria-hidden": "true" }), el("span", { class: "length" }, `${Math.floor(u.seconds / 60)}:${pad(u.seconds % 60)}`));
  frame.addEventListener("click", async () => {
    if (frame.failed) { frame.failed = false; return frame.load(); }
    if (u.kind === "photo") return img.src && openViewer(img.src, title);
    say.textContent = "Loading"; say.hidden = false;
    try {
      const v = el("video", { class: "shot", controls: true, playsinline: true, width: u.w, height: u.h, "aria-label": title });
      v.src = await openFile(u.file, u.type || "video/mp4");
      frame.replaceWith(v);
      v.play().catch(() => {}); // the controls are there if the phone won't start it
    } catch { say.textContent = `Couldn't load this video (${Math.max(1, Math.round(u.bytes / 1e6))} MB). Tap to try again.`; }
  });
  return frame;
}

function post(u) {
  const shots = shotsOf(u), n = shots.length;
  const frames = shots.map((s, i) => shot(s, n > 1 ? `${u.title}, ${i + 1} of ${n}` : u.title));
  let top = frames[0];
  if (n > 1) { // several pictures sit side by side, and swiping moves one at a time
    const strip = el("div", { class: "strip" }, frames);
    const count = el("span", { class: "count", "aria-hidden": "true" }, `1 of ${n}`);
    strip.addEventListener("scroll", () => { count.textContent = `${Math.round(strip.scrollLeft / strip.clientWidth) + 1} of ${n}`; }, { passive: true });
    top = el("div", { class: "set" }, strip, count);
  }
  if (top) top.load = n > 1 ? () => frames.forEach((f) => f.load()) : top.load;
  if (top) nearby.observe(top);
  const d = when(u.date).day;
  return el("article", { class: `post${top ? "" : " plain"}` }, top, el("h2", {}, u.title),
    el("p", { class: "posted" }, el("span", {}, d === today() ? "Today" : longDay(d)), u.by ? el("span", { class: "tag" }, `#${u.by}`) : null),
    u.text ? el("p", { class: "words" }, u.text) : null,
    u.undo ? posts.undoButton(u.undo, "link undo") : null);
}

function renderUpdates() {
  const list = data.updates || [];
  // The app checks for news every minute. Leave the page alone unless there is some, or a
  // playing video would stop.
  const now = today() + JSON.stringify(list.map((u) => ({ ...u, undo: !!u.undo })));
  if ($("view").dataset.updates === now) return;
  $("view").dataset.updates = now;
  nearby.disconnect();
  $("view").replaceChildren(...(list.length ? list.map(post) : [el("div", { class: "empty" }, mark("empty-mark found"),
    el("h2", {}, "No updates yet"),
    el("p", {}, posts.canPost() ? "Tap the plus to post a photo, a video or a few words." : "Photos and videos added to the App Updates folder in the vault show up here."))]));
}

// Fills the screen. A tap zooms in on that spot, and another tap zooms back out.
function openViewer(src, title) {
  const img = el("img", { src, alt: title });
  const box = el("div", { class: "pan" }, img);
  img.addEventListener("click", (e) => {
    const r = img.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    const big = box.classList.toggle("big");
    if (!big) return;
    const now = img.getBoundingClientRect();
    box.scrollTo(x * now.width - box.clientWidth / 2, y * now.height - box.clientHeight / 2);
  });
  $("viewer").replaceChildren(box, el("button", { type: "button", class: "close", "aria-label": "Close", onclick: () => $("viewer").close() }, "×"));
  $("viewer").showModal();
}

// Deletes saved copies of updates that have been taken down.
async function tidyMedia() {
  try {
    const keep = new Set((vault.updates || []).flatMap(shotsOf).flatMap((s) => [s.file, s.poster]).filter(Boolean).map((n) => `${n}.enc`));
    const cache = await caches.open("media");
    for (const k of await cache.keys()) if (!keep.has(k.url.split("/").pop())) await cache.delete(k);
  } catch { /* only housekeeping */ }
}

function openSheet(t) {
  const due = when(t.due), sch = nextDate(t) || when(t.scheduled);
  const at = (w) => longDay(w.day) + (w.time ? `, ${w.time}` : "");
  const line = (k, v) => (v ? [el("dt", {}, k), el("dd", {}, v)] : null);
  const url = t.path && data.repo?.startsWith("https://github.com/") && data.repo + t.path.split("/").map(encodeURIComponent).join("/");
  $("sheet").replaceChildren(
    el("div", { class: "sheet-top" }, el("h2", { id: "sheet-title" }, t.title),
      el("button", { type: "button", class: "close", "aria-label": "Close", onclick: () => $("sheet").close() }, "×")),
    el("dl", {},
      line("Due", due && (isDone(t) ? at(due) : `${at(due)} (${relative(due.day).toLowerCase()})`)),
      line("Planned", sch && at(sch)),
      line("Status", label(t.status)),
      line("Priority", t.priority !== "none" && label(t.priority)),
      line("Repeats", t.recurrence && repeatText(t)),
      line("Estimate", t.estimate && (t.estimate < 60 ? `${t.estimate} min` : `${+(t.estimate / 60).toFixed(1)} hr`)),
      line("Tags", t.tags.length && t.tags.map((g) => `#${g}`).join("  ")),
      line("Added by", t.by),
      line("Projects", t.projects.length && t.projects.join(", ")),
      line("Contexts", t.contexts.length && t.contexts.join(", "))),
    t.note ? el("p", { class: "note" }, t.note) : "",
    url ? el("a", { class: "btn quiet", href: url, target: "_blank", rel: "noopener noreferrer" }, "Open note on GitHub") : "",
    t.undo ? posts.undoButton(t.undo, "btn quiet", () => $("sheet").close()) : "");
  $("sheet").showModal();
  $("sheet").scrollTop = 0;
}
function repeatText(t) {
  try {
    const { RRule } = window.rrule;
    const s = RRule.fromString(t.recurrence.replace(/DTSTART[^;\n]*[;\n]?/, "").replace(/^RRULE:/, "")).toText();
    return s.charAt(0).toUpperCase() + s.slice(1);
  } catch { return "Yes"; }
}

// ---- Opening shot ---------------------------------------------------------

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// The pictures come as one encrypted pack; build.mjs describes its layout.
async function loadPictures(version) {
  const r = await fetch(`opening.enc?v=${version}`);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const b = new Uint8Array(await r.arrayBuffer());
  const pack = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, key, b.slice(12));
  let pos = 4 + new DataView(pack).getUint32(0);
  const out = {};
  for (const [name, size] of JSON.parse(new TextDecoder().decode(pack.slice(4, pos)))) {
    out[name] = new Blob([pack.slice(pos, pos += size)], { type: name === "still" ? "image/jpeg" : "image/png" });
  }
  return out;
}
async function picture(blob, img = new Image()) {
  img.src = URL.createObjectURL(blob);
  try { await img.decode(); } finally { URL.revokeObjectURL(img.src); }
  return img;
}

// Tasks load behind it, so it costs no time. A tap skips it. Phones set to reduce
// motion get the still picture instead of the swarm.
const FLIGHT = 2.4; // seconds
async function playOpening(version) {
  const box = $("opening"), art = $("opening-art");
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const tapped = new Promise((r) => box.addEventListener("pointerdown", r, { once: true }));
  let stop = null;
  box.className = "opening";
  art.hidden = !calm;
  box.hidden = false;
  try {
    const ready = (async () => {
      const p = await loadPictures(version);
      if (calm) return picture(p.still, art);
      const [drone, prop, shadow] = await Promise.all([p.drone, p.prop, p.shadow].map((x) => picture(x)));
      return { drone, prop, shadow };
    })();
    const img = await Promise.race([ready, wait(1500).then(() => { throw new Error("slow"); })]);
    box.classList.add("on");
    if (!calm) stop = swarm($("opening-swarm"), img, FLIGHT);
    await Promise.race([wait(calm ? 1400 : (FLIGHT - .18) * 1000), tapped]);
  } catch { /* no pictures this time: go straight to the tasks */ }
  box.classList.add("off");
  await wait(320);
  stop?.();
  box.hidden = true;
}

// Keeps the saved pictures current. Plays at once when a phone gets its first ones.
async function syncOpening(show) {
  const v = data?.opening || null;
  if (v === store.get("opening")) return;
  try {
    if (v) show ? await playOpening(v) : await loadPictures(v);
    store.set("opening", v);
  } catch { /* try again next time */ }
}

// ---- Notifications ---------------------------------------------------------

const alerts = notifications({ $, el, store, service: () => data?.notify, people: () => data?.people || [], currentTag: () => tag });
navigator.serviceWorker?.addEventListener("message", (e) => { if (VIEWS[e.data?.view] && data) show(e.data.view); });

// ---- Posting ---------------------------------------------------------------

const posts = posting({
  $, el, store, service: () => alerts.ready(), people: () => data?.people || [],
  usual: () => alerts.name() || tag, day: { today, picked: () => picked },
  changed: () => { data = posts.merge(vault); render(); },
  // Shows what was just added, whichever tag was being looked at.
  posted: (kind, d) => {
    if (kind !== "update" && tag && !d.people.includes(tag)) { tag = null; store.set("tag", null); }
    if (kind === "event") { picked = d.date; month = d.date.slice(0, 7); }
    data = posts.merge(vault);
    show({ event: "calendar", task: "due", update: "updates" }[kind]);
  },
});
$("add").addEventListener("click", () => posts.start(view));

// ---- Loading -------------------------------------------------------------

async function refresh() {
  if (busy || !key) return;
  busy = true; renderSync();
  try {
    const got = await fetchBox();
    offline = got.offline;
    if (got.box.iv !== lastIv) {
      try { vault = data = await decrypt(key, got.box); lastIv = got.box.iv; tidyMedia(); }
      catch { await dropKey(); key = null; vault = data = null; store.set("posts", null); openFiles.clear(); showLock("The team code changed. Enter the new one."); return; }
    }
    await posts.load(!offline);
    data = posts.merge(vault);
    if (!offline) checkedAt = new Date();
  } catch { offline = true; }
  finally { busy = false; }
  if (data) { render(); alerts.keepUp(); if (store.get("opening")) syncOpening(false); } else if (key) showLock("Can't reach the tasks. Check your connection and reopen the app.", true);
}

const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
function showLock(msg, hideForm) {
  $("app").hidden = true;
  $("lock").hidden = false;
  if (msg) { $("code-msg").textContent = msg; $("code-msg").classList.toggle("bad", true); }
  for (const n of $("unlock").querySelectorAll("label, input, button")) n.hidden = !!hideForm;
  if (standalone()) return;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const android = /Android/.test(navigator.userAgent);
  if (!ios && !android) return;
  $("install").hidden = false;
  $("install-how").textContent = ios
    ? "In Safari, tap Share, then Add to Home Screen. Open Orynth from there and enter the code."
    : "In Chrome, open the menu and tap Add to Home screen. Open Orynth from there and enter the code.";
}
let prompt = null;
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); prompt = e; $("install-btn").hidden = false; });
$("install-btn").addEventListener("click", async () => { await prompt?.prompt(); prompt = null; $("install-btn").hidden = true; });

$("unlock").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector("button"), msg = $("code-msg");
  btn.disabled = true; msg.classList.remove("bad"); msg.textContent = "Checking the code";
  try {
    const { box } = await fetchBox();
    const k = await deriveKey($("code").value.trim());
    try { vault = data = await decrypt(k, box); }
    catch { msg.textContent = "That code didn't work. Check it and try again."; msg.classList.add("bad"); $("code").select(); return; }
    key = k; lastIv = box.iv; checkedAt = new Date(); $("code").value = "";
    await saveKey(k);
    await posts.load(true);
    data = posts.merge(vault);
    render();
    alerts.keepUp();
    store.set("opening", null);
    syncOpening(true);
  } catch { msg.textContent = "Can't reach the tasks. Check your connection and try again."; msg.classList.add("bad"); }
  finally { btn.disabled = false; }
});
function show(v) { view = v; store.set("view", view); render(); scrollTo(0, 0); }
for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => show(b.dataset.view));
$("sync").addEventListener("click", refresh);
$("sheet").addEventListener("click", (e) => { if (e.target === $("sheet")) $("sheet").close(); });

function wake(e) {
  if (document.hidden) return;
  if (e?.type === "visibilitychange") { // reopened, so a reload interrupts nothing
    if (updated) return location.reload();
    reg?.update().catch(() => {});
  }
  if (shownDay !== today()) { if (picked === shownDay) { picked = today(); month = picked.slice(0, 7); } shownDay = today(); }
  refresh();
}
document.addEventListener("visibilitychange", wake);
addEventListener("online", wake);
setInterval(() => wake(), 60000);

// A new version of the app downloads in the background and shows the next time it opens.
let reg = null, updated = false;
if ("serviceWorker" in navigator) {
  if (navigator.serviceWorker.controller) navigator.serviceWorker.addEventListener("controllerchange", () => { updated = true; });
  navigator.serviceWorker.register("sw.js").then((r) => { reg = r; }).catch(() => {});
}
key = await loadKey();
if (key) {
  const saved = store.get("opening");
  if (saved) playOpening(saved);
  await refresh();
  if (!saved) syncOpening(true);
} else showLock();
