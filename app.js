import { Crepe } from 'https://esm.sh/@milkdown/crepe@7.26.1';
import { GitHub, syncErrorMessage } from './github.js';
import {
  drafts, blobs, sync, newDraft, titleOf, joinFrontmatter, rid,
  compressImage, blobToB64, blobToDataURL, tagsOf, withTags, cleanTag,
} from './store.js';

const $ = s => document.querySelector(s);
const ui = {
  editor: $('#editor'), doc: $('#doc'), tagbar: $('#tagbar'), tagFilter: $('#tag-filter'),
  formatbar: $('#formatbar'), imageInput: $('#image-input'), drawer: $('#drawer'), list: $('#list'), scrim: $('#scrim'),
  menuBtn: $('#menu-btn'), newBtn: $('#new-btn'), status: $('#status'), words: $('#words'),
  settings: $('#settings'), form: $('#settings-form'), formMsg: $('#settings-msg'),
  syncLabel: $('#sync-label'), chrome: document.body,
};

// Phones and tablets get a formatting bar above the keyboard instead of the floating
// selection toolbar, which fights the system's own text menu there.
const touch = matchMedia('(hover: none) and (pointer: coarse)').matches;
document.body.classList.toggle('touch', touch);

// ---------- Settings ----------
const CFG_KEY = 'scratch-app:github';
let gh = loadGitHub();
function loadGitHub() {
  try {
    const c = JSON.parse(localStorage.getItem(CFG_KEY) || 'null');
    return c?.token ? new GitHub(c) : null;
  } catch { return null; }
}

// ---------- Writing font ----------
// mono = Paper Mono, serif = EB Garamond, antislop = Slop Sans (underlines stock AI phrases)
const FONT_KEY = 'scratch-app:font';
const FONTS = ['mono', 'serif', 'antislop'];
function setFont(name) {
  if (!FONTS.includes(name)) name = 'mono';
  document.body.dataset.font = name;
  localStorage.setItem(FONT_KEY, name);
  document.querySelectorAll('.font-btn').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.font === name)));
}
// A device that had the old "slop check" switched on opens in Antislop.
if (localStorage.getItem('scratch-app:slop') === '1') localStorage.setItem(FONT_KEY, 'antislop');
localStorage.removeItem('scratch-app:slop');
setFont(localStorage.getItem(FONT_KEY));
document.querySelectorAll('.font-btn').forEach(b => { b.onclick = () => setFont(b.dataset.font); });
// Load the other writing fonts once the app is idle, so switching fonts is instant.
(window.requestIdleCallback || (fn => setTimeout(fn, 1500)))(() => {
  ['20px "EB Garamond"', 'italic 20px "EB Garamond"', '20px "Slop Sans"'].forEach(f => document.fonts.load(f).catch(() => {}));
});

// ---------- State ----------
let crepe = null;
let current = null;        // draft record being edited
let saveTimer = null, syncTimer = null, syncing = false, syncAgain = false;
let lastError = '';
let lastErrorDetail = ''; // why a sync failed, shown on hover only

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
  ui.doc.innerHTML = '';
  crepe = new Crepe({
    root: ui.doc,
    defaultValue: rec.body || '',
    features: {
      [Crepe.Feature.CodeMirror]: false,
      [Crepe.Feature.Latex]: false,
      [Crepe.Feature.Toolbar]: !touch,
    },
    featureConfigs: {
      [Crepe.Feature.Placeholder]: { text: 'Start writing…', mode: 'doc' },
      // The drawn cursor hides the native caret and selection handles on phones.
      [Crepe.Feature.Cursor]: { virtual: !touch },
      [Crepe.Feature.ImageBlock]: { onUpload: uploadImage, proxyDomURL: displayImage },
    },
  });
  crepe.on(l => l.markdownUpdated((_ctx, md) => onEdit(md)));
  await crepe.create();
  editorView()?.setProps({ handleTextInput: checklistShortcut });
  updateWords(rec.body);
  renderTags();
  renderList();
  refreshBar();
}

// ---------- Editor commands (used by the formatting bar and shortcuts) ----------
const editorView = () => { try { return crepe?.editor.ctx.get('editorView'); } catch { return null; } };
function run(name, payload) {
  if (!crepe) return;
  crepe.editor.action(ctx => ctx.get('commands').call(name, payload));
  refreshBar();
}

// Google Docs style: "[] " (or "[x] ") at the start of a line starts a checklist.
function checklistShortcut(view, from, to, text) {
  if (text !== ' ') return false;
  const { $from } = view.state.selection;
  if ($from.parent.type.name !== 'paragraph') return false;
  const m = $from.parent.textBetween(0, $from.parentOffset, null, '\ufffc').match(/^\[([ xX]?)\]$/);
  if (!m) return false;
  const inItem = $from.depth >= 2 && $from.node(-1).type.name === 'list_item';
  if (inItem && $from.node(-1).attrs.checked != null) return false;
  const checked = m[1].toLowerCase() === 'x';
  let tr = view.state.tr.delete($from.start(), to);
  if (inItem) {
    const pos = $from.before(-1);
    tr = tr.setNodeMarkup(pos, undefined, { ...$from.node(-1).attrs, checked });
    view.dispatch(tr);
  } else {
    view.dispatch(tr);
    run('ToggleTaskList');
    if (checked) setChecked(true);
  }
  refreshBar();
  return true;
}

function setChecked(checked) {
  const view = editorView();
  const { $from } = view.state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (node.type.name === 'list_item') {
      view.dispatch(view.state.tr.setNodeMarkup($from.before(d), undefined, { ...node.attrs, checked }));
      return;
    }
  }
}

function blockState() {
  const view = editorView();
  if (!view) return {};
  const { state } = view;
  const { $from, from, to, empty } = state.selection;
  const has = name => {
    const type = state.schema.marks[name];
    if (!type) return false;
    return empty ? !!type.isInSet(state.storedMarks || $from.marks()) : state.doc.rangeHasMark(from, to, type);
  };
  let item = null, list = null, quote = false;
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d).type.name;
    if (n === 'list_item' && !item) item = $from.node(d);
    if ((n === 'bullet_list' || n === 'ordered_list') && !list) list = n;
    if (n === 'blockquote') quote = true;
  }
  const task = item?.attrs.checked != null;
  const h = $from.parent.type.name === 'heading' ? $from.parent.attrs.level : 0;
  return {
    h1: h === 1, h2: h === 2, h3: h === 3, text: !h && $from.parent.type.name === 'paragraph' && !list && !quote,
    bold: has('strong'), italic: has('emphasis'), strike: has('strike_through'), link: has('link'),
    check: task, bullet: list === 'bullet_list' && !task, ordered: list === 'ordered_list', quote,
  };
}

// Opens the editor's own link box (two commands share the name ToggleLink, so go through its API).
function toggleLink() {
  crepe?.editor.action(ctx => {
    const { from, to } = ctx.get('editorView').state.selection;
    const api = ctx.get('linkTooltipAPICtx');
    if (blockState().link) api.removeLink(from, to); else api.addLink(from, to);
  });
  refreshBar();
}

function heading(level) {
  if (blockState()[`h${level}`]) run('TurnIntoText');
  else run('WrapInHeading', level);
}

const BAR = {
  h1: () => heading(1), h2: () => heading(2), h3: () => heading(3), text: () => run('TurnIntoText'),
  bold: () => run('ToggleStrong'), italic: () => run('ToggleEmphasis'), strike: () => run('ToggleStrikeThrough'),
  check: () => run('ToggleTaskList'), bullet: () => run('ToggleBulletList'), ordered: () => run('ToggleOrderedList'),
  quote: () => run('ToggleBlockquote'),
  link: toggleLink, hr: () => run('InsertHr'),
  image: () => ui.imageInput.click(),
  done: () => { editorView()?.dom.blur(); showBar(false); },
};

let barFrame = 0;
function refreshBar() {
  if (!touch) return;
  cancelAnimationFrame(barFrame);
  barFrame = requestAnimationFrame(() => {
    const s = blockState();
    ui.formatbar.querySelectorAll('button[data-cmd]').forEach(b => b.classList.toggle('active', !!s[b.dataset.cmd]));
  });
}

function showBar(on) {
  if (!touch || ui.formatbar.hidden === !on) return;
  ui.formatbar.hidden = !on;
  document.body.classList.toggle('bar-open', on);
  if (on) { placeBar(); refreshBar(); setTimeout(revealCaret, 300); }
}

// Keep the bar on top of the on-screen keyboard (iOS overlays the keyboard instead of resizing the page).
let placeFrame = 0, lastBottom = -1;
function placeBar() {
  cancelAnimationFrame(placeFrame);
  placeFrame = requestAnimationFrame(() => {
    const vv = window.visualViewport;
    if (!vv || ui.formatbar.hidden) return;
    const covered = Math.max(0, Math.round(innerHeight - (vv.height + vv.offsetTop)));
    const t = covered ? `translateY(${-covered}px)` : '';
    if (ui.formatbar.style.transform !== t) ui.formatbar.style.transform = t;
    ui.formatbar.classList.toggle('over-keyboard', covered > 0);
    // The editor scrolls the caret into view against the full window, which on iOS includes the part
    // under the keyboard. Tell it how much is hidden (keyboard + bar), so the line you're typing stays
    // above the bar. Only when that changes: updating it on every scroll makes the page jitter.
    const keyboard = Math.max(0, Math.round(innerHeight - vv.height));
    const bottom = keyboard + ui.formatbar.offsetHeight + 24;
    const view = editorView();
    if (view && Math.abs(bottom - lastBottom) > 8) {
      lastBottom = bottom;
      const m = { top: 70, bottom, left: 0, right: 0 };
      view.setProps({ scrollMargin: m, scrollThreshold: m });
    }
  });
}

// Keeps the caret visible after the keyboard opens or the bar appears.
function revealCaret() {
  const view = editorView();
  if (!view || !view.hasFocus()) return;
  view.dispatch(view.state.tr.scrollIntoView());
}

if (touch) {
  // Buttons must not take focus away from the text, or the keyboard closes.
  ui.formatbar.addEventListener('pointerdown', e => { if (e.target.closest('button')) e.preventDefault(); });
  ui.formatbar.addEventListener('mousedown', e => e.preventDefault());
  ui.formatbar.addEventListener('click', e => {
    const b = e.target.closest('button[data-cmd]');
    if (b) BAR[b.dataset.cmd]?.();
  });
  ui.doc.addEventListener('focusin', () => showBar(true));
  ui.doc.addEventListener('focusout', () => setTimeout(() => {
    if (!ui.doc.contains(document.activeElement)) showBar(false);
  }, 150));
  document.addEventListener('selectionchange', refreshBar);
  let lastVVHeight = window.visualViewport?.height;
  window.visualViewport?.addEventListener('resize', () => {
    placeBar();
    const h = window.visualViewport.height;
    if (Math.abs(h - lastVVHeight) > 100) setTimeout(revealCaret, 80); // keyboard opened or closed
    lastVVHeight = h;
  });
  window.visualViewport?.addEventListener('scroll', placeBar);
}

ui.imageInput.addEventListener('change', async () => {
  const file = ui.imageInput.files[0];
  ui.imageInput.value = '';
  if (!file || !crepe) return;
  const src = await uploadImage(file);
  crepe.editor.action(ctx => {
    const view = ctx.get('editorView');
    const node = view.state.schema.nodes['image-block'].create({ src });
    ctx.get('commands').call('AddBlockType', { nodeType: node });
    view.focus();
  });
});

// ---------- Tags (chips, kept in the draft's front matter) ----------
function hue(tag) {
  let h = 0;
  for (const c of tag) h = (h * 31 + c.codePointAt(0)) % 360;
  return h;
}
function chip(tag, { onRemove, onClick, pressed } = {}) {
  const el = document.createElement(onClick ? 'button' : 'span');
  el.className = 'chip';
  el.style.setProperty('--h', hue(tag));
  el.textContent = tag;
  if (onClick) { el.type = 'button'; el.onclick = onClick; el.setAttribute('aria-pressed', String(!!pressed)); }
  if (onRemove) {
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'chip-x'; x.textContent = '×';
    x.setAttribute('aria-label', `Remove tag ${tag}`);
    x.onclick = e => { e.stopPropagation(); onRemove(); };
    el.append(x);
  }
  return el;
}

async function allTags() {
  const counts = new Map();
  for (const d of await sortedDrafts()) {
    const fm = current && d.id === current.id ? current.frontmatter : d.frontmatter;
    for (const t of tagsOf(fm)) counts.set(t, (counts.get(t) || 0) + 1);
  }
  return [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b));
}

function setCurrentTags(tags) {
  if (!current) return;
  current.frontmatter = withTags(current.frontmatter, tags);
  current.dirty = true;
  current.updated = Date.now();
  flushSave();
  scheduleSync(1500);
  setStatus();
  renderTags();
}

function renderTags({ editing = false } = {}) {
  const tags = tagsOf(current?.frontmatter);
  ui.tagbar.innerHTML = '';
  for (const t of tags) ui.tagbar.append(chip(t, { onRemove: () => setCurrentTags(tags.filter(x => x !== t)) }));
  if (!editing) {
    const add = document.createElement('button');
    add.type = 'button'; add.className = 'chip add';
    add.textContent = tags.length ? '+' : '+ Tag';
    add.setAttribute('aria-label', 'Add a tag');
    add.onclick = () => renderTags({ editing: true });
    ui.tagbar.append(add);
    return;
  }
  const input = document.createElement('input');
  input.className = 'chip-input';
  input.placeholder = 'tag';
  input.setAttribute('list', 'tag-options');
  input.autocapitalize = 'off'; input.autocomplete = 'off'; input.spellcheck = false;
  const options = document.createElement('datalist');
  options.id = 'tag-options';
  allTags().then(all => all.filter(t => !tags.includes(t)).forEach(t => options.append(new Option(t))));
  let closing = false;
  const commit = (keepOpen) => {
    const t = cleanTag(input.value);
    input.value = '';
    if (t && !tagsOf(current?.frontmatter).includes(t)) {
      setCurrentTags([...tagsOf(current?.frontmatter), t]);
      if (keepOpen) renderTags({ editing: true });
    } else if (!keepOpen) renderTags();
  };
  input.onkeydown = e => {
    if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); closing = true; commit(true); }
    else if (e.key === 'Escape') { closing = true; renderTags(); }
    else if (e.key === 'Backspace' && !input.value && tags.length) { closing = true; setCurrentTags(tags.slice(0, -1)); renderTags({ editing: true }); }
  };
  input.onblur = () => { if (!closing) commit(false); };
  ui.tagbar.append(input, options);
  input.focus();
}

function onEdit(md) {
  if (!current || md === current.body) return;
  current.body = md;
  current.dirty = true;
  current.updated = Date.now();
  updateWords(md);
  if (ui.doc.contains(document.activeElement)) hideChromeWhileTyping(); // not for the editor's own tidy-up on blur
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

let tagFilter = localStorage.getItem('scratch-app:tag') || '';
function setTagFilter(t) {
  tagFilter = t;
  localStorage.setItem('scratch-app:tag', t);
  renderList();
}

async function renderList() {
  let all = await sortedDrafts();
  const fmOf = d => current && d.id === current.id ? current.frontmatter : d.frontmatter;
  const tags = await allTags();
  if (tagFilter && !tags.includes(tagFilter)) tagFilter = '';
  ui.tagFilter.hidden = !tags.length;
  ui.tagFilter.innerHTML = '';
  if (tags.length) {
    const allBtn = document.createElement('button');
    allBtn.type = 'button'; allBtn.className = 'chip plain'; allBtn.textContent = 'All';
    allBtn.setAttribute('aria-pressed', String(!tagFilter));
    allBtn.onclick = () => setTagFilter('');
    ui.tagFilter.append(allBtn);
    for (const t of tags) ui.tagFilter.append(chip(t, { pressed: t === tagFilter, onClick: () => setTagFilter(t === tagFilter ? '' : t) }));
  }
  if (tagFilter) all = all.filter(d => tagsOf(fmOf(d)).includes(tagFilter));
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
    const dTags = tagsOf(fmOf(d));
    if (dTags.length) {
      const row = document.createElement('div');
      row.className = 'item-tags';
      dTags.forEach(tg => row.append(chip(tg)));
      li.append(row);
    }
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
  if (tagFilter) rec.frontmatter = withTags('', [tagFilter]); // stays in the list you're looking at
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
    console.error('Sync failed:', e);
    lastError = 'Sync failed';
    lastErrorDetail = syncErrorMessage(e);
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
    ok: `Synced with ${gh ? gh.owner + '/' + gh.repo : 'GitHub'}`, pending: 'Changes will sync when possible',
    error: lastError === 'Sync failed' ? lastErrorDetail : '' }[state] || '';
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

// Scrolling down tucks the menu button and status away; they come back when you scroll up a little,
// reach the top, or finish writing (the keyboard closes).
let lastY = scrollY, upTravel = 0;
addEventListener('scroll', () => {
  const y = scrollY, max = document.documentElement.scrollHeight - innerHeight;
  const dy = y - lastY;
  lastY = y;
  // While you're writing, the page scrolls to follow the caret: leave the chrome hidden until you stop.
  if (ui.doc.contains(document.activeElement)) { upTravel = 0; return; }
  if (y <= 40) { upTravel = 0; showChrome(); return; }
  if (dy > 0) { upTravel = 0; if (!ui.chrome.classList.contains('drawer-open')) hideChromeWhileTyping(); }
  else if (dy < 0 && y < max - 4 && (upTravel -= dy) > 80) showChrome(); // not the bounce at the bottom
}, { passive: true });
ui.doc.addEventListener('focusout', () => setTimeout(() => {
  if (!ui.doc.contains(document.activeElement)) showChrome();
}, 150));
addEventListener('touchstart', e => { if (!ui.doc.contains(e.target) && !ui.formatbar.contains(e.target)) showChrome(); }, { passive: true });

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

addEventListener('keydown', e => {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key === '\\') { e.preventDefault(); toggleDrawer(); }
  else if (mod && e.altKey && (e.key === 'n' || e.code === 'KeyN')) { e.preventDefault(); createDraft(); }
  else if (mod && e.key === 's') { e.preventDefault(); flushSave().then(runSync); }
  else if (mod && e.shiftKey && e.code === 'Digit9' && ui.doc.contains(document.activeElement)) { e.preventDefault(); run('ToggleTaskList'); } // as in Google Docs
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
