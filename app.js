import { Crepe } from 'https://esm.sh/@milkdown/crepe@7.26.1';
import { GitHub } from './github.js';
import {
  drafts, blobs, sync, newDraft, titleOf, joinFrontmatter, rid,
  compressImage, blobToB64, blobToDataURL,
} from './store.js';

const $ = s => document.querySelector(s);
const ui = {
  editor: $('#editor'), drawer: $('#drawer'), list: $('#list'), scrim: $('#scrim'),
  menuBtn: $('#menu-btn'), newBtn: $('#new-btn'), status: $('#status'), words: $('#words'),
  settings: $('#settings'), form: $('#settings-form'), formMsg: $('#settings-msg'),
  syncLabel: $('#sync-label'), chrome: document.body,
};

// ---------- Settings ----------
const CFG_KEY = 'scratch-app:github';
let gh = loadGitHub();
function loadGitHub() {
  try {
    const c = JSON.parse(localStorage.getItem(CFG_KEY) || 'null');
    return c?.token ? new GitHub(c) : null;
  } catch { return null; }
}

// ---------- Slop check ----------
const SLOP_KEY = 'scratch-app:slop';
function setSlop(on) {
  document.body.classList.toggle('slop', on);
  localStorage.setItem(SLOP_KEY, on ? '1' : '0');
  const b = $('#slop-btn');
  b.setAttribute('aria-pressed', String(on));
  b.textContent = `Slop check: ${on ? 'on' : 'off'}`;
}
setSlop(localStorage.getItem(SLOP_KEY) === '1');

// ---------- Writing font ----------
const FONT_KEY = 'scratch-app:font';
function setFont(name) {
  if (name !== 'serif') name = 'mono';
  document.body.dataset.font = name;
  localStorage.setItem(FONT_KEY, name);
  document.querySelectorAll('.font-btn').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.font === name)));
}
setFont(localStorage.getItem(FONT_KEY));
document.querySelectorAll('.font-btn').forEach(b => { b.onclick = () => setFont(b.dataset.font); });

// ---------- State ----------
let crepe = null;
let current = null;        // draft record being edited
let saveTimer = null, syncTimer = null, syncing = false, syncAgain = false;
let lastError = '';

// ---------- Editor ----------
async function openDraft(rec, { save = true } = {}) {
  if (crepe) {
    if (save) await flushSave();
    // Don't leave empty, never-synced drafts lying around.
    if (current && current.id !== rec.id && !current.path && !current.body.trim()) await drafts.del(current.id);
    await crepe.destroy(); crepe = null;
  }
  clearTimeout(saveTimer);
  current = rec;
  localStorage.setItem('scratch-app:last', rec.id);
  ui.editor.innerHTML = '';
  crepe = new Crepe({
    root: ui.editor,
    defaultValue: rec.body || '',
    features: {
      [Crepe.Feature.CodeMirror]: false,
      [Crepe.Feature.Latex]: false,
    },
    featureConfigs: {
      [Crepe.Feature.Placeholder]: { text: 'Start writing…', mode: 'doc' },
      [Crepe.Feature.ImageBlock]: { onUpload: uploadImage, proxyDomURL: displayImage },
    },
  });
  crepe.on(l => l.markdownUpdated((_ctx, md) => onEdit(md)));
  await crepe.create();
  updateWords(rec.body);
  renderList();
}

function onEdit(md) {
  if (!current || md === current.body) return;
  current.body = md;
  current.dirty = true;
  current.updated = Date.now();
  updateWords(md);
  hideChromeWhileTyping();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 300);
  scheduleSync(4000);
  setStatus();
}

// Writes the in-memory draft to IndexedDB, keeping the sync fields (sha, path) that
// a sync running in the background may have just updated.
async function flushSave() {
  clearTimeout(saveTimer);
  const c = current;
  if (c) {
    await drafts.update(c.id, db => {
      if (db?.deleted) return null;
      if (db) {
        c.sha = db.sha; c.path = db.path;
        if (db.body === c.body && db.frontmatter === c.frontmatter) { c.dirty = db.dirty; return null; }
      }
      return { ...c };
    });
  }
  renderList();
}

function updateWords(md = '') {
  const n = (md.replace(/!\[[^\]]*\]\([^)]*\)/g, '').match(/[\p{L}\p{N}'’-]+/gu) || []).length;
  ui.words.textContent = n === 1 ? '1 word' : `${n} words`;
}

// ---------- Images ----------
async function uploadImage(file) {
  const small = await compressImage(file);
  const ext = small.type === 'image/png' ? 'png' : small.type === 'image/gif' ? 'gif' : small.type === 'image/svg+xml' ? 'svg' : 'jpg';
  if (gh && navigator.onLine) {
    const name = `${new Date().toISOString().slice(0, 10)}-${rid()}${rid()}.${ext}`;
    try {
      setStatus('Uploading image…');
      await gh.writeB64(`images/${name}`, await blobToB64(small), undefined, `Add image ${name}`);
      await blobs.put(`images/${name}`, small);
      setStatus();
      return `../images/${name}`; // relative to drafts/, so it also renders on GitHub
    } catch (e) {
      lastError = 'Image upload failed, kept it inside the draft instead.';
      setStatus();
    }
  }
  return blobToDataURL(small); // offline or local-only: embed in the draft
}

const objectURLs = new Map();
async function displayImage(url) {
  const m = url.match(/^(?:\.\.\/)?(images\/[^?#]+)$/);
  if (!m) return url;
  const path = m[1];
  if (objectURLs.has(path)) return objectURLs.get(path);
  let blob = await blobs.get(path);
  if (!blob && gh) {
    try { blob = await gh.readBlob(path); await blobs.put(path, blob); } catch { return url; }
  }
  if (!blob) return url;
  const u = URL.createObjectURL(blob);
  objectURLs.set(path, u);
  return u;
}

// ---------- Drafts list ----------
async function sortedDrafts() {
  return (await drafts.all()).filter(d => !d.deleted).sort((a, b) => b.updated - a.updated);
}

async function renderList() {
  const all = await sortedDrafts();
  ui.list.innerHTML = '';
  for (const d of all) {
    const li = document.createElement('li');
    li.className = 'item' + (current && d.id === current.id ? ' active' : '');
    const t = document.createElement('div');
    t.className = 'item-title';
    t.textContent = titleOf(current && d.id === current.id ? current.body : d.body);
    const meta = document.createElement('div');
    meta.className = 'item-meta';
    meta.textContent = relTime(d.updated) + (d.dirty && gh ? ' · not synced' : '');
    li.append(t, meta);
    li.onclick = async () => {
      if (!current || d.id !== current.id) await openDraft(await drafts.get(d.id));
      if (matchMedia('(max-width: 900px)').matches) toggleDrawer(false);
    };
    ui.list.append(li);
  }
}

function relTime(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

async function createDraft() {
  // Reuse the current draft if it is still empty.
  if (current && !current.body.trim()) { toggleDrawer(false); return; }
  const rec = newDraft();
  await drafts.put(rec);
  await openDraft(rec);
  toggleDrawer(false);
}

async function deleteCurrent() {
  if (!current) return;
  if (!confirm(`Delete “${titleOf(current.body)}”?`)) return;
  const rec = { ...current, deleted: true, dirty: false };
  current = null;
  if (rec.path) await drafts.put(rec); else await drafts.del(rec.id);
  const next = (await sortedDrafts())[0];
  await openDraft(next || await freshDraft());
  scheduleSync(500);
}

async function freshDraft() { const r = newDraft(); await drafts.put(r); return r; }

function download() {
  if (!current) return;
  const name = current.path ? current.path.split('/').pop() : `${titleOf(current.body).toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([joinFrontmatter(current)], { type: 'text/markdown' }));
  a.download = name;
  a.click();
}

async function copyMarkdown() {
  if (!current) return;
  await navigator.clipboard.writeText(joinFrontmatter(current));
  setStatus('Copied');
  setTimeout(setStatus, 1200);
}

// ---------- Sync ----------
function scheduleSync(ms) {
  if (!gh) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(runSync, ms);
}

async function runSync() {
  if (!gh || !navigator.onLine) { setStatus(); return; }
  if (syncing) { syncAgain = true; return; }
  syncing = true; setStatus('Syncing…');
  try {
    await flushSave();
    const changed = await sync(gh);
    lastError = changed.has('conflict') ? 'Edited in two places, so both versions were kept (see “-conflict” draft).' : '';
    if (current) {
      const fresh = (await drafts.get(current.id)) || (current.path && await drafts.get(current.path));
      if (!fresh) {
        const next = (await sortedDrafts())[0];
        await openDraft(next || await freshDraft(), { save: false });
      } else if (fresh.id !== current.id || (changed.has(current.id) && !current.dirty)) {
        await openDraft(fresh, { save: false }); // pulled a newer version
      } else {
        await flushSave(); // picks up the new sha and sync state
      }
    }
  } catch (e) {
    console.error(e);
    lastError = e.status === 401 ? 'GitHub token expired or was revoked. Update it in Settings.' : 'Sync failed, will retry.';
    scheduleSync(30000);
  } finally {
    syncing = false;
    renderList();
    setStatus();
    if (syncAgain) { syncAgain = false; scheduleSync(500); }
  }
}

function setStatus(text) {
  let label, state;
  if (text) { label = text; state = 'busy'; }
  else if (lastError) { label = lastError; state = 'error'; }
  else if (!gh) { label = 'Local'; state = 'local'; }
  else if (!navigator.onLine) { label = 'Offline'; state = 'pending'; }
  else if (current?.dirty) { label = 'Saving…'; state = 'pending'; }
  else { label = 'Live'; state = 'ok'; }
  ui.status.dataset.state = state;
  ui.status.querySelector('.label').textContent = label;
  ui.status.title = { local: 'Saved on this device only. Connect GitHub in Settings to sync.',
    ok: `Synced with ${gh ? gh.owner + '/' + gh.repo : 'GitHub'}`, pending: 'Changes will sync when possible' }[state] || '';
  ui.syncLabel.textContent = gh ? `${gh.owner}/${gh.repo}` : 'Not connected';
}

// ---------- Chrome (fades away while you write) ----------
let chromeTimer;
function hideChromeWhileTyping() {
  ui.chrome.classList.add('typing');
  clearTimeout(chromeTimer);
}
function showChrome() {
  clearTimeout(chromeTimer);
  chromeTimer = setTimeout(() => ui.chrome.classList.remove('typing'), 60);
}
addEventListener('mousemove', showChrome, { passive: true });
addEventListener('touchstart', e => { if (!ui.editor.contains(e.target)) showChrome(); }, { passive: true });

function toggleDrawer(open = !ui.chrome.classList.contains('drawer-open')) {
  ui.chrome.classList.toggle('drawer-open', open);
  localStorage.setItem('scratch-app:drawer', open ? '1' : '0');
  if (open) { renderList(); showChrome(); }
}

// ---------- Settings dialog ----------
function openSettings() {
  const c = JSON.parse(localStorage.getItem(CFG_KEY) || '{}');
  ui.form.owner.value = c.owner || '';
  ui.form.repo.value = c.repo || '';
  ui.form.branch.value = c.branch || 'main';
  ui.form.token.value = c.token || '';
  ui.formMsg.textContent = '';
  $('#disconnect').hidden = !gh;
  ui.settings.showModal();
}

ui.form.addEventListener('submit', async e => {
  e.preventDefault();
  if (e.submitter?.value === 'cancel') { ui.settings.close(); return; }
  const cfg = {
    owner: ui.form.owner.value.trim(),
    repo: ui.form.repo.value.trim().replace(/\.git$/, ''),
    branch: ui.form.branch.value.trim() || 'main',
    token: ui.form.token.value.trim(),
  };
  const candidate = new GitHub(cfg);
  ui.formMsg.textContent = 'Checking…';
  try {
    await candidate.check();
  } catch (err) {
    ui.formMsg.textContent = err.message;
    return;
  }
  localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
  gh = candidate;
  lastError = '';
  ui.settings.close();
  runSync();
});

$('#disconnect').onclick = () => {
  if (!confirm('Disconnect GitHub on this device? Your drafts stay here and on GitHub.')) return;
  localStorage.removeItem(CFG_KEY);
  gh = null; lastError = '';
  ui.settings.close();
  setStatus();
};

// ---------- Wiring ----------
ui.menuBtn.onclick = () => toggleDrawer();
ui.scrim.onclick = () => toggleDrawer(false);
ui.newBtn.onclick = createDraft;
$('#settings-btn').onclick = openSettings;
$('#sync-btn').onclick = () => gh ? runSync() : openSettings();
$('#delete-btn').onclick = deleteCurrent;
$('#download-btn').onclick = download;
$('#copy-btn').onclick = copyMarkdown;
$('#slop-btn').onclick = () => setSlop(!document.body.classList.contains('slop'));

addEventListener('keydown', e => {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key === '\\') { e.preventDefault(); toggleDrawer(); }
  else if (mod && e.altKey && (e.key === 'n' || e.code === 'KeyN')) { e.preventDefault(); createDraft(); }
  else if (mod && e.altKey && e.code === 'KeyS') { e.preventDefault(); setSlop(!document.body.classList.contains('slop')); }
  else if (mod && e.key === 's') { e.preventDefault(); flushSave().then(runSync); }
  else if (e.key === 'Escape' && ui.chrome.classList.contains('drawer-open') && !ui.settings.open) toggleDrawer(false);
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { flushSave(); if (current?.dirty) runSync(); }
  else scheduleSync(200); // pull edits made elsewhere (e.g. by Claude)
});
addEventListener('online', () => { setStatus(); scheduleSync(200); });
addEventListener('offline', () => setStatus());
setInterval(() => { if (document.visibilityState === 'visible') scheduleSync(0); }, 60_000);

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// ---------- Start ----------
(async () => {
  if (localStorage.getItem('scratch-app:drawer') === '1' && matchMedia('(min-width: 901px)').matches) {
    ui.chrome.classList.add('drawer-open');
  }
  const all = await sortedDrafts();
  const last = localStorage.getItem('scratch-app:last');
  const start = all.find(d => d.id === last) || all[0] || await freshDraft();
  await openDraft(start);
  setStatus();
  if (gh) runSync();
})();
