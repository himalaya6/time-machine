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
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const secs = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
const when = (t) => `${new Date(t).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}, ${clock(t)}`;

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
  draw();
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
    const label = { INSERT: "Added", UPDATE: "Edited", DELETE: "Deleted", ROLLBACK: "⏪ Restored" }[op];
    const what = rb && h.op === "INSERT" ? `restored “${esc(h.new_row?.title)}”` : describe(h);
    return `
    <li class="${h.id === flashId ? "flash" : ""}${h.id === flashId && h.op === "DELETE" ? " del" : ""}">
      <span class="op ${op}">${label}</span><b>${esc(h.actor_name)}</b> ${what}
      <div class="meta">#${h.id} · ${when(h.at)} · ${ago(h.at)}</div>
    </li>`;
  }).join("") || `<li class="meta">No changes yet. Everything you do shows up here, live.</li>`;
  $("stats").hidden = !history.length;
  $("s-changes").textContent = history.length >= 200 ? "200+" : history.length;
  $("s-people").textContent = new Set(history.map((h) => h.actor_name)).size;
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

// ---------- timeline chart: number of to-dos over time ----------
let headIdx = null;   // index into chrono(); null = now
const fig = $("fig"), svg = $("svg");
const M = { l: 24, r: 10, t: 30, b: 30 };
const chrono = () => [...history].reverse();
// Changes within 3 seconds share one step, so a burst (the AI agent, an Undo) is one sudden jump.
function slotsOf(ch) { const out = []; let k = 0; ch.forEach((h, i) => { if (i && new Date(h.at) - new Date(ch[i - 1].at) > 3000) k++; out.push(k); }); return out; }
// Walk back from today's count: an insert added one, a delete removed one.
function countsOf(ch) { let c = todos.length; const out = []; for (let i = ch.length - 1; i >= 0; i--) { out[i] = Math.max(0, c); if (ch[i].op === "INSERT") c--; else if (ch[i].op === "DELETE") c++; } return out; }
const isAgent = (h) => h.op === "UPDATE" && /\(tidied by AI\)$/.test(h.new_row?.title || "") && !/\(tidied by AI\)$/.test(h.old_row?.title || "");
function draw() {
  const W = fig.clientWidth, H = fig.clientHeight, ch = chrono(), n = ch.length;
  if (!W) return;
  if (!n) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" font-size="14" fill="#8f8f8f">Changes will draw a line here.</text>`; return; }
  const sl = slotsOf(ch), last = sl[n - 1], counts = countsOf(ch);
  const x = (j) => M.l + (W - M.l - M.r) * (last ? sl[j] / (last + 0.8) : 0.5);
  const max = Math.max(4, ...counts), base = H - M.b, y = (c) => base - (base - M.t) * c / max;
  const rbAt = (j) => isRollback(ch[j], n - 1 - j);
  let d = `M${x(0)},${y(counts[0])}`;
  for (let j = 1; j < n; j++) d += ` H${x(j)} V${y(counts[j])}`;
  d += ` H${W - M.r}`;
  const fade = headIdx !== null ? `<rect x="${x(headIdx)}" y="0" width="${W - x(headIdx)}" height="${H}" fill="#1c1c1c" opacity=".7"/>` : "";
  let dots = "", agentSlot = -1, undoSlot = -1;
  ch.forEach((h, j) => { if (isAgent(h)) agentSlot = sl[j]; });
  ch.forEach((h, j) => { if (agentSlot >= 0 && sl[j] > agentSlot && rbAt(j)) { if (undoSlot < 0) undoSlot = sl[j]; } });
  for (let j = 0; j < n; j++) {
    if (j < n - 1 && sl[j + 1] === sl[j]) continue;
    const c = sl[j] === agentSlot ? "#f25f5c" : rbAt(j) ? "#a58bff" : "#3ecf8e";
    dots += `<circle cx="${x(j)}" cy="${y(counts[j])}" r="4.5" fill="${c}" stroke="#1c1c1c" stroke-width="2"/>`;
  }
  let ann = "";
  const firstOf = (k) => sl.indexOf(k);
  if (agentSlot >= 0) { const j = sl.lastIndexOf(agentSlot); ann += `<text x="${x(j) - 8}" y="${y(counts[j]) - 10}" text-anchor="end" font-size="13" font-weight="600" fill="#f25f5c">AI agent</text>`; }
  if (undoSlot >= 0) { const j = sl.lastIndexOf(undoSlot); ann += `<text x="${x(j) + 8}" y="${y(counts[j]) + 18}" font-size="13" font-weight="600" fill="#a58bff">Undo</text>`; }
  let ticks = "", lastX = -1e9, lastLabel = "";
  for (let k = 0; k <= last; k++) {
    const j = firstOf(k), tx = x(j);
    if (tx - lastX < 70 || tx > W - 40) continue;
    lastX = tx; let lab = clock(ch[j].at); if (lab === lastLabel) lab = secs(ch[j].at); lastLabel = clock(ch[j].at);
    ticks += `<line x1="${tx}" x2="${tx}" y1="${base}" y2="${base + 5}" stroke="#666"/><text x="${tx}" y="${base + 20}" text-anchor="middle" font-size="12" fill="#8f8f8f">${esc(lab)}</text>`;
  }
  const hj = headIdx ?? n - 1, hx = headIdx !== null ? x(headIdx) : W - M.r - 2, hc = counts[hj];
  const tag = `${headIdx !== null ? clock(ch[headIdx].at) : "Now"} · ${hc} to-do${hc === 1 ? "" : "s"}`;
  svg.innerHTML = `
    <line x1="${M.l}" x2="${W - M.r}" y1="${base}" y2="${base}" stroke="#333"/>
    <text x="0" y="${y(max) + 4}" font-size="12" fill="#8f8f8f">${max}</text><text x="0" y="${base + 4}" font-size="12" fill="#8f8f8f">0</text>
    <path d="${d} V${base} H${x(0)} Z" fill="#3ecf8e" opacity=".12"/><path d="${d}" fill="none" stroke="#3ecf8e" stroke-width="2.5" stroke-linejoin="round"/>
    ${dots}${fade}${ann}${ticks}
    <line x1="${hx}" x2="${hx}" y1="22" y2="${base}" stroke="#ededed" stroke-width="2"/>
    <rect x="${Math.min(Math.max(hx - 70, 0), W - 140)}" y="0" width="140" height="22" rx="5" fill="#ededed"/>
    <text x="${Math.min(Math.max(hx, 70), W - 70)}" y="15" text-anchor="middle" font-size="12" font-weight="600" fill="#121212">${esc(tag)}</text>`;
}
const chartRO = new ResizeObserver(draw); chartRO.observe(fig);

function setupSlider() {   // called whenever history changes
  if (headIdx !== null && headIdx >= history.length) headIdx = null;
  updateSlider();
}
// Rows that would really differ from now if we rewound to just after history id `cutoff`.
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
function sliderCutoff() { return headIdx === null ? null : chrono()[headIdx]?.id ?? null; }
function updateSlider() {
  const cutoff = sliderCutoff();
  if (cutoff === null) { $("slider-text").textContent = "Drag the white line left to pick a time to go back to."; $("rewind").disabled = true; draw(); return; }
  const entry = chrono()[headIdx];
  const n = rowsToRewind(cutoff);
  $("slider-text").innerHTML = `Go back to <b>${esc(when(entry.at))}</b> (${esc(ago(entry.at))}): <b>${n} to-do${n === 1 ? "" : "s"}</b> would change.`;
  $("rewind").disabled = n === 0;
  draw();
}
function pickAt(clientX) {
  const ch = chrono(), n = ch.length; if (!n) return;
  const r = fig.getBoundingClientRect(), sl = slotsOf(ch), last = sl[n - 1];
  const f = (clientX - r.left - M.l) / (r.width - M.l - M.r);
  const want = Math.max(0, Math.min(last, Math.round(f * (last + 0.8))));
  const j = sl.lastIndexOf(want);
  headIdx = want === last ? null : j;
  updateSlider();
}
let dragging = false;
fig.addEventListener("pointerdown", (e) => { dragging = true; fig.setPointerCapture(e.pointerId); pickAt(e.clientX); });
fig.addEventListener("pointermove", (e) => { if (dragging) pickAt(e.clientX); });
fig.addEventListener("pointerup", () => { dragging = false; });
fig.addEventListener("pointercancel", () => { dragging = false; });
$("rewind").addEventListener("click", async () => {
  const cutoff = sliderCutoff();
  if (cutoff === null) return;
  $("rewind").disabled = true;
  const { data, error } = await db.rpc("undo_after", { cutoff });
  if (error) return alertMsg("Going back failed: " + error.message);
  $("undo-text").textContent = `Went back in time: ${data} to-do${data === 1 ? "" : "s"} changed.`;
  $("undo").hidden = true; $("undo-banner").hidden = false;
  setTimeout(() => { $("undo-banner").hidden = true; }, 4000);
  headIdx = null;
  await loadTodos();
  await restorePhotos();
  updateSlider();
});

start();

// Photo button: show when a photo is picked.
function photoPicked() {
  const f = $("photo").files[0];
  $("photo-label").classList.toggle("has", !!f);
  $("photo-text").textContent = f ? "📷 1 photo" : "📷 Photo";
}
$("photo").addEventListener("change", photoPicked);
