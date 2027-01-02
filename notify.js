// Notifications: the panel behind the bell, and keeping this phone signed up.
// The address and key of the service come with the tasks (see ../notify/).

const KINDS = [
  ["meetings", "Meetings", "The day before, and an hour before"],
  ["tasks", "Tasks due", "9 AM Central the day before"],
  ["updates", "New updates", "When a teammate posts one"],
];
const DAY = 864e5;
const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export function notifications({ $, el, store, service, people, currentTag }) {
  const read = () => { try { return JSON.parse(store.get("notify")) || null; } catch { return null; } };
  const save = (s) => store.set("notify", s && JSON.stringify(s));
  const isOn = () => !!read() && supported && Notification.permission === "granted";

  // The page can only reach the service once the version of the app that names it has loaded.
  const ready = () => {
    const n = service();
    return n && document.querySelector('meta[http-equiv="Content-Security-Policy"]').content.includes(new URL(n.url).origin) ? n : null;
  };

  async function call(path, body) {
    const n = ready();
    if (!n) throw new Error("not ready");
    const r = await fetch(n.url + path, {
      method: "POST", headers: { authorization: `Bearer ${n.join}`, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  }

  async function signUp(name, want, hello) {
    const n = ready();
    if (!n) throw new Error("not ready");
    const push = (await navigator.serviceWorker.ready).pushManager;
    let sub = await push.getSubscription();
    if (sub && b64(sub.options.applicationServerKey) !== n.key) { await sub.unsubscribe(); sub = null; }
    sub ||= await push.subscribe({ userVisibleOnly: true, applicationServerKey: unb64(n.key) });
    await call("/subscribe", { endpoint: sub.endpoint, p256dh: b64(sub.getKey("p256dh")), auth: b64(sub.getKey("auth")), name, want, hello });
    save({ name, want, endpoint: sub.endpoint, join: n.join, at: Date.now() });
  }

  async function signOff() {
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (sub) {
      await call("/unsubscribe", { endpoint: sub.endpoint }).catch(() => {}); // the next line is what stops them
      await sub.unsubscribe();
    }
    save(null);
    store.set("notify-asked", "1");
  }

  // Phones sometimes change their push address, and a new team code signs everyone out of
  // the service, so check on opening.
  let checking = false;
  async function keepUp() {
    const s = read(), n = ready();
    if (!s || !n || checking || !isOn()) return;
    checking = true;
    try {
      const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if (sub?.endpoint !== s.endpoint || s.join !== n.join || Date.now() - s.at > DAY) await signUp(s.name, s.want);
    } catch { /* try again next time */ }
    finally { checking = false; }
  }

  function open() {
    const box = $("alerts"), s = read(), on = isOn();
    const top = [el("div", { class: "sheet-top" }, el("h2", { id: "alerts-title" }, "Notifications"),
      el("button", { type: "button", class: "close", "aria-label": "Close", onclick: () => box.close() }, "×"))];
    const stuck = !supported ? "This phone can't show them here. On an iPhone, update to iOS 16.4 or later and open Orynth from the home screen."
      : Notification.permission === "denied" ? "They are blocked for Orynth. Allow them in your phone's settings, under Notifications, then come back here." : null;
    if (stuck) { box.replaceChildren(...top, el("p", { class: "about" }, stuck)); box.showModal(); return; }

    const team = [...people()].sort((a, b) => a.localeCompare(b));
    const chosen = s?.name || (team.includes(currentTag()) ? currentTag() : "");
    const name = el("select", { id: "alerts-name", required: true }, el("option", { value: "" }, "Choose your name"), team.map((p) => el("option", { value: p }, p)));
    name.value = team.includes(chosen) ? chosen : "";
    const checks = KINDS.map(([kind, title, about]) => {
      const c = el("input", { type: "checkbox", value: kind });
      c.checked = s ? s.want.includes(kind) : true;
      return [c, el("label", { class: "choice" }, c, el("span", {}, el("b", {}, title), el("span", {}, about)))];
    });
    const msg = el("p", { class: "msg", role: "status" });
    const go = el("button", { class: "btn", type: "submit" }, on ? "Save" : "Turn on notifications");
    const off = on && el("button", { class: "btn quiet", type: "button" }, "Turn off");
    const say = (text, bad) => { msg.textContent = text; msg.classList.toggle("bad", !!bad); };
    const busy = (b) => { go.disabled = b; if (off) off.disabled = b; };

    const form = el("form", { class: "alerts" }, el("label", { for: "alerts-name" }, "Your name"), name,
      el("p", { class: "about" }, "You get reminders for what is tagged with your name, and for things tagged with nobody."),
      checks.map((c) => c[1]), go, off, msg);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const want = checks.map((c) => c[0]).filter((c) => c.checked).map((c) => c.value);
      if (!want.length) return say("Pick at least one, or turn them off.", true);
      // Phones only show the question straight after a tap, so nothing may come before this.
      const asked = Notification.requestPermission();
      busy(true); say("Turning on");
      try {
        if ((await asked) !== "granted") return say("Your phone didn't allow it. You can change that in its settings, under Notifications.", true);
        await signUp(name.value, want, !on);
        changed();
        box.close();
      } catch { say("Couldn't turn them on. Check your connection and try again.", true); }
      finally { busy(false); }
    });
    if (off) off.addEventListener("click", async () => {
      busy(true); say("Turning off");
      try { await signOff(); changed(); box.close(); }
      catch { say("Couldn't turn them off. Try again.", true); busy(false); }
    });
    box.replaceChildren(...top, form);
    box.showModal();
    box.scrollTop = 0;
  }

  // The bell, and an offer that shows until it is answered once.
  function changed() {
    const n = ready(), on = isOn();
    $("bell").hidden = !n;
    $("bell").classList.toggle("on", on);
    $("bell").setAttribute("aria-label", on ? "Notifications, on" : "Notifications, off");
    $("offer").hidden = !n || !supported || on || Notification.permission === "denied" || !!store.get("notify-asked");
  }

  $("bell").addEventListener("click", open);
  $("offer-yes").addEventListener("click", open);
  $("offer-no").addEventListener("click", () => { store.set("notify-asked", "1"); changed(); });
  $("alerts").addEventListener("click", (e) => { if (e.target === $("alerts")) $("alerts").close(); });
  return { changed, keepUp, ready, name: () => read()?.name };
}
