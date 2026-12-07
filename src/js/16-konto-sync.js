/* =========================================================
   Konto & Cloud-Sync (Supabase)
   - Konto ist freiwillig: ohne Login bleibt alles lokal wie bisher.
   - Offline zuerst: Die App arbeitet immer mit localStorage. Sync läuft im Hintergrund.
   - Zusammenführen pro Eintrag (ein Produkt, ein Log-Eintrag, ein Gewicht …),
     damit iPad und iPhone sich nicht gegenseitig überschreiben.
   - Kein npm-Paket: spricht direkt mit der Supabase-REST-Schnittstelle.
   ========================================================= */
const SB_URL = "https://lrwytujlogrvtymliaxa.supabase.co";
const SB_KEY = "sb_publishable_u1m9C5xHL_4A3B89-W9mPA_eAwg1T8x";   // öffentlich – Schutz über Row Level Security

const SYNC_SESSION = "makro.sync.session", SYNC_SHADOW = "makro.sync.shadow", SYNC_CURSOR = "makro.sync.cursor", SYNC_LAST = "makro.sync.last";
const FIRST_USE_KEY = "makro.firstUse", ACC_NUDGE_KEY = "makro.accNudge";

/* Was wird synchronisiert und wie:
   list = Array von Objekten mit id · map = Objekt { schlüssel: wert } · doc = ein einzelner Wert */
const SYNC_COLLS = {
  products:  { key: STORE_KEY,   type: "list" },
  log:       { key: LOG_KEY,     type: "list" },
  templates: { key: TPL_KEY,     type: "list" },
  shoplist:  { key: LIST_KEY,    type: "list" },
  leftovers: { key: LEFT_KEY,    type: "list" },
  stock:     { key: STOCK_KEY,   type: "map" },
  expiry:    { key: EXP_KEY,     type: "map" },
  weights:   { key: WEIGHT_KEY,  type: "map" },
  profile:   { key: PROFILE_KEY, type: "doc" },
  targets:   { key: TARGET_KEY,  type: "doc" },
  weightGoal:{ key: WGOAL_KEY,   type: "doc" }
};
const SYNC_KEYS = new Set(Object.values(SYNC_COLLS).map(c => c.key));

/* ---------- kleine Helfer ---------- */
const lsGet = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch (e) { return d; } };
const lsSet = (k, v) => { try { _origSetItem.call(localStorage, k, JSON.stringify(v)); } catch (e) {} };
function hashStr(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36) + ":" + s.length; }
/* Feldreihenfolge-unabhängig (die Datenbank sortiert Felder in jsonb um) */
const stable = v => v === undefined || v === null ? "null"
  : Array.isArray(v) ? "[" + v.map(stable).join(",") + "]"
  : typeof v === "object" ? "{" + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}"
  : JSON.stringify(v);

/* ---------- Sitzung ---------- */
let sbSession = lsGet(SYNC_SESSION, null);   // { access_token, refresh_token, expires_at, user: { id, email } }
const isLoggedIn = () => !!(sbSession && sbSession.refresh_token);

async function sbAuth(path, body) {
  const r = await fetch(`${SB_URL}/auth/v1/${path}`, { method: "POST", headers: { apikey: SB_KEY, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.msg || j.error_description || j.message || j.error || ("Fehler " + r.status)); e.code = j.error_code || j.code; e.status = r.status; throw e; }
  return j;
}
function storeSession(j) {
  sbSession = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600), user: { id: j.user.id, email: j.user.email } };
  lsSet(SYNC_SESSION, sbSession);
}
let refreshing = null;
async function accessToken() {
  if (!isLoggedIn()) throw new Error("nicht angemeldet");
  if (sbSession.expires_at - 60 > Date.now() / 1000) return sbSession.access_token;
  if (!refreshing) refreshing = sbAuth("token?grant_type=refresh_token", { refresh_token: sbSession.refresh_token })
    .then(storeSession)
    .catch(e => { if (e.status === 400 || e.status === 401) { clearSession(); toast("Bitte melde dich erneut an"); } throw e; })
    .finally(() => { refreshing = null; });
  await refreshing;
  return sbSession.access_token;
}
function clearSession() {
  sbSession = null;
  for (const k of [SYNC_SESSION, SYNC_SHADOW, SYNC_CURSOR, SYNC_LAST]) localStorage.removeItem(k);
}
async function sbRest(path, opts = {}, retry = true) {
  const tok = await accessToken();
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...opts, headers: { apikey: SB_KEY, Authorization: "Bearer " + tok, "Content-Type": "application/json", ...(opts.headers || {}) } });
  if (r.status === 401 && retry) { sbSession.expires_at = 0; return sbRest(path, opts, false); }
  if (!r.ok) { const t = await r.text().catch(() => ""); throw new Error("Server " + r.status + " " + t.slice(0, 120)); }
  return r.status === 204 ? null : r.json();
}

const AUTH_ERRORS = [
  [/invalid login credentials/i, "E-Mail oder Passwort stimmt nicht."],
  [/already registered|already exists/i, "Diese E-Mail hat schon ein Konto – melde dich einfach an."],
  [/password should be at least|weak_password|password is too/i, "Das Passwort ist zu kurz – mindestens 8 Zeichen."],
  [/email.*(invalid|valid)/i, "Bitte gib eine gültige E-Mail-Adresse ein."],
  [/not confirmed/i, "Bitte bestätige zuerst deine E-Mail."],
  [/rate limit|too many/i, "Zu viele Versuche – bitte warte ein paar Minuten."],
  [/failed to fetch|network|load failed/i, "Keine Verbindung – bist du online?"]
];
const authMsg = e => (AUTH_ERRORS.find(([re]) => re.test(e.message || "")) || [null, "Das hat nicht geklappt: " + (e.message || "unbekannter Fehler")])[1];

async function signUp(email, password) {
  const j = await sbAuth("signup", { email, password });
  if (!j.access_token) throw new Error("not confirmed");   // falls E-Mail-Bestätigung wieder eingeschaltet ist
  storeSession(j);
}
async function signIn(email, password) { storeSession(await sbAuth("token?grant_type=password", { email, password })); }
async function signOut() {
  try { await fetch(`${SB_URL}/auth/v1/logout`, { method: "POST", headers: { apikey: SB_KEY, Authorization: "Bearer " + sbSession.access_token } }); } catch (e) {}
  clearSession();
}
async function deleteAccount() {
  await sbRest("rpc/delete_my_account", { method: "POST", body: "{}" });
  clearSession();
}

/* ---------- Daten zerlegen: lokale Werte ⇄ einzelne Einträge ---------- */
function collItems(name) {
  const c = SYNC_COLLS[name], v = lsGet(c.key, undefined), out = new Map();
  if (v === undefined || v === null) return out;
  if (c.type === "list" && Array.isArray(v)) {
    let fixed = false;
    v.forEach(x => { if (x && typeof x === "object") { if (!x.id) { x.id = uid(); fixed = true; } out.set(String(x.id), x); } });
    if (fixed) lsSet(c.key, v);
  } else if (c.type === "map" && typeof v === "object") {
    for (const [k, val] of Object.entries(v)) out.set(k, val);
  } else out.set("_", v);
  return out;
}
function writeColl(name, items, order) {
  const c = SYNC_COLLS[name];
  if (c.type === "list") {
    const ids = [...order.filter(id => items.has(id)), ...[...items.keys()].filter(id => !order.includes(id))];
    lsSet(c.key, ids.map(id => items.get(id)));
  } else if (c.type === "map") lsSet(c.key, Object.fromEntries(items));
  else if (items.has("_")) lsSet(c.key, items.get("_")); else localStorage.removeItem(c.key);
}
/* Nach dem Einspielen von Server-Daten die Variablen der App neu laden */
function reloadGlobals() {
  products = loadProducts();
  stock = lsGet(STOCK_KEY, {}); expiry = lsGet(EXP_KEY, {});
  log = lsGet(LOG_KEY, []); templates = lsGet(TPL_KEY, []);
  shoplist = lsGet(LIST_KEY, []); leftovers = lsGet(LEFT_KEY, []);
  profile = lsGet(PROFILE_KEY, profile); targets = lsGet(TARGET_KEY, null);
  weights = lsGet(WEIGHT_KEY, {}); weightGoal = lsGet(WGOAL_KEY, null);
}
function rerender() {
  if (document.querySelector(".sheet-bg.open, .onb.open")) { pendingRerender = true; return; }
  try { showTab(currentTab); } catch (e) {}
}
let pendingRerender = false;

/* ---------- Synchronisieren ---------- */
let syncing = null, syncAgain = false, syncTimer = null;
function scheduleSync(ms = 2500) { if (!isLoggedIn()) return; clearTimeout(syncTimer); syncTimer = setTimeout(() => syncNow(), ms); }
function syncNow({ quiet = true } = {}) {
  if (!isLoggedIn()) return Promise.resolve();
  if (syncing) { syncAgain = true; return syncing; }
  syncing = doSync().then(() => { lsSet(SYNC_LAST, Date.now()); if (!quiet) toast("Synchronisiert ✓"); })
    .catch(e => { if (!quiet) toast(authMsg(e)); console.warn("Sync", e); })
    .finally(() => { syncing = null; updateSyncUI(); if (syncAgain) { syncAgain = false; scheduleSync(500); } });
  updateSyncUI();
  return syncing;
}
async function doSync() {
  const shadow = lsGet(SYNC_SHADOW, {});          // { coll: { item_id: hash } } = Stand beim letzten Sync
  const cursor = localStorage.getItem(SYNC_CURSOR);
  const firstSync = !cursor;

  // 1) Lokale Änderungen seit dem letzten Sync ermitteln
  const local = {}, changes = {};
  for (const name of Object.keys(SYNC_COLLS)) {
    const items = collItems(name), sh = shadow[name] || {}, ch = new Map();
    for (const [id, val] of items) if (sh[id] !== hashStr(stable(val))) ch.set(id, { data: val, deleted: false });
    for (const id of Object.keys(sh)) if (!items.has(id)) ch.set(id, { data: null, deleted: true });
    local[name] = items; changes[name] = ch;
  }

  // 2) Neue Server-Stände holen (mit 10 s Überlappung, falls Zeitstempel gleichzeitig vergeben wurden)
  const since = cursor ? new Date(new Date(cursor).getTime() - 10000).toISOString() : "1970-01-01T00:00:00Z";
  let newCursor = cursor, remote = [], page;
  let from = since;
  do {
    page = await sbRest(`items?select=coll,item_id,data,deleted,updated_at&updated_at=gte.${encodeURIComponent(from)}&order=updated_at.asc&limit=1000`);
    remote = remote.concat(page);
    if (page.length) from = page[page.length - 1].updated_at;
  } while (page.length === 1000);

  // 3) Server-Einträge einspielen. Konflikt (lokal UND Server geändert):
  //    beim allerersten Sync gewinnt der Server, danach die lokale Änderung (sie ist die neuere).
  const touched = new Set(), orders = {};
  for (const name of Object.keys(SYNC_COLLS)) orders[name] = [...local[name].keys()];
  for (const row of remote) {
    if (!newCursor || row.updated_at > newCursor) newCursor = row.updated_at;
    const name = row.coll; if (!SYNC_COLLS[name]) continue;
    const ch = changes[name].get(row.item_id);
    if (ch && !firstSync) continue;
    if (ch && firstSync) changes[name].delete(row.item_id);
    const items = local[name], sh = (shadow[name] = shadow[name] || {});
    if (row.deleted) { if (items.has(row.item_id)) { items.delete(row.item_id); touched.add(name); } delete sh[row.item_id]; }
    else {
      const h = hashStr(stable(row.data));
      if (!items.has(row.item_id) || hashStr(stable(items.get(row.item_id))) !== h) { items.set(row.item_id, row.data); touched.add(name); }
      sh[row.item_id] = h;
    }
  }
  for (const name of touched) writeColl(name, local[name], orders[name]);

  // 4) Lokale Änderungen hochladen (in Paketen)
  const userId = sbSession.user.id, rows = [];
  for (const [name, ch] of Object.entries(changes)) for (const [id, c] of ch) rows.push({ user_id: userId, coll: name, item_id: id, data: c.data, deleted: c.deleted });
  for (let i = 0; i < rows.length; i += 200) {
    const res = await sbRest("items?on_conflict=user_id,coll,item_id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=representation" }, body: JSON.stringify(rows.slice(i, i + 200)) });
    for (const r of res || []) {
      const sh = (shadow[r.coll] = shadow[r.coll] || {});
      if (r.deleted) delete sh[r.item_id]; else sh[r.item_id] = hashStr(stable(r.data));
      if (!newCursor || r.updated_at > newCursor) newCursor = r.updated_at;
    }
  }

  lsSet(SYNC_SHADOW, shadow);
  if (newCursor) _origSetItem.call(localStorage, SYNC_CURSOR, newCursor);
  if (touched.size) { reloadGlobals(); rerender(); }
  return { pulled: remote.length, pushed: rows.length };
}

/* Jede Speicherung eines synchronisierten Bereichs löst (verzögert) einen Sync aus */
const _origSetItem = Storage.prototype.setItem;
Storage.prototype.setItem = function (k, v) {
  _origSetItem.call(this, k, v);
  if (this === localStorage && SYNC_KEYS.has(k)) scheduleSync();
};
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") scheduleSync(300); });
/* Solange die App sichtbar ist, regelmäßig nach Änderungen von anderen Geräten fragen */
let SYNC_POLL_MS = 30000;
setInterval(() => { if (isLoggedIn() && document.visibilityState === "visible" && navigator.onLine !== false && !syncing) syncNow(); }, SYNC_POLL_MS);
window.addEventListener("online", () => scheduleSync(500));
document.addEventListener("click", () => { if (pendingRerender && !document.querySelector(".sheet-bg.open, .onb.open")) { pendingRerender = false; try { showTab(currentTab); } catch (e) {} } }, true);

/* ---------- Oberfläche: Konto-Bereich in den Einstellungen ---------- */
let accForm = false, accBusy = false;
const agoText = t => { if (!t) return "noch nie"; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "gerade eben" : m < 60 ? `vor ${m} Min.` : m < 1440 ? `vor ${Math.round(m / 60)} Std.` : `vor ${Math.round(m / 1440)} Tagen`; };
function accountHTML(row) {
  if (isLoggedIn()) {
    return `<div class="set-status ok">${ic("cloud")}<div><b>Angemeldet als ${esc(sbSession.user.email)}</b>
      <small id="syncInfo">${syncing ? "Synchronisiere …" : "Zuletzt synchronisiert " + agoText(+(localStorage.getItem(SYNC_LAST) || 0))} – deine Daten sind in deinem Konto gesichert.</small></div></div>
      <div class="set-group">
        ${row("sync", "Jetzt synchronisieren", "Passiert sonst automatisch im Hintergrund", "accSync")}
        ${row("logout", "Abmelden", "Deine Daten bleiben auf diesem Gerät", "accOut")}
      </div>`;
  }
  if (!accForm) return `<div class="set-group">${row("cloud", "Konto anlegen oder anmelden", "Daten sichern und auf iPad & iPhone nutzen", "accOpen")}</div>`;
  return `<div class="set-group acc-form">
      <b>Konto</b><small>Mit Konto werden deine Daten gesichert und auf allen deinen Geräten abgeglichen. Ohne Konto bleibt alles nur auf diesem Gerät.</small>
      <input id="accMail" type="email" autocomplete="email" inputmode="email" placeholder="E-Mail" value="${esc(localStorage.getItem("makro.sync.mail") || "")}">
      <input id="accPw" type="password" autocomplete="current-password" placeholder="Passwort (mind. 8 Zeichen)">
      <div class="acc-err" id="accErr"></div>
      <div class="acc-btns"><button class="btn" id="accIn">Anmelden</button><button class="btn ghost" id="accUp">Neues Konto</button></div>
      <button class="link" id="accCancel">Abbrechen</button>
    </div>`;
}
function bindAccount() {
  const on = (id, f) => { const el = $(id); if (el) el.onclick = f; };
  on("accOpen", () => { accForm = true; renderSettings(); setTimeout(() => $("accMail") && $("accMail").focus(), 50); });
  on("accCancel", () => { accForm = false; renderSettings(); });
  const submit = async mode => {
    if (accBusy) return;
    const mail = $("accMail").value.trim().toLowerCase(), pw = $("accPw").value;
    const err = m => { $("accErr").textContent = m; };
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return err("Bitte gib eine gültige E-Mail-Adresse ein.");
    if (mode === "up" && pw.length < 8) return err("Das Passwort ist zu kurz – mindestens 8 Zeichen.");
    if (!pw) return err("Bitte gib dein Passwort ein.");
    accBusy = true; err(""); $("accIn").disabled = $("accUp").disabled = true;
    try {
      if (mode === "up") await signUp(mail, pw); else await signIn(mail, pw);
      try { _origSetItem.call(localStorage, "makro.sync.mail", mail); } catch (e) {}
      accForm = false;
      toast(mode === "up" ? "Konto erstellt – deine Daten werden gesichert …" : "Angemeldet – gleiche Daten ab …");
      renderSettings(); updateBackupNudge();
      await syncNow({ quiet: false });
      renderSettings();
    } catch (e) { console.error("Konto", e); if ($("accErr")) err(authMsg(e)); else toast(authMsg(e)); }
    finally { accBusy = false; const a = $("accIn"), b = $("accUp"); if (a) a.disabled = false; if (b) b.disabled = false; }
  };
  on("accIn", () => submit("in"));
  on("accUp", () => submit("up"));
  on("accSync", async () => { await syncNow({ quiet: false }); renderSettings(); });
  on("accOut", async () => {
    if (!confirm("Abmelden? Deine Daten bleiben auf diesem Gerät, werden aber nicht mehr abgeglichen.")) return;
    await signOut(); toast("Abgemeldet"); renderSettings(); updateBackupNudge();
  });
  on("accDel", async () => {
    if (!confirm("Konto wirklich löschen? Alle Daten in deinem Konto werden endgültig gelöscht. Die Daten auf diesem Gerät bleiben erhalten.")) return;
    try { await deleteAccount(); toast("Konto gelöscht"); } catch (e) { toast(authMsg(e)); }
    renderSettings(); updateBackupNudge();
  });
}
function updateSyncUI() {
  const el = $("syncInfo"); if (!el) return;
  el.textContent = (syncing ? "Synchronisiere …" : "Zuletzt synchronisiert " + agoText(+(localStorage.getItem(SYNC_LAST) || 0))) + " – deine Daten sind in deinem Konto gesichert.";
}

/* ---------- Hinweis „Sichere deine Daten mit einem Konto“ ----------
   erst nach 7 Tagen Nutzung, bei „Später“ eine Woche danach erneut, höchstens 3 Mal */
if (!localStorage.getItem(FIRST_USE_KEY)) _origSetItem.call(localStorage, FIRST_USE_KEY, String(Date.now()));
function accountNudgeDue() {
  if (isLoggedIn()) return false;
  const first = +(localStorage.getItem(FIRST_USE_KEY) || Date.now());
  const st = lsGet(ACC_NUDGE_KEY, { n: 0, next: 0 });
  return Date.now() - first >= 7 * 864e5 && st.n < 3 && Date.now() >= st.next;
}
function snoozeAccountNudge() {
  const st = lsGet(ACC_NUDGE_KEY, { n: 0, next: 0 });
  lsSet(ACC_NUDGE_KEY, { n: st.n + 1, next: Date.now() + 7 * 864e5 });
}

/* Beim Start: Hinweis prüfen und einmal abgleichen */
updateBackupNudge();
if (isLoggedIn()) setTimeout(() => syncNow(), 800);
