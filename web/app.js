// Supabase Time Machine: shared to-dos + live change log + one-click Undo.
const C = window.TM_CONFIG;
const db = supabase.createClient(C.url, C.key);
const $ = (id) => document.getElementById(id);

let me = null;          // { id, name }
let todos = [];
let history = [];       // newest first
let editing = false;    // pause re-renders while an edit box is open
let lastAgentCutoff = null;
const photoUrls = {};   // path -> signed url

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ago = (t) => {
  const s = Math.round((Date.now() - new Date(t)) / 1000);
  if (s < 60) return `${Math.max(s, 0)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return new Date(t).toLocaleTimeString();
};

// ---------- join ----------
async function start() {
  const { data: { session } } = await db.auth.getSession();
  if (session) {
    const { data } = await db.from("profiles").select("name").eq("id", session.user.id).maybeSingle();
    if (data) return enter(session, data.name);
  }
  $("join").hidden = false;
}

$("join-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("name").value.trim();
  if (!name) return;
  let { data: { session } } = await db.auth.getSession();
  if (!session) {
    const { data, error } = await db.auth.signInAnonymously();
    if (error) return alertMsg("Sign-in failed: " + error.message);
    session = data.session;
  }
  const { error } = await db.from("profiles").upsert({ id: session.user.id, name });
  if (error) return alertMsg("Could not save name: " + error.message);
  enter(session, name);
});

function alertMsg(m) { $("undo-text").textContent = m; $("undo").hidden = true; $("undo-banner").hidden = false; }

async function enter(session, name) {
  me = { id: session.user.id, name };
  $("join").hidden = true;
  $("app").hidden = false;
  $("me").textContent = `you are ${name}`;
  db.realtime.setAuth(session.access_token);
  await Promise.all([loadTodos(), loadHistory()]);
  listen();
}

// ---------- data ----------
async function loadTodos() {
  const { data } = await db.from("todos").select("*").order("created_at");
  todos = data || [];
  await signPhotos();
  renderTodos();
}
async function loadHistory() {
  const { data } = await db.from("history").select("*").order("id", { ascending: false }).limit(200);
  history = data || [];
  renderLog();
  setupSlider();
}

function listen() {
  db.channel("tm")
    .on("postgres_changes", { event: "*", schema: "public", table: "todos" }, () => loadTodos())
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "history" }, (p) => {
      history.unshift(p.new);
      renderLog(p.new.id);
      setupSlider();
    })
    .subscribe();
}

// ---------- to-dos ----------
function renderTodos() {
  if (editing) return;
  $("todos").innerHTML = todos.map((t) => `
    <li data-id="${t.id}" class="${t.done ? "done" : ""}">
      <input type="checkbox" ${t.done ? "checked" : ""} aria-label="done">
      ${t.photo_path && photoUrls[t.photo_path] ? `<img src="${esc(photoUrls[t.photo_path])}" alt="">` : ""}
      <span class="t" title="Click to edit">${esc(t.title)}</span>
      <button class="ghost del" aria-label="delete">✕</button>
    </li>`).join("") || `<li class="who">Nothing here yet. Add a to-do.</li>`;
}

$("todos").addEventListener("click", async (e) => {
  const li = e.target.closest("li[data-id]");
  if (!li) return;
  const id = li.dataset.id;
  if (e.target.type === "checkbox") {
    await db.from("todos").update({ done: e.target.checked }).eq("id", id);
  } else if (e.target.classList.contains("del")) {
    await db.from("todos").delete().eq("id", id);
  } else if (e.target.classList.contains("t")) {
    startEdit(e.target, id);
  }
});

function startEdit(span, id) {
  editing = true;
  const input = document.createElement("input");
  input.value = span.textContent;
  input.maxLength = 200;
  span.replaceWith(input);
  input.focus();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    editing = false;
    const v = input.value.trim();
    if (save && v && v !== span.textContent) await db.from("todos").update({ title: v }).eq("id", id);
    loadTodos();
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") finish(true); if (e.key === "Escape") finish(false); });
  input.addEventListener("blur", () => finish(true));
}

$("add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("title").value.trim();
  if (!title) return;
  let photo_path = null;
  const file = $("photo").files[0];
  if (file) {
    photo_path = `${me.id}/${Date.now()}-${file.name.replace(/[^\w.-]/g, "_")}`;
    const { error } = await db.storage.from(C.bucket).upload(photo_path, file);
    if (error) { alertMsg("Photo upload failed: " + error.message); photo_path = null; }
  }
  $("title").value = ""; $("photo").value = ""; photoPicked();
  await db.from("todos").insert({ title, photo_path });
});

async function signPhotos() {
  const need = todos.map((t) => t.photo_path).filter((p) => p && !photoUrls[p]);
  if (!need.length) return;
  const { data } = await db.storage.from(C.bucket).createSignedUrls(need, 3600);
  (data || []).forEach((d) => { if (d.signedUrl) photoUrls[d.path] = d.signedUrl; });
}

// ---------- change log ----------
function describe(h) {
  const o = h.old_row || {}, n = h.new_row || {};
  if (h.op === "INSERT") return `added “${esc(n.title)}”`;
  if (h.op === "DELETE") return `deleted “${esc(o.title)}”`;
  return (h.changed || []).map((k) => {
    if (k === "done") return n.done ? `checked “${esc(n.title)}”` : `unchecked “${esc(n.title)}”`;
    if (k === "title") return `renamed <span class="diff"><del>${esc(o.title)}</del> → <ins>${esc(n.title)}</ins></span>`;
    if (k === "photo_path") return n.photo_path ? `added a photo to “${esc(n.title)}”` : `removed the photo from “${esc(n.title)}”`;
    return `changed ${esc(k)}`;
  }).join(", ");
}

// A rollback (written by Undo/Rewind) puts a row back exactly as it was before an earlier change:
// an INSERT that brings back a deleted row, or an UPDATE that returns to the previous state.
const same = (a, b) => !!a && !!b && a.title === b.title && a.done === b.done && (a.photo_path || null) === (b.photo_path || null);
function isRollback(h, i) {
  if (h.op === "DELETE") return false;
  const prev = history.slice(i + 1).find((e) => e.row_id === h.row_id);
  if (!prev) return false;
  if (h.op === "INSERT") return prev.op === "DELETE";
  return prev.op === "UPDATE" && same(h.new_row, prev.old_row);
}

function renderLog(flashId) {
  $("log").innerHTML = history.map((h, i) => {
    const rb = isRollback(h, i);
    const op = rb ? "ROLLBACK" : h.op;
    const what = rb && h.op === "INSERT" ? `restored “${esc(h.new_row?.title)}”` : describe(h);
    return `
    <li class="${h.id === flashId ? "flash" : ""}${h.id === flashId && h.op === "DELETE" ? " del" : ""}">
      <span class="op ${op}">${rb ? "⏪ " : ""}${op}</span><b>${esc(h.actor_name)}</b> ${what}
      <div class="meta">#${h.id} · ${ago(h.at)}</div>
    </li>`;
  }).join("") || `<li class="meta">No changes yet. Everything you do shows up here, live.</li>`;
}
setInterval(() => { if (history.length) renderLog(); }, 30000);

// ---------- AI agent + Undo ----------
$("agent").addEventListener("click", async () => {
  const cutoff = history.length ? history[0].id : 0;
  $("agent").disabled = true;
  // The "agent" means well: it deletes finished items and "tidies" every title.
  for (const t of todos) {
    if (t.done) {
      if (t.photo_path) await db.storage.from(C.bucket).remove([t.photo_path]);
      await db.from("todos").delete().eq("id", t.id);
    }
    else await db.from("todos").update({ title: t.title.toUpperCase() + " (tidied by AI)" }).eq("id", t.id);
  }
  await loadHistory();
  const n = history.filter((h) => h.id > cutoff).length;
  lastAgentCutoff = cutoff;
  $("undo-text").textContent = `The AI agent made ${n} change${n === 1 ? "" : "s"}.`;
  $("undo").hidden = false;
  $("undo-banner").hidden = false;
  $("agent").disabled = false;
});

$("undo").addEventListener("click", async () => {
  if (lastAgentCutoff === null) return;
  $("undo").disabled = true;
  const { data, error } = await db.rpc("undo_after", { cutoff: lastAgentCutoff });
  $("undo").disabled = false;
  if (error) return alertMsg("Undo failed: " + error.message);
  lastAgentCutoff = null;
  await loadTodos();
  const photos = await restorePhotos();
  $("undo-text").textContent = `Restored ${data} to-do${data === 1 ? "" : "s"}${photos ? ` and ${photos} photo${photos === 1 ? "" : "s"}` : ""}. Everything is back.`;
  $("undo").hidden = true;
  setTimeout(() => { $("undo-banner").hidden = true; }, 5000);
});

// Storage Versioning: a deleted photo leaves a delete marker; removing the marker brings it back.
async function restorePhotos() {
  let n = 0;
  for (const t of todos) {
    if (!t.photo_path) continue;
    const { data } = await db.storage.from(C.bucket).listV2({ prefix: t.photo_path, exactMatch: true, deleteMarkers: "only" });
    const markers = (data?.objects || []).filter((o) => o.is_delete_marker && o.version);
    if (!markers.length) continue;
    await db.storage.from(C.bucket).remove(markers.map((o) => ({ path: t.photo_path, versionId: o.version })));
    delete photoUrls[t.photo_path];
    n++;
  }
  if (n) { await signPhotos(); renderTodos(); }
  return n;
}

// ---------- timeline slider ----------
function setupSlider() {
  const s = $("slider");
  const atEnd = +s.value === +s.max;
  s.max = history.length;
  if (atEnd) s.value = s.max;
  updateSlider();
}
// Rows that would really differ from now if we rewound to before history entry index i.
function rowsToRewind(cutoff) {
  const firstAfter = new Map();
  for (const h of [...history].reverse()) if (h.id > cutoff && !firstAfter.has(h.row_id)) firstAfter.set(h.row_id, h);
  let n = 0;
  for (const [rowId, h] of firstAfter) {
    const now = todos.find((t) => t.id === rowId);
    const then = h.op === "INSERT" ? null : h.old_row;
    if (!now && !then) continue;
    if (!now || !then || now.title !== then.title || now.done !== then.done || now.photo_path !== then.photo_path) n++;
  }
  return n;
}
function sliderCutoff() {
  const s = $("slider"), back = +s.max - +s.value;
  if (back === 0) return null;
  return history[back]?.id ?? 0;   // history is newest first
}
function updateSlider() {
  const cutoff = sliderCutoff();
  if (cutoff === null) { $("slider-text").textContent = "Now"; $("rewind").disabled = true; return; }
  const entry = history.find((h) => h.id === cutoff);
  const n = rowsToRewind(cutoff);
  const when = entry ? `just after #${entry.id} (${ago(entry.at)})` : "the very beginning";
  $("slider-text").textContent = `Back to ${when}: ${n} to-do${n === 1 ? "" : "s"} would change.`;
  $("rewind").disabled = n === 0;
}
$("slider").addEventListener("input", updateSlider);
$("rewind").addEventListener("click", async () => {
  const cutoff = sliderCutoff();
  if (cutoff === null) return;
  $("rewind").disabled = true;
  const { data, error } = await db.rpc("undo_after", { cutoff });
  if (error) return alertMsg("Rewind failed: " + error.message);
  $("undo-text").textContent = `Rewound ${data} to-do${data === 1 ? "" : "s"}.`;
  $("undo").hidden = true; $("undo-banner").hidden = false;
  setTimeout(() => { $("undo-banner").hidden = true; }, 4000);
  $("slider").value = $("slider").max;
  await loadTodos();
  await restorePhotos();
});

start();

// Photo button: show when a photo is picked.
function photoPicked() {
  const f = $("photo").files[0];
  $("photo-label").classList.toggle("has", !!f);
  $("photo-text").textContent = f ? "📷 1 photo" : "📷 Photo";
}
$("photo").addEventListener("change", photoPicked);
