// The editor (Milkdown Crepe 7.26.1), bundled into one file and served with the app, so an offline copy
// can never end up with mismatched pieces of it.
// The bundle also exports ProseMirror's Decoration and DecorationSet (used for boards).
import { Crepe, Decoration, DecorationSet } from './vendor/crepe.js';
import { GitHub, syncErrorMessage } from './github.js';
import {
  drafts, blobs, sync, newDraft, titleOf, joinFrontmatter, rid,
  compressImage, blobToB64, blobToDataURL, tagsOf, withTags, cleanTag, isPinned, withPinned,
} from './store.js';

const $ = s => document.querySelector(s);
const ui = {
  editor: $('#editor'), doc: $('#doc'), tagbar: $('#tagbar'), tagFilter: $('#tag-filter'),
  drawer: $('#drawer'), list: $('#list'), scrim: $('#scrim'),
  menuBtn: $('#menu-btn'), newBtn: $('#new-btn'), status: $('#status'), words: $('#words'),
  settings: $('#settings'), drawer: $('#drawer'), form: $('#settings-form'), formMsg: $('#settings-msg'),
  syncLabel: $('#sync-label'), chrome: document.body,
};

// On phones and tablets, formatting is done from the "/" menu: the floating selection toolbar
// fights the system's own text menu there.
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
// mono = Paper Mono, serif = EB Garamond
const FONT_KEY = 'scratch-app:font';
const FONTS = ['mono', 'serif'];
// Changing font: the words soften and fade, the new font (loaded first, so it never flashes in late)
// comes into focus, and the line you were reading stays where it was.
const FONT_FACE = { mono: '16px "Paper Mono"', serif: '16px "EB Garamond"' };
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
let fontSwap = 0;
async function setFont(name, { animate = false } = {}) {
  if (!FONTS.includes(name)) name = 'mono';
  const body = document.body;
  localStorage.setItem(FONT_KEY, name);
  document.querySelectorAll('.font-btn').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.font === name)));
  syncChoices(animate);
  const swap = ++fontSwap;
  if (!animate || body.dataset.font === name || reducedMotion()) { body.classList.remove('font-out', 'font-in'); body.dataset.font = name; return; }
  body.classList.remove('font-in');
  body.classList.toggle('font-up', name === 'mono'); // Paper Mono sits higher, so it comes up into place
  body.classList.add('font-out');
  await Promise.all([document.fonts.load(FONT_FACE[name]).catch(() => {}), new Promise(r => setTimeout(r, 200))]);
  if (swap !== fontSwap) return; // you picked again meanwhile
  const anchor = readingAnchor();
  body.dataset.font = name;
  if (anchor) scrollBy(0, anchor.el.getBoundingClientRect().top - anchor.top);
  body.classList.remove('font-out');
  body.classList.add('font-in');
  setTimeout(() => { if (swap === fontSwap) body.classList.remove('font-in'); }, 600);
}
// The first block of the draft that's showing near the top of the screen.
function readingAnchor() {
  if (scrollY < 20) return null;
  const root = document.querySelector('#doc .ProseMirror');
  for (const el of root?.children || []) {
    const top = el.getBoundingClientRect().top;
    if (el.getBoundingClientRect().bottom > 80) return { el, top };
  }
  return null;
}
// Two-way choices (font, spacing): the highlight slides to the one you pick.
function syncChoices(animate = false) {
  document.querySelectorAll('.choice').forEach(group => {
    let thumb = group.querySelector(':scope > .choice-thumb');
    if (!thumb) { thumb = Object.assign(document.createElement('span'), { className: 'choice-thumb' }); thumb.setAttribute('aria-hidden', 'true'); group.prepend(thumb); }
    const on = group.querySelector('[aria-pressed="true"]');
    if (!on || !on.offsetWidth) return; // not on screen (a closed dialog); placed when it opens
    if (!animate) thumb.style.transition = 'none';
    Object.assign(thumb.style, { width: on.offsetWidth + 'px', height: on.offsetHeight + 'px', transform: `translate(${on.offsetLeft}px, ${on.offsetTop}px)`, opacity: '1' });
    if (!animate) { void thumb.offsetWidth; thumb.style.transition = ''; }
  });
}
addEventListener('resize', () => syncChoices());
document.fonts?.ready.then(() => syncChoices());
localStorage.removeItem('scratch-app:slop');
setFont(localStorage.getItem(FONT_KEY));
document.querySelectorAll('.font-btn').forEach(b => { b.onclick = () => setFont(b.dataset.font, { animate: true }); });
// Space after paragraphs: "spaced" (a gap after each paragraph) or "tight" (none).
function setSpacing(name) {
  if (name !== 'tight') name = 'spaced';
  document.body.dataset.space = name;
  localStorage.setItem('scratch-app:space', name);
  document.querySelectorAll('.space-btn').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.space === name)));
  syncChoices(true);
}
setSpacing(localStorage.getItem('scratch-app:space'));
document.querySelectorAll('.space-btn').forEach(b => { b.onclick = () => setSpacing(b.dataset.space); });
// Theme: auto (follows the phone), light or dark. The page applies it before drawing (index.html).
const THEME_KEY = 'scratch-app:theme';
function setTheme(name, { animate = false } = {}) {
  if (!['light', 'dark'].includes(name)) name = 'auto';
  localStorage.setItem(THEME_KEY, name);
  document.querySelectorAll('.theme-btn').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themeChoice === name)));
  syncChoices(animate);
  const apply = () => window.__applyTheme?.(name);
  if (animate && document.startViewTransition && !reducedMotion()) document.startViewTransition(apply);
  else apply();
}
setTheme(localStorage.getItem(THEME_KEY));
document.querySelectorAll('.theme-btn').forEach(b => { b.onclick = () => setTheme(b.dataset.themeChoice, { animate: true }); });
// Load the other writing fonts once the app is idle, so switching fonts is instant.
(window.requestIdleCallback || (fn => setTimeout(fn, 1500)))(() => {
  ['20px "EB Garamond"', 'italic 20px "EB Garamond"'].forEach(f => document.fonts.load(f).catch(() => {}));
});

// ---------- State ----------
let crepe = null;
let current = null;        // draft record being edited
let saveTimer = null, syncTimer = null, syncing = false, syncAgain = false;
// Wait this long after your last keystroke before committing to GitHub, so a writing session
// becomes a few commits rather than dozens. Leaving the app (or switching away) still syncs at once.
const PUSH_AFTER = 45_000;
let lastEdit = 0;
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
  if (painting) setPainting(false);
  current = rec;
  localStorage.setItem('scratch-app:last', rec.id);
  ui.doc.innerHTML = '';
  ui.doc.classList.remove('entering'); void ui.doc.offsetWidth; ui.doc.classList.add('entering');
  clearTimeout(openDraft.t); openDraft.t = setTimeout(() => ui.doc.classList.remove('entering'), 500);
  crepe = new Crepe({
    root: ui.doc,
    defaultValue: rec.body || '',
    features: {
      [Crepe.Feature.CodeMirror]: false,
      [Crepe.Feature.Latex]: false,
      [Crepe.Feature.Toolbar]: !touch,
    },
    featureConfigs: {
      [Crepe.Feature.Placeholder]: { text: touch ? 'Start writing… type / for headings, lists, images' : 'Start writing…', mode: 'doc' },
      // The drawn cursor hides the native caret and selection handles on phones.
      [Crepe.Feature.Cursor]: { virtual: !touch },
      [Crepe.Feature.ImageBlock]: { onUpload: uploadImage, proxyDomURL: displayImage },
      [Crepe.Feature.BlockEdit]: { buildMenu: addStyleItems, listGroup: { taskList: { label: 'Checklist' } } },
      [Crepe.Feature.ListItem]: { checkBoxCheckedIcon: CHECKED_ICON, checkBoxUncheckedIcon: UNCHECKED_ICON },
      [Crepe.Feature.Toolbar]: { buildToolbar: addToolbarItems },
    },
  });
  crepe.on(l => l.markdownUpdated((_ctx, md) => onEdit(md)));
  await crepe.create();
  editorView()?.setProps({
    handleTextInput: (view, from, to, text) => carouselTextInput(view, text) || checklistShortcut(view, from, to, text),
    handleKeyDown: (view, e) => paintKeys(view, e) || carouselEnter(view, e) || emptyListEnter(view, e) || checkedEnter(view, e),
    handlePaste: pasteLinkOverSelection,
  });
  if (editorView()) useVideoViews(editorView());
  editorView()?.setProps({ decorations: boardDecorations });
  if (touch) editorView()?.dom.addEventListener('beforeinput', listEnter);
  else editorView()?.dom.addEventListener('mouseup', paintOnMouseUp);
  updateWords(rec.body);
  countWords(rec);
  renderTags();
  renderList();
}

// ---------- Editor commands (used by the formatting bar and shortcuts) ----------
const editorView = () => { try { return crepe?.editor.ctx.get('editorView'); } catch { return null; } };
function run(name, payload) {
  if (!crepe) return;
  crepe.editor.action(ctx => ctx.get('commands').call(name, payload));
}

// Checkboxes drawn with a finer line than Crepe's.
const UNCHECKED_ICON = '<svg viewBox="0 0 24 24" width="24" height="24"><rect x="4.75" y="4.75" width="14.5" height="14.5" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
const CHECKED_ICON = '<svg viewBox="0 0 24 24" width="24" height="24"><rect x="4" y="4" width="16" height="16" rx="3" fill="currentColor"/><path d="m8.2 12.2 2.6 2.6 5-5.4" fill="none" stroke="var(--bg)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// Selection toolbar (desktop): a Checklist button that turns the selected lines or lists into a checklist.
function addToolbarItems(builder) {
  builder.addGroup('lists', 'Lists').addItem('checklist', {
    icon: UNCHECKED_ICON, label: 'Checklist',
    active: ctx => listsInSelection(ctx.get('editorView').state).every(l => l.kind === 'task') && listsInSelection(ctx.get('editorView').state).length > 0,
    onRun: ctx => toggleChecklist(ctx.get('editorView')),
  });
  // The format painter goes first, at the left end. The builder only appends groups, so add one at
  // the end and shift every group's contents along by one.
  const keys = ['formatting', 'function', 'lists'];
  const groups = keys.map(k => { try { return builder.getGroup(k).group; } catch { return null; } }).filter(Boolean);
  const last = builder.addGroup('paint', 'Paint').group;
  const all = [...groups, last];
  const contents = all.map(g => ({ key: g.key, label: g.label, items: g.items }));
  const paint = { key: 'paint', label: 'Paint', items: [{
    key: 'paint', label: 'Paint format', icon: BRUSH_ICON,
    shortcut: /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘⌥C, then ⌘⌥V' : 'Ctrl+Alt+C, then Ctrl+Alt+V',
    active: () => painting,
    onRun: ctx => painting ? setPainting(false) : startPainting(ctx.get('editorView')),
  }] };
  [paint, ...contents.slice(0, -1)].forEach((c, i) => Object.assign(all[i], c));
}

// ---------- Format painter ----------
// "Paint" in the selection toolbar copies the formatting of the selected text (bold, italic, strike,
// code); the next text you select or click takes it on, as in Google Docs. Click Paint again or press
// Escape to stop. Shortcuts: ⌘⌥C copies formatting, ⌘⌥V pastes it onto the selection (Ctrl+Alt elsewhere).
const BRUSH_PATHS = '<path d="m14.6 17.9-10.7-2.9"/><path d="M18.4 2.6a1 1 0 1 1 3 3l-4 4a.5.5 0 0 0 0 .7l.9.9a2.4 2.4 0 0 1 0 3.4l-.9.9a.5.5 0 0 1-.7 0L8.4 7.3a.5.5 0 0 1 0-.7l.9-.9a2.4 2.4 0 0 1 3.4 0l.9.9a.5.5 0 0 0 .7 0z"/><path d="M9 8c-1.8 2.7-4 3.5-6.6 3.9a.5.5 0 0 0-.3.8l7.3 8.9a1 1 0 0 0 1.2.2C12.7 20.4 16 16.8 16 15"/>';
const BRUSH_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${BRUSH_PATHS}</svg>`;
const PAINT_MARKS = ['strong', 'emphasis', 'strike_through', 'inlineCode'];
let paintFormat = null, painting = false;

function readFormat(state) {
  const { from, to, $from } = state.selection;
  let marks = null;
  if (from < to) state.doc.nodesBetween(from, to, n => { if (!marks && n.isText) marks = n.marks; return !marks; });
  marks ||= state.storedMarks || $from.marks();
  return marks.filter(m => PAINT_MARKS.includes(m.type.name));
}

// The word around the cursor, for a click without a drag.
function wordAt(state) {
  const { $from } = state.selection;
  const text = $from.parent.textBetween(0, $from.parent.content.size, null, '\ufffc');
  let a = $from.parentOffset, b = a;
  const isWord = ch => ch && /[\p{L}\p{N}'’_-]/u.test(ch);
  while (isWord(text[a - 1])) a--;
  while (isWord(text[b])) b++;
  return a < b ? { from: $from.start() + a, to: $from.start() + b } : null;
}

function applyFormat(view, marks, range) {
  const { state } = view;
  const { from, to } = range || state.selection;
  const tr = state.tr;
  if (from === to) {
    // Nothing selected: what you type next gets the formatting.
    tr.setStoredMarks([...state.selection.$from.marks().filter(m => !PAINT_MARKS.includes(m.type.name)), ...marks]);
  } else {
    for (const name of PAINT_MARKS) { const t = state.schema.marks[name]; if (t) tr.removeMark(from, to, t); }
    for (const m of marks) tr.addMark(from, to, m);
  }
  view.dispatch(tr);
}

function setPainting(on) {
  painting = on;
  document.body.classList.toggle('painting', on);
  // The toolbar only redraws when the selection moves, so mark the button here too.
  document.querySelectorAll('[data-toolbar-item="paint"]').forEach(b => b.classList.toggle('active', on));
}
function startPainting(view) {
  paintFormat = readFormat(view.state);
  setPainting(true);
}
// Finishing a selection (or clicking a word) while painting applies the formatting, once.
function paintOnMouseUp() {
  if (!painting) return;
  setTimeout(() => {
    const view = editorView();
    if (!painting || !view) return;
    const range = view.state.selection.empty ? wordAt(view.state) : null;
    if (view.state.selection.empty && !range) return;
    applyFormat(view, paintFormat, range);
    setPainting(false);
    view.focus();
  });
}
function paintKeys(view, e) {
  if (painting && e.key === 'Escape') { setPainting(false); return true; }
  if (!(e.metaKey || e.ctrlKey) || !e.altKey) return false;
  if (e.code === 'KeyC') {
    paintFormat = readFormat(view.state);
    showToast('Formatting copied');
    return true;
  }
  if (e.code === 'KeyV' && paintFormat) { applyFormat(view, paintFormat); return true; }
  return false;
}

// "/" menu: Bold and Italic, right after "Text". They switch the style on for what you type next.
const letterIcon = (ch, style) =>
  `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><text x="12" y="17.5" text-anchor="middle" font-size="17" font-family="Georgia, serif" ${style}>${ch}</text></svg>`;
function addStyleItems(builder) {
  const items = builder.getGroup('text').group.items;
  // Four heading sizes are plenty.
  for (const k of ['h5', 'h6']) { const i = items.findIndex(it => it.key === k); if (i >= 0) items.splice(i, 1); }
  const style = (key, label, icon, command) => ({
    key, label, icon,
    onRun: ctx => {
      // Remove the "/…" you typed to open the menu, then turn the style on.
      const view = ctx.get('editorView');
      const { $from } = view.state.selection;
      const before = $from.parent.textBetween(0, $from.parentOffset, null, '\ufffc');
      const slash = before.lastIndexOf('/');
      if (slash >= 0) view.dispatch(view.state.tr.delete($from.start() + slash, $from.pos));
      ctx.get('commands').call(command);
    },
  });
  items.splice(1, 0,
    style('bold', 'Bold', letterIcon('B', 'font-weight="700"'), 'ToggleStrong'),
    style('italic', 'Italic', letterIcon('I', 'font-style="italic"'), 'ToggleEmphasis'));
  // In a list, "Text" and the headings/quote take the line out of the list first.
  for (const item of items) {
    if (['bold', 'italic'].includes(item.key)) continue;
    const orig = item.onRun;
    item.onRun = ctx => { leaveList(ctx.get('editorView')); orig(ctx); };
  }
  // In a list, a list style converts the whole list; picking the style it already has leaves it.
  const kinds = { 'bullet-list': 'bullet', 'ordered-list': 'ordered', 'task-list': 'task' };
  for (const item of builder.getGroup('list').group.items) {
    const kind = kinds[item.key];
    if (!kind) continue;
    const orig = item.onRun;
    item.onRun = ctx => {
      const view = ctx.get('editorView');
      if (!listAt(view.state)) return orig(ctx);
      ctx.get('commands').call('ClearTextInCurrentBlock');
      const list = listAt(view.state);
      if (list.kind === kind) leaveList(view);
      else setListKind(view, list, kind);
    };
  }
  builder.getGroup('advanced').group.items.splice(1, 0, {
    key: 'carousel', label: 'Carousel', icon: carouselIcon,
    onRun: ctx => { ctx.get('commands').call('ClearTextInCurrentBlock'); pickCarousel(); },
  }, {
    key: 'board', label: 'Board', icon: boardIcon,
    onRun: ctx => { ctx.get('commands').call('ClearTextInCurrentBlock'); pickCarousel(null, 'board'); },
  });
}

// Paste a link over selected text: the text becomes that link (instead of being replaced by the URL).
function pasteLinkOverSelection(view, e) {
  const { selection, schema } = view.state;
  if (selection.empty || !schema.marks.link || !selection.$from.sameParent(selection.$to)) return false;
  const url = (e.clipboardData?.getData('text/plain') || '').trim();
  if (!/^(https?:\/\/|mailto:)\S+$/i.test(url)) return false;
  const tr = view.state.tr
    .removeMark(selection.from, selection.to, schema.marks.link)
    .addMark(selection.from, selection.to, schema.marks.link.create({ href: url }));
  tr.setSelection(selection.constructor.near(tr.doc.resolve(selection.to)));
  tr.removeStoredMark(schema.marks.link); // what you type next isn't part of the link
  view.dispatch(tr);
  return true;
}

// A carousel is a line of pictures, not somewhere to write: typing or Enter there goes to the line below
// (made if needed), so you can always carry on writing after one.
const isCarouselNode = n => isBoardNode(n) || (n?.type.name === 'paragraph' && n.childCount > 1 &&
  [...Array(n.childCount).keys()].filter(i => n.child(i).type.name === 'image').length > 1);
function lineAfterCarousel(view, tr = view.state.tr, empty = false) {
  const { $from } = tr.selection;
  if (!isCarouselNode($from.parent)) return null;
  const after = $from.after();
  const next = tr.doc.resolve(after).nodeAfter;
  const reuse = next?.type.name === 'paragraph' && !isCarouselNode(next) && (!empty || next.content.size === 0);
  if (!reuse) tr = tr.insert(after, view.state.schema.nodes.paragraph.create());
  return tr.setSelection(view.state.selection.constructor.near(tr.doc.resolve(after + 1)));
}
function carouselTextInput(view, text) {
  const tr = lineAfterCarousel(view);
  if (!tr) return false;
  if (!text.trim()) return true; // a space after the pictures does nothing
  view.dispatch(tr.insertText(text).scrollIntoView());
  return true;
}
function carouselEnter(view, e) {
  if (e.key !== 'Enter' && !(e.key === 'ArrowDown' && isCarouselNode(view.state.selection.$from.parent))) return false;
  const tr = lineAfterCarousel(view, undefined, e.key === 'Enter'); // Enter: a fresh empty line
  if (!tr) return false;
  view.dispatch(tr.scrollIntoView());
  return true;
}

// The "+" at the end of a carousel, and the "+" beside it on desktop, add pictures to that carousel.
const isCarousel = el => el?.matches?.('.ProseMirror > p:not(.board)') && el.querySelectorAll(':scope > .milkdown-image-inline').length > 1;
function carouselPos(p) { const v = editorView(); return v.posAtDOM(p, 0) - 1; }
document.addEventListener('click', e => {
  const p = e.target;
  if (!isCarousel(p)) return;
  const imgs = p.querySelectorAll(':scope > .milkdown-image-inline');
  if (e.clientX <= imgs[imgs.length - 1].getBoundingClientRect().right) return;
  e.preventDefault();
  pickCarousel(carouselPos(p));
});
function handleCarousel(e) {
  const add = e.target.closest?.('.milkdown-block-handle .operation-item.add');
  if (!add) return null;
  const y = add.getBoundingClientRect().top + 4;
  const p = [...document.querySelectorAll('.ProseMirror > p')].find(el => { const r = el.getBoundingClientRect(); return y >= r.top - 8 && y <= r.bottom; });
  return isCarousel(p) || p?.classList.contains('board') ? p : null;
}
for (const type of ['pointerdown', 'pointerup', 'click']) document.addEventListener(type, e => {
  const p = handleCarousel(e);
  if (!p) return;
  e.preventDefault(); e.stopImmediatePropagation(); // instead of Crepe's "new line below"
  if (type === 'pointerup' || (type === 'click' && e.detail === 0)) pickCarousel(carouselPos(p), p.classList.contains('board') ? 'board' : 'carousel');
}, true);

// ---------- Boards ----------
// A board is a wall of pictures and videos, Pinterest style, that sits inside a note (/ menu: Board).
// In the Markdown it is one line of pictures each labelled "board": `![board](a.jpg) ![board](b.mp4)`.
// Pictures keep their own shapes, in columns; the + tile at the end adds more.
const BOARD_ALT = 'board';
const boardIcon = `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M4 4h7v9H4V4Zm0 11h7v5H4v-5Zm9-11h7v5h-7V4Zm0 7h7v9h-7v-9Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
function isBoardNode(n) {
  if (n?.type.name !== 'paragraph' || !n.childCount) return false;
  let board = false, other = false;
  n.forEach(c => {
    if (c.type.name === 'image') { if (c.attrs.alt === BOARD_ALT) board = true; }
    else if (!(c.isText && !c.text.trim()) && c.type.name !== 'hardbreak') other = true;
  });
  return board && !other;
}
function boardAddTile(view, getPos) {
  const el = document.createElement('span');
  el.className = 'board-add'; el.contentEditable = 'false';
  el.setAttribute('role', 'button'); el.setAttribute('aria-label', 'Add to board'); el.title = 'Add pictures or videos';
  el.textContent = '+';
  el.addEventListener('pointerdown', e => e.preventDefault()); // don't move the cursor or open the keyboard
  el.addEventListener('click', e => {
    e.preventDefault();
    const pos = getPos();
    if (pos == null) return;
    const $pos = view.state.doc.resolve(pos);
    pickCarousel($pos.before($pos.depth), 'board');
  });
  return el;
}
let boardDecos = { doc: null, set: null };
function boardDecorations(state) {
  if (boardDecos.doc === state.doc) return boardDecos.set;
  const decos = [];
  state.doc.forEach((node, pos) => {
    if (!isBoardNode(node)) return;
    decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'board' }));
    decos.push(Decoration.widget(pos + node.nodeSize - 1, boardAddTile, { side: 1, key: 'board-add', ignoreSelection: true, stopEvent: () => true }));
  });
  boardDecos = { doc: state.doc, set: DecorationSet.create(state.doc, decos) };
  return boardDecos.set;
}

// ---------- Lists ----------
// The list the cursor is in: its node, position, and kind (bullet, ordered or task).
function listAt(state) {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (node.type.name === 'bullet_list' || node.type.name === 'ordered_list') {
      const item = $from.node(d + 1);
      const kind = node.type.name === 'ordered_list' ? 'ordered' : item?.attrs.checked != null ? 'task' : 'bullet';
      return { node, pos: $from.before(d), depth: d, kind };
    }
  }
  return null;
}
// Takes the current line out of every list it is in.
function leaveList(view) {
  for (let i = 0; i < 12 && listAt(view.state); i++) {
    const before = view.state.doc;
    crepe.editor.action(ctx => ctx.get('commands').call('LiftListItem'));
    if (view.state.doc === before) break;
  }
}
// Turns the whole list into a bullet, numbered or checklist.
function setListKind(view, list, kind) {
  const { schema } = view.state;
  const tr = view.state.tr;
  const type = kind === 'ordered' ? schema.nodes.ordered_list : schema.nodes.bullet_list;
  const attrs = kind === 'ordered' ? { order: 1, spread: list.node.attrs.spread } : { spread: list.node.attrs.spread };
  tr.setNodeMarkup(list.pos, type, attrs);
  let n = 0;
  list.node.forEach((child, offset) => {
    if (child.type.name !== 'list_item') return;
    n++;
    tr.setNodeMarkup(list.pos + 1 + offset, null, {
      ...child.attrs,
      listType: kind === 'ordered' ? 'ordered' : 'bullet',
      label: kind === 'ordered' ? `${n}.` : '•',
      checked: kind === 'task' ? (child.attrs.checked ?? false) : null,
    });
  });
  view.dispatch(tr);
}
// Every list the selection touches (outermost lists only for nested ones it fully covers).
function listsInSelection(state) {
  const { from, to } = state.selection;
  const lists = [];
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name !== 'bullet_list' && node.type.name !== 'ordered_list') return true;
    const first = node.firstChild;
    lists.push({ node, pos, kind: node.type.name === 'ordered_list' ? 'ordered' : first?.attrs.checked != null ? 'task' : 'bullet' });
    return false;
  });
  return lists;
}
// Highlight some list lines (or plain lines) and make them a checklist; again to go back to bullets.
function toggleChecklist(view) {
  const lists = listsInSelection(view.state);
  if (!lists.length) { crepe.editor.action(ctx => ctx.get('commands').call('ToggleTaskList')); return; }
  const kind = lists.every(l => l.kind === 'task') ? 'bullet' : 'task';
  // Later lists first, so earlier positions stay valid.
  for (const l of lists.reverse()) {
    const node = view.state.doc.nodeAt(l.pos);
    setListKind(view, { node, pos: l.pos }, kind);
  }
}

// Enter on a checked-off item: the new item starts unchecked (the editor would copy the tick).
function checkedEnter(view, e) {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || !view.state.selection.empty) return false;
  const itemDepth = $p => { let d = $p.depth; while (d > 0 && $p.node(d).type.name !== 'list_item') d--; return d; };
  const { $from } = view.state.selection;
  const d = itemDepth($from);
  if (!d || $from.node(d).attrs.checked !== true) return false;
  const atStart = $from.parentOffset === 0 && $from.index(d) === 0;
  const before = view.state.doc;
  crepe.editor.action(ctx => ctx.get('commands').call('SplitListItem'));
  if (view.state.doc === before) return false;
  const state = view.state, $p = state.selection.$from, d2 = itemDepth($p);
  if (!d2) return true;
  let pos = $p.before(d2), node = $p.node(d2);
  if (atStart) { // Enter at the start of a line: the new, empty item is the one above
    const prev = state.doc.resolve(pos).nodeBefore;
    if (prev?.type.name !== 'list_item') return true;
    pos -= prev.nodeSize; node = prev;
  }
  view.dispatch(state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: false }));
  return true;
}

// Enter on an empty list line steps out: one level when nested, out of the list at the top.
function emptyListEnter(view, e) {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return false;
  const { selection } = view.state;
  const { $from } = selection;
  if (!selection.empty || $from.parent.content.size || !listAt(view.state)) return false;
  if ($from.node($from.depth - 1).type.name !== 'list_item') return false;
  const before = view.state.doc;
  crepe.editor.action(ctx => ctx.get('commands').call('LiftListItem'));
  return view.state.doc !== before;
}

// On phones there is no selection toolbar, so a small Checklist button appears under a selection
// that touches a list (below it, out of the way of the phone's own Copy/Paste bubble).
const pill = Object.assign(document.createElement('button'), { type: 'button', id: 'list-pill' });
pill.hidden = true;
document.body.append(pill);
pill.addEventListener('pointerdown', e => e.preventDefault()); // keep the selection
pill.addEventListener('click', () => { const v = editorView(); if (v) { toggleChecklist(v); v.focus(); } placePill(); });
function placePill() {
  const view = touch ? editorView() : null;
  const sel = view?.state.selection;
  const lists = sel && !sel.empty && view.hasFocus() ? listsInSelection(view.state) : [];
  if (!lists.length) { pill.hidden = true; return; }
  const allTask = lists.every(l => l.kind === 'task');
  pill.innerHTML = (allTask ? icon('list') : UNCHECKED_ICON) + `<span>${allTask ? 'Bullets' : 'Checklist'}</span>`;
  tickOn(pill);
  const end = view.coordsAtPos(sel.to);
  pill.style.top = `${end.bottom + scrollY + 14}px`;
  pill.hidden = false;
}
// Selection updates on phones arrive in bursts (double tap, dragging handles): check now, next frame
// and once things settle, so the pill shows up reliably.
let pillTimer;
document.addEventListener('selectionchange', () => {
  requestAnimationFrame(placePill);
  clearTimeout(pillTimer); pillTimer = setTimeout(placePill, 180);
});

// ---------- Image carousels ----------
// Two or more images on one line show as a swipeable carousel (see styles.css). In the Markdown
// that is simply `![](a) ![](b) ![](c)` on one line, so it also reads fine on GitHub.
const carouselIcon = `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M7 5h10a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm1 2v10h8V7H8ZM2 7h2v10H2V7Zm18 0h2v10h-2V7Z"/></svg>`;
const carouselInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*,video/*', multiple: true, hidden: true });
document.body.append(carouselInput);
let carouselTarget = null; // position of the carousel to add to, or null for a new one
let pickMode = 'carousel';  // or 'board'
function pickCarousel(target = null, mode = 'carousel') {
  carouselTarget = target;
  pickMode = mode;
  carouselInput.value = '';
  carouselInput.click();
}
carouselInput.addEventListener('change', async () => {
  const files = [...carouselInput.files];
  if (!files.length || !crepe) return;
  const srcs = [];
  for (const f of files) { // one at a time, so GitHub writes don't collide
    try { srcs.push(await uploadMedia(f)); } catch (e) { showToast(e.message); }
  }
  if (!srcs.length) return;
  const view = editorView();
  const { schema } = view.state;
  const alt = pickMode === 'board' ? BOARD_ALT : '';
  const target = carouselTarget != null && view.state.doc.nodeAt(carouselTarget);
  if (target && target.type.name === 'paragraph') {
    const end = carouselTarget + target.nodeSize - 1;
    const add = srcs.flatMap(src => [schema.text(' '), schema.nodes.image.create({ src, alt })]);
    const tr0 = view.state.tr.insert(end, add);
    tr0.setSelection(view.state.selection.constructor.near(tr0.doc.resolve(end + add.reduce((n, x) => n + x.nodeSize, 0))));
    view.dispatch(lineAfterCarousel(view, tr0) || tr0);
    carouselTarget = null;
    setStatus();
    return;
  }
  const node = srcs.length === 1 && pickMode !== 'board'
    ? schema.nodes['image-block'].create({ src: srcs[0] })
    : schema.nodes.paragraph.create(null, srcs.flatMap((src, i) =>
        [...(i ? [schema.text(' ')] : []), schema.nodes.image.create({ src, alt })]));
  const { $from } = view.state.selection;
  const block = $from.depth ? $from.before($from.depth) : 0;
  const at = $from.parent.content.size === 0 && $from.depth ? block : $from.after($from.depth);
  let tr = at === block
    ? view.state.tr.replaceWith(block, $from.after($from.depth), node)  // fill the empty line
    : view.state.tr.insert(at, node);                                    // or go below it
  // Cursor on a plain line below the pictures, ready to keep writing.
  const below = at + node.nodeSize;
  const next = tr.doc.resolve(below).nodeAfter;
  if (!(next?.type.name === 'paragraph' && !isCarouselNode(next))) tr = tr.insert(below, schema.nodes.paragraph.create());
  tr = tr.setSelection(view.state.selection.constructor.near(tr.doc.resolve(below + 1)));
  view.dispatch(tr.scrollIntoView());
  view.focus();
  setStatus();
});

// Google Docs style: "[] " (or "[x] ") at the start of a line starts a checklist.
function checklistShortcut(view, from, to, text) {
  if (text === '/') return slashInList(view);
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
  return true;
}

// The "/" menu normally stays shut inside lists; open it there too, on an empty item.
function slashInList(view) {
  const { $from, empty } = view.state.selection;
  if (!empty || $from.parent.content.size || $from.depth < 2 || $from.node(-1).type.name !== 'list_item') return false;
  setTimeout(() => {
    try { crepe.editor.ctx.get('menuAPICtx').show(view.state.selection.from); } catch {}
  }, 0);
  return false; // the "/" is still typed as usual
}

// Return on an empty list item ends the list. On iPhone the keyboard splits list items by itself,
// which keeps adding empty bullets; hand Return in lists to the editor instead.
function listEnter(e) {
  if (e.inputType !== 'insertParagraph') return;
  const view = editorView();
  if (!view) return;
  const { $from } = view.state.selection;
  let inItem = false;
  for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === 'list_item') { inItem = true; break; }
  if (!inItem) return;
  e.preventDefault();
  if (view.input) view.input.lastIOSEnter = 0; // the editor would otherwise press Return again a moment later
  const enter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true });
  view.someProp('handleKeyDown', f => f(view, enter));
}

// ---------- Always a line to type on ----------
// Tapping in the space under the last block gives you a fresh, plain line there, even when the note ends
// with a list, picture, carousel or quote (otherwise the cursor lands inside that last block).
ui.doc.addEventListener('click', e => {
  const view = editorView();
  if (!view?.editable || e.target.closest?.('.milkdown-list-item-block, .milkdown-image-block, .milkdown-image-inline, a, button')) return;
  const { doc, schema } = view.state;
  const last = doc.lastChild;
  const lastDom = last && view.nodeDOM(doc.content.size - last.nodeSize);
  if (!lastDom?.getBoundingClientRect || e.clientY <= lastDom.getBoundingClientRect().bottom) return;
  let tr = view.state.tr;
  if (!(last.type.name === 'paragraph' && last.content.size === 0)) tr = tr.insert(doc.content.size, schema.nodes.paragraph.create());
  tr = tr.setSelection(view.state.selection.constructor.near(tr.doc.resolve(tr.doc.content.size - 1)));
  view.dispatch(tr.scrollIntoView());
  view.focus();
});

// ---------- Swipe for the drawer (phones) ----------
// Swipe right anywhere to pull the drawer out (it follows your finger); swipe left to put it away.
(() => {
  if (!touch) return;
  const drawer = $('#drawer'), scrim = ui.scrim;
  let x0, y0, t0, mode = null, decided = false, width = 0, dx = 0;
  const isOpen = () => ui.chrome.classList.contains('drawer-open');
  const blocked = el => el.closest?.('#tagbar, .item, .milkdown-image-inline, .milkdown-image-block, table, .milkdown-slash-menu, .milkdown-toolbar, input, .popover, #list-pill');
  document.addEventListener('touchstart', e => {
    mode = null; decided = false;
    if (e.touches.length !== 1 || !matchMedia('(max-width: 900px)').matches) return;
    if (blocked(e.target)) return;
    const sel = getSelection();
    if (!isOpen() && sel && !sel.isCollapsed) return; // dragging a selection
    const t = e.touches[0];
    x0 = t.clientX; y0 = t.clientY; t0 = Date.now(); dx = 0;
    mode = isOpen() ? 'close' : 'open';
  }, { passive: true, capture: true });
  document.addEventListener('touchmove', e => {
    if (!mode) return;
    const t = e.touches[0];
    dx = t.clientX - x0;
    const dy = t.clientY - y0;
    if (!decided) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      // Only a mostly sideways move, in the right direction, counts.
      if (Math.abs(dx) < Math.abs(dy) * 1.5 || (mode === 'open' ? dx < 0 : dx > 0)) { mode = null; return; }
      decided = true;
      width = drawer.getBoundingClientRect().width;
      drawer.style.transition = scrim.style.transition = 'none';
      if (mode === 'open') { document.activeElement?.blur?.(); renderList(); }
    }
    const shown = mode === 'open' ? Math.min(Math.max(dx, 0), width) : Math.max(width + Math.min(dx, 0), 0);
    drawer.style.transform = `translateX(${shown - width}px)`;
    scrim.style.opacity = String(shown / width);
  }, { passive: true, capture: true });
  const end = () => {
    if (!mode || !decided) { mode = null; return; }
    const fast = Math.abs(dx) / Math.max(Date.now() - t0, 1) > 0.5;
    const open = mode === 'open' ? (dx > width / 3 || (fast && dx > 30)) : !(dx < -width / 3 || (fast && dx < -30));
    drawer.style.transition = scrim.style.transition = drawer.style.transform = scrim.style.opacity = '';
    toggleDrawer(open, { arrive: false }); // you've watched it come out already
    mode = null;
  };
  document.addEventListener('touchend', end, { capture: true });
  document.addEventListener('touchcancel', end, { capture: true });
})();

// ---------- Haptics ----------
// Android: the Vibration API. iPhone has no such API, but Safari gives a haptic tick when a "switch"
// checkbox is toggled. Since iOS 26.5 that only happens when a real finger tap lands on the switch (or its
// label): toggling one from code is silent. So the things you tap that should tick get an invisible switch
// label laid over them ("covers"), and the tap itself makes the tick.
const canVibrate = typeof navigator.vibrate === 'function';
const useCovers = touch && !canVibrate && 'switch' in HTMLInputElement.prototype;
function makeCover() {
  const label = document.createElement('label');
  label.className = 'tick-cover';
  label.setAttribute('aria-hidden', 'true');
  const input = Object.assign(document.createElement('input'), { type: 'checkbox', tabIndex: -1 });
  input.setAttribute('switch', '');
  input.addEventListener('click', e => e.stopPropagation()); // the label's echo click stops here
  label.append(input);
  // Keep the keyboard and cursor where they are: the switch must never keep focus.
  let had = null;
  label.addEventListener('pointerdown', () => { had = document.activeElement; });
  label.addEventListener('mousedown', e => e.preventDefault());
  input.addEventListener('focus', () => {
    if (had && had !== input && had !== document.body && had.isConnected) had.focus({ preventScroll: true });
    else input.blur();
  });
  return label;
}
// A button that ticks when tapped. Its own click handler still runs (the label's click bubbles up to it).
function tickOn(el) {
  if (canVibrate && touch && !el.dataset.ticks) { el.dataset.ticks = '1'; el.addEventListener('click', () => navigator.vibrate(10)); }
  if (useCovers && !el.querySelector(':scope > .tick-cover')) el.append(makeCover());
}
// For things that aren't taps (a swipe settling): only Android, or iPhones before iOS 26.5.
const hapticSwitch = (() => {
  const label = document.createElement('label');
  label.setAttribute('aria-hidden', 'true');
  label.style.cssText = 'position:fixed;left:-200px;top:0;width:1px;height:1px;opacity:0;overflow:hidden;pointer-events:none';
  const input = Object.assign(document.createElement('input'), { type: 'checkbox', tabIndex: -1 });
  input.setAttribute('switch', '');
  label.append(input);
  document.body.append(label);
  return label;
})();
function haptic({ tapped = false } = {}) {
  if (!touch) return;
  if (canVibrate) { navigator.vibrate(12); return; }
  if (tapped && useCovers) return; // the tap on the cover already ticked
  const had = document.activeElement;
  hapticSwitch.click();
  // Don't let the hidden switch take focus (that would close the keyboard).
  if (document.activeElement !== had && had?.focus) had.focus({ preventScroll: true });
}
// Checkboxes in the draft get covers too, kept in a layer over the editor (the editor's own DOM is left
// alone). A tap on one ticks the box without moving the cursor or opening the keyboard.
const tickLayer = Object.assign(document.createElement('div'), { id: 'tick-layer' });
document.body.append(tickLayer);
let tickBlocks = [], tickQueued = false;
function syncTicks() {
  tickQueued = false;
  const root = ui.doc.querySelector('.ProseMirror');
  const wraps = root && root.isContentEditable !== false
    ? [...root.querySelectorAll('.milkdown-list-item-block .label-wrapper')].filter(w => w.querySelector('.label.checked, .label.unchecked'))
    : [];
  tickBlocks = wraps.map(w => w.closest('.milkdown-list-item-block'));
  while (tickLayer.children.length < wraps.length) tickLayer.append(makeCover());
  while (tickLayer.children.length > wraps.length) tickLayer.lastChild.remove();
  wraps.forEach((w, i) => {
    const r = w.getBoundingClientRect(), pad = 5, c = tickLayer.children[i];
    c.dataset.i = i;
    c.style.cssText = `left:${r.left + scrollX - pad}px;top:${r.top + scrollY - pad}px;width:${r.width + pad * 2}px;height:${r.height + pad * 2}px`;
  });
}
const queueTicks = () => { if (useCovers && !tickQueued) { tickQueued = true; requestAnimationFrame(syncTicks); } };
if (useCovers) {
  new MutationObserver(queueTicks).observe(ui.doc, { childList: true, subtree: true, attributes: true, characterData: true });
  addEventListener('resize', queueTicks);
  document.addEventListener('load', queueTicks, true); // pictures loading move things down
  document.fonts?.ready.then(queueTicks);
  tickLayer.addEventListener('click', e => {
    const cover = e.target.closest('.tick-cover');
    const block = cover && tickBlocks[+cover.dataset.i];
    if (block?.isConnected) toggleBox(block, { tapped: true });
  });
}
// Ticking a checkbox. Crepe flips the box on touch-down and redraws it straight away, which loses the
// rest of that tap (iPhone Safari drops its click, and the touch events go to the removed box), so there
// is no tap left to buzz in. Instead the app flips the box itself, on the tap, and buzzes there.
const checkboxOf = t => {
  const wrap = t.closest?.('.milkdown-list-item-block .label-wrapper');
  return wrap?.querySelector('.label.checked, .label.unchecked') ? wrap.closest('.milkdown-list-item-block') : null;
};
function toggleBox(block, { tapped = false } = {}) {
  const view = editorView();
  if (!view?.editable) return;
  const $pos = view.state.doc.resolve(view.posAtDOM(block.querySelector('.content-dom'), 0));
  for (let d = $pos.depth; d > 0; d--) {
    const node = $pos.node(d);
    if (node.type.name !== 'list_item' || node.attrs.checked == null) continue;
    const tr = view.state.tr.setNodeMarkup($pos.before(d), undefined, { ...node.attrs, checked: !node.attrs.checked });
    view.dispatch(tr);
    haptic({ tapped });
    if (!node.attrs.checked) celebrateTick($pos.before(d));
    return;
  }
}
// The box pops (only when you tick it, not when a draft loads); the strike fades in through CSS.
function celebrateTick(pos) {
  requestAnimationFrame(() => {
    const block = editorView()?.nodeDOM(pos)?.closest?.('.milkdown-list-item-block') || editorView()?.nodeDOM(pos);
    const label = block?.querySelector?.(':scope > .list-item > .label-wrapper .label');
    if (!label) return;
    label.classList.remove('tick'); void label.offsetWidth; label.classList.add('tick');
    setTimeout(() => label.classList.remove('tick'), 450);
  });
}
document.addEventListener('pointerdown', e => {
  if (!checkboxOf(e.target)) return;
  e.preventDefault(); e.stopPropagation(); // not Crepe's toggle, and don't move the cursor
}, true);
// On phones a tap is handled at touchend and the click is cancelled, so ticking a box never puts the
// cursor there and the keyboard stays down. A tap that turns into a scroll does nothing.
let boxTouch = null;
document.addEventListener('touchstart', e => {
  const block = e.touches.length === 1 && checkboxOf(e.target);
  boxTouch = block ? { block, x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
}, { capture: true, passive: true });
document.addEventListener('touchmove', e => {
  if (boxTouch && Math.hypot(e.touches[0].clientX - boxTouch.x, e.touches[0].clientY - boxTouch.y) > 10) boxTouch = null;
}, { capture: true, passive: true });
document.addEventListener('touchend', e => {
  if (!boxTouch) return;
  const { block } = boxTouch; boxTouch = null;
  if (!checkboxOf(e.target)) return;
  e.preventDefault(); e.stopPropagation();
  toggleBox(block);
}, { capture: true, passive: false });
document.addEventListener('click', e => {
  const block = checkboxOf(e.target);
  if (!block) return;
  e.preventDefault(); e.stopPropagation();
  toggleBox(block);
}, true);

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
    x.onclick = e => { e.stopPropagation(); el.classList.add('leaving'); setTimeout(onRemove, 160); };
    el.append(x);
  }
  return el;
}

// ---------- Private notes ----------
// A note tagged "priv" stays out of the drafts list and the tag filter. The lock in the sidebar
// switches the list to show only those. This hides notes on screen; it doesn't encrypt them (the file
// in the repo is ordinary text).
const PRIV = 'priv';
let privView = false; // always starts off
const isPrivate = fm => tagsOf(fm).includes(PRIV);
const fmNow = d => current && d.id === current.id ? current.frontmatter : d.frontmatter;
const inView = d => isPrivate(fmNow(d)) === privView;
// What to open when the draft on screen goes away: the newest one in the list you're looking at.
const nextDraft = async () => (await sortedDrafts()).find(inView);

async function allTags() {
  const counts = new Map();
  for (const d of (await sortedDrafts()).filter(inView)) {
    for (const t of tagsOf(fmNow(d))) if (t !== PRIV) counts.set(t, (counts.get(t) || 0) + 1);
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

// When a draft was started: the date in its file name, or the moment it was made on this device.
function createdOf(rec) {
  if (!rec) return null;
  const m = rec.path?.match(/(\d{4})-(\d\d)-(\d\d)-[^/]*$/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]).getTime();
  const t = rec.id?.match(/^local-(\d+)-/);
  return t ? +t[1] : rec.updated || null;
}

function renderTags({ editing = false } = {}) {
  const tags = tagsOf(current?.frontmatter);
  // A tag you just added pops in (not every tag each time a draft opens).
  const prev = renderTags.shown;
  renderTags.shown = { id: current?.id, tags };
  const fresh = t => prev && prev.id === current?.id && !prev.tags.includes(t);
  ui.tagbar.innerHTML = '';
  const created = createdOf(current);
  if (created) {
    const c = document.createElement('span');
    c.className = 'chip plain date';
    c.textContent = new Date(created).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    c.title = 'Created ' + new Date(created).toLocaleString('en-US', { dateStyle: 'full', timeStyle: 'short' });
    ui.tagbar.append(c);
  }
  for (const t of tags) {
    const c = chip(t, { onRemove: () => setCurrentTags(tags.filter(x => x !== t)) });
    if (fresh(t)) c.classList.add('pop-in');
    ui.tagbar.append(c);
  }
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
  };
  input.onblur = () => { if (!closing) commit(false); };
  ui.tagbar.append(input, options);
  input.focus();
}

function onEdit(md) {
  // An empty last line (see "always a line to type on") is stored as "<br />"; leave those off the file.
  // Same for empty list or checklist lines left at the very end.
  md = md.replace(/(?:\s*\n[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?<br\s*\/?>[ \t]*)+\s*$/, '\n');
  if (!current || md === current.body) return;
  current.body = md;
  current.dirty = true;
  current.updated = Date.now();
  markActive();
  updateWords(md);
  countWords(current);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 300);
  lastEdit = Date.now();
  scheduleSync(PUSH_AFTER); // saved on the device at once; sent to GitHub once you pause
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
  if (ui.chrome.classList.contains('drawer-open')) renderList();
}

// Words, not Markdown: pictures, link addresses, HTML and list/checkbox markers don't count.
function wordCount(md = '') {
  return (md.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\]\([^)]*\)/g, ']').replace(/<[^>]+>/g, ' ')
    .match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;
}
function updateWords(md = '') {
  const n = wordCount(md);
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

// ---------- Videos ----------
// A video is stored next to the pictures (images/) and written like one, `![](../images/clip.mp4)`,
// so it can sit in a carousel or a board. The editor shows it as a video you can play.
const VIDEO_MAX_MB = 50; // GitHub takes files up to 100 MB; keep the repo (and uploads on a phone) lighter
const VIDEO_TYPES = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };
function videoType(src = '') {
  if (src.startsWith('data:video/')) return src.slice(5, src.indexOf(';'));
  const m = src.match(/\.(mp4|m4v|mov|webm)(?:[?#]|$)/i);
  return m ? VIDEO_TYPES[m[1].toLowerCase()] : null;
}
async function uploadMedia(file) {
  if (!file.type.startsWith('video/')) return uploadImage(file);
  if (!gh || !navigator.onLine) throw new Error('Connect to GitHub (and the internet) to add videos.');
  const mb = file.size / 2 ** 20;
  if (mb > VIDEO_MAX_MB) throw new Error(`That video is ${Math.round(mb)} MB. Videos can be up to ${VIDEO_MAX_MB} MB.`);
  const ext = (file.name.match(/\.(mp4|m4v|mov|webm)$/i)?.[1] || (/quicktime/.test(file.type) ? 'mov' : /webm/.test(file.type) ? 'webm' : 'mp4')).toLowerCase();
  const name = `${new Date().toISOString().slice(0, 10)}-${rid()}${rid()}.${ext}`;
  setStatus('Uploading video…');
  try { await gh.writeB64(`images/${name}`, await blobToB64(file), undefined, `Add video ${name}`); }
  catch { throw new Error('The video didn’t upload. Try again when the connection is better.'); }
  finally { setStatus(); }
  await blobs.put(`images/${name}`, file);
  return `../images/${name}`;
}
// Crepe draws pictures with its own views; a picture whose file is a video gets this one instead.
function videoView(node, view, getPos, block) {
  const dom = document.createElement(block ? 'div' : 'span');
  dom.className = block ? 'milkdown-image-block scratch-video' : 'milkdown-image-inline scratch-video';
  dom.contentEditable = 'false';
  const v = document.createElement('video');
  Object.assign(v, { controls: true, playsInline: true, preload: 'metadata', loop: true });
  v.setAttribute('playsinline', '');
  displayImage(node.attrs.src).then(u => { v.src = u + (u.startsWith('blob:') || u.startsWith('http') ? '#t=0.1' : ''); }); // #t: shows a first frame on iPhone
  dom.append(v);
  return {
    dom,
    update: n => n.type === node.type && n.attrs.src === node.attrs.src,
    stopEvent: e => e.target === v, // the video's own controls
    ignoreMutation: () => true,
    selectNode: () => dom.classList.add('selected'),
    deselectNode: () => dom.classList.remove('selected'),
    destroy: () => { v.pause(); v.removeAttribute('src'); v.load(); },
  };
}
function useVideoViews(view) {
  // Milkdown hands its views to the editor directly (not through plugins), so keep them all.
  const orig = { ...(view.props.nodeViews || {}) };
  for (const p of view.state.plugins) for (const [k, f] of Object.entries(p.props.nodeViews || {})) orig[k] ??= f;
  const pick = (name, block) => (node, v, getPos, ...rest) =>
    videoType(node.attrs.src) ? videoView(node, v, getPos, block) : orig[name](node, v, getPos, ...rest);
  const nodeViews = { ...orig };
  if (orig.image) nodeViews.image = pick('image', false);
  if (orig['image-block']) nodeViews['image-block'] = pick('image-block', true);
  view.setProps({ nodeViews });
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
  const vtype = videoType(path);
  if (vtype && blob.type !== vtype) blob = new Blob([blob], { type: vtype });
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
  let all = (await sortedDrafts()).filter(inView);
  const fmOf = fmNow;
  const tags = await allTags();
  $('#priv-btn').classList.toggle('on', privView);
  $('#priv-btn').setAttribute('aria-pressed', String(privView));
  $('#priv-btn').innerHTML = icon(privView ? 'unlock' : 'lock');
  $('#view-label').hidden = !privView;
  if (tagFilter && !tags.includes(tagFilter)) tagFilter = '';
  // Tag filter: one button in the header; the tags open in a short list.
  const filterBtn = $('#filter-btn');
  filterBtn.hidden = !tags.length;
  filterBtn.innerHTML = icon('filter');
  if (tagFilter) filterBtn.append(chip(tagFilter));
  filterBtn.classList.toggle('on', !!tagFilter);
  ui.tagFilter.innerHTML = '';
  const option = (label, value, count) => {
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', String(tagFilter === value));
    // Every tag as its own chip; the one you're filtering by wears a ring and a check.
    const c = value ? chip(label) : Object.assign(document.createElement('span'), { className: 'chip plain', textContent: 'All' });
    if (tagFilter === value) c.insertAdjacentHTML('afterbegin', '<svg class="chip-check" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>');
    b.append(c);
    b.onclick = () => { closePopovers(); setTagFilter(value); };
    return b;
  };
  ui.tagFilter.append(option('All drafts', ''));
  for (const t of tags) ui.tagFilter.append(option(t, t));
  if (tagFilter) all = all.filter(d => tagsOf(fmOf(d)).includes(tagFilter));
  all.sort((a, b) => isPinned(fmOf(b)) - isPinned(fmOf(a))); // pinned first, otherwise newest first (stable)
  // Where each row was, so rows that move (pinning, a draft jumping to the top) glide to their new place.
  const before = new Map([...ui.list.querySelectorAll('.item[data-id]')].map(el => [el.dataset.id, el.getBoundingClientRect().top]));
  ui.list.innerHTML = '';
  let prevPinned = false;
  for (const d of all) {
    const li = document.createElement('li');
    li.className = 'item' + (current && d.id === current.id ? ' active' : '');
    li.dataset.id = d.id;
    li.style.setProperty('--i', ui.list.children.length);
    const body = document.createElement('div');
    body.className = 'item-body';
    const t = document.createElement('div');
    t.className = 'item-title';
    t.append(Object.assign(document.createElement('span'), { textContent: titleOf(current && d.id === current.id ? current.body : d.body) }));
    const pinned = isPinned(fmOf(d));
    if (pinned) { li.classList.add('pinned'); t.insertAdjacentHTML('afterbegin', icon('pin', 'item-pin')); }
    // When it was last changed, as a neutral chip leading the row of tags.
    const row = document.createElement('div');
    row.className = 'item-tags';
    const when = document.createElement('span');
    when.className = 'chip plain date';
    when.textContent = relTime(d.updated);
    row.append(when);
    tagsOf(fmOf(d)).forEach(tg => row.append(chip(tg)));
    body.append(t, row);
    // A line between the pinned drafts and the rest.
    if (!pinned && prevPinned) ui.list.append(Object.assign(document.createElement('li'), { className: 'pin-divider', role: 'separator' }));
    prevPinned = pinned;
    li.append(body);
    li.onclick = async () => {
      if (!current || d.id !== current.id) await openDraft(await drafts.get(d.id));
      if (matchMedia('(max-width: 900px)').matches) toggleDrawer(false);
    };
    const actions = document.createElement('div');
    actions.className = 'item-actions';
    const act = (name, label, fn, cls = '') => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = `item-act ${cls}`; b.innerHTML = icon(name);
      b.setAttribute('aria-label', label); b.title = label;
      b.onclick = e => { e.stopPropagation(); closeSwipe(li); fn(); };
      return b;
    };
    actions.append(
      act('copy', 'Copy Markdown', () => copyMarkdown(d.id)),
      act('download', 'Download', () => download(d.id)),
      act('pin', pinned ? 'Unpin' : 'Pin', () => togglePin(d.id), pinned ? 'on' : ''),
      act('trash', 'Delete', () => removeDraft(d.id), 'danger'));
    const acts = [...actions.querySelectorAll('.item-act')];
    acts.forEach((b, i) => { b.style.setProperty('--j', acts.length - 1 - i); tickOn(b); });
    li.prepend(actions);
    if (touch) swipeable(li);
    else {
      // With a mouse: a quiet "⋯" on hover (or right-click) slides the row open, as a swipe does on the phone.
      const more = document.createElement('button');
      more.type = 'button'; more.className = 'item-more'; more.innerHTML = icon('more');
      more.setAttribute('aria-label', 'Pin or delete'); more.title = 'Pin or delete';
      more.onclick = e => { e.stopPropagation(); li.classList.contains('open') ? closeSwipe(li) : openRow(li); };
      body.append(more);
      li.addEventListener('contextmenu', e => { e.preventDefault(); openRow(li); });
    }
    ui.list.append(li);
  }
  if (before.size && !ui.list.classList.contains('arriving') && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    for (const li of ui.list.querySelectorAll('.item[data-id]')) {
      const was = before.get(li.dataset.id);
      if (was == null) { li.animate([{ opacity: 0, transform: 'scale(.97)' }, { opacity: 1, transform: 'none' }], { duration: 360, easing: 'cubic-bezier(.22,1,.36,1)' }); continue; }
      const dy = was - li.getBoundingClientRect().top;
      if (Math.abs(dy) > 1) li.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 480, easing: 'cubic-bezier(.22,1,.36,1)' });
    }
  }
  renderStreak();
}

// "Now", "12M", "18H"; anything older than a day as "Dec 18, 2026".
function relTime(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'Now';
  if (s < 3600) return `${Math.floor(s / 60)}M`;
  if (s < 86400) return `${Math.floor(s / 3600)}H`;
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// ---------- Streak ----------
// Days you wrote, kept on this device, plus the days drafts were last changed (so other devices count too).
const DAYS_KEY = 'scratch-app:days';
const dayKey = ts => { const d = new Date(ts); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
function markActive(ts = Date.now()) {
  const days = new Set(JSON.parse(localStorage.getItem(DAYS_KEY) || '[]'));
  const k = dayKey(ts);
  if (days.has(k)) return;
  days.add(k);
  localStorage.setItem(DAYS_KEY, JSON.stringify([...days].slice(-400)));
}
async function renderStreak() {
  const days = new Set(JSON.parse(localStorage.getItem(DAYS_KEY) || '[]'));
  for (const d of await drafts.all()) {
    if (d.deleted || !d.body.trim()) continue;
    days.add(dayKey(d.updated));
    const m = d.path?.match(/(\d{4})-(\d\d)-(\d\d)-/); // the day it was started
    if (m) days.add(`${+m[1]}-${+m[2]}-${+m[3]}`);
  }
  const day = new Date(); day.setHours(12, 0, 0, 0);
  if (!days.has(dayKey(day))) day.setDate(day.getDate() - 1); // today isn't over yet
  let n = 0;
  while (days.has(dayKey(day))) { n++; day.setDate(day.getDate() - 1); }
  const el = $('#streak');
  el.innerHTML = icon('flame') + `<span>${n}</span>`;
  const lit = days.has(dayKey(Date.now()));
  if (lit && renderStreak.wasLit === false) { el.classList.add('just'); setTimeout(() => el.classList.remove('just'), 800); }
  renderStreak.wasLit = lit;
  el.classList.toggle('lit', lit);
  el.title = n === 1 ? '1 day in a row' : `${n} days in a row`;
  el.setAttribute('aria-label', el.title);
}

async function createDraft() {
  // Reuse the current draft if it is still empty.
  if (current && !current.body.trim()) { toggleDrawer(false); return; }
  const rec = newDraft();
  const tagsHere = [...(privView ? [PRIV] : []), ...(tagFilter ? [tagFilter] : [])]; // stays in the list you're looking at
  if (tagsHere.length) rec.frontmatter = withTags('', tagsHere);
  await drafts.put(rec);
  await openDraft(rec);
  toggleDrawer(false);
}

// ---------- Swipe a draft left to delete it (touch screens) ----------
const ACTION = 176; // room for the copy, download, pin and trash buttons
function closeSwipe(li) {
  li.classList.remove('open', 'dragging');
  li.querySelector('.item-body').style.width = '';
  li.style.setProperty('--p', 0);
  li.style.setProperty('--s', 0);
  setTimeout(() => { if (!li.classList.contains('open')) li.classList.remove('swiping'); }, 220);
}
function openRow(li) {
  ui.list.querySelectorAll('.item.open').forEach(o => { if (o !== li) closeSwipe(o); });
  li.classList.remove('dragging');
  li.classList.add('swiping', 'open');
  li.querySelector('.item-body').style.width = `calc(100% - ${ACTION}px)`;
  li.style.setProperty('--p', 1);
  li.style.setProperty('--s', ACTION);
}
// Focused view (a swiped draft): any tap just leaves it, and doesn't also open a draft or do anything
// else, except a tap on that draft's own pin or delete button.
document.addEventListener('click', e => {
  if (hapticSwitch.contains(e.target)) return; // the haptic's own click
  const open = ui.list.querySelectorAll('.item.open');
  if (!open.length || e.target.closest('.item.open .item-act, .item-more')) return;
  e.preventDefault(); e.stopPropagation();
  open.forEach(closeSwipe);
}, true);
// Phones: swipe a draft left for the focused view (pin and delete); swipe it right, or tap anywhere, to leave.
function swipeable(li) {
  const body = li.querySelector('.item-body');
  let x0 = 0, y0 = 0, dx = 0, tracking = false, horizontal = null, wasOpen = false;
  li.addEventListener('touchstart', e => {
    const tags = e.target.closest('.item-tags');
    if (e.touches.length !== 1 || e.target.closest('.item-act') || (tags && tags.scrollWidth > tags.clientWidth)) return;
    const t = e.touches[0];
    x0 = t.clientX; y0 = t.clientY; dx = 0; tracking = true; horizontal = null;
    wasOpen = li.classList.contains('open');
  }, { passive: true });
  li.addEventListener('touchmove', e => {
    if (!tracking) return;
    const t = e.touches[0], mx = t.clientX - x0, my = t.clientY - y0;
    if (horizontal === null) {
      if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
      horizontal = Math.abs(mx) > Math.abs(my) * 1.2;
      if (!horizontal) { tracking = false; return; }
      ui.list.querySelectorAll('.item.open').forEach(o => { if (o !== li) closeSwipe(o); });
      li.classList.add('swiping', 'dragging'); // the row follows your finger; the focused view settles in on release
      body.style.transition = 'none';
    }
    dx = mx;
    const shown = Math.min(Math.max((wasOpen ? ACTION : 0) - mx, 0), ACTION + 24); // a little give, no further
    body.style.width = `calc(100% - ${shown}px)`;
    // The title drops to the middle and the chips fade as the row opens, keeping pace with your finger
    // (done by the time it's a third of the way open).
    li.style.setProperty('--p', Math.min(shown / (ACTION / 3), 1).toFixed(3));
    li.style.setProperty('--s', Math.round(shown));
  }, { passive: true });
  const end = () => {
    if (!tracking) return;
    tracking = false;
    body.style.transition = '';
    if (!horizontal) return;
    const open = wasOpen ? dx < ACTION / 2 : dx < -ACTION / 2;
    if (open) { openRow(li); if (!wasOpen) haptic(); } else closeSwipe(li);
  };
  li.addEventListener('touchend', end);
  li.addEventListener('touchcancel', end);
}

async function togglePrivate() {
  if (!current) return;
  const tags = tagsOf(current.frontmatter);
  const was = tags.includes(PRIV);
  setCurrentTags(was ? tags.filter(t => t !== PRIV) : [...tags, PRIV]);
  renderTags();
  await flushSave();
  renderList();
  scheduleSync(1500);
  showToast(was ? 'Back with your other drafts' : 'Moved to Private. Find it under the lock.');
}
// Switch between your drafts and your private notes.
async function setPrivView(on) {
  if (on === privView && !(!on && current && isPrivate(current.frontmatter))) return;
  privView = on;
  if (tagFilter) { tagFilter = ''; localStorage.setItem('scratch-app:tag', ''); }
  // Leaving the private list shouldn't leave a private note on screen.
  if (!on && current && isPrivate(current.frontmatter)) {
    const next = await nextDraft();
    await openDraft(next || await freshDraft());
  }
  await renderList();
}
$('#priv-btn').onclick = () => setPrivView(!privView);

async function togglePin(id) {
  const fm = current && current.id === id ? current.frontmatter : (await drafts.get(id))?.frontmatter;
  const next = withPinned(fm, !isPinned(fm));
  if (current && current.id === id) { current.frontmatter = next; current.dirty = true; await flushSave(); }
  else await drafts.update(id, rec => rec && { ...rec, frontmatter: next, dirty: true });
  renderList();
  scheduleSync(1500);
}

// Stroke icons (paths from Lucide, ISC licence).
const ICONS = {
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  unlock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
  stats: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  filter: '<path d="M3 5h18l-7 8.5V19l-4 2v-7.5L3 5z"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  list: '<path d="M3 12h.01"/><path d="M3 18h.01"/><path d="M3 6h.01"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M8 6h13"/>',
  flame: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>',
};
const icon = (name, cls = '') =>
  `<svg class="${cls}" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

// Deletes a draft, with a few seconds to undo before it's removed from GitHub too.
let undoTimer = null;
async function removeDraft(id) {
  const isCurrent = current && current.id === id;
  if (isCurrent) await flushSave();
  const rec = await drafts.get(id);
  if (!rec) return;
  const row = ui.list.querySelector(`.item[data-id="${CSS.escape(id)}"]`);
  if (row && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    row.style.maxHeight = row.offsetHeight + 'px'; void row.offsetHeight;
    row.classList.add('leaving');
    await new Promise(res => setTimeout(res, 360));
  }
  await drafts.put({ ...rec, deleted: true });
  if (isCurrent) {
    current = null;
    const next = await nextDraft();
    await openDraft(next || await freshDraft(), { save: false });
  }
  renderList();
  clearTimeout(syncTimer); // hold the sync until the undo window has passed
  showToast(`Deleted “${titleOf(rec.body)}”`, 'Undo', async () => {
    await drafts.put({ ...rec, deleted: false, dirty: rec.dirty || !!rec.path, updated: rec.updated });
    renderList();
    scheduleSync(500);
  });
  clearTimeout(undoTimer);
  undoTimer = setTimeout(() => scheduleSync(0), 5200);
}

let toastTimer = null;
function showToast(text, action, onAction) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast'; el.setAttribute('role', 'status');
    document.body.append(el);
  }
  el.innerHTML = '';
  const label = document.createElement('span');
  label.textContent = text;
  el.append(label);
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.textContent = action;
    btn.onclick = () => { clearTimeout(toastTimer); clearTimeout(undoTimer); el.classList.remove('show'); onAction(); };
    el.append(btn);
  }
  el.classList.toggle('plain', !action);
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), action ? 5000 : 1800);
}

async function freshDraft() { const r = newDraft(); await drafts.put(r); return r; }

// The draft you're in, or another one from the list (by id).
async function draftFor(id) {
  if (!id || (current && current.id === id)) { if (current) await flushSave(); return current; }
  return drafts.get(id);
}
async function download(id) {
  const rec = await draftFor(typeof id === 'string' ? id : null);
  if (!rec) return;
  const name = rec.path ? rec.path.split('/').pop() : `${titleOf(rec.body).toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([joinFrontmatter(rec)], { type: 'text/markdown' }));
  a.download = name;
  a.click();
}

async function copyMarkdown(id) {
  const rec = await draftFor(typeof id === 'string' ? id : null);
  if (!rec) return;
  await navigator.clipboard.writeText(joinFrontmatter(rec));
  showToast(`Copied “${titleOf(rec.body)}”`);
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
        const next = await nextDraft();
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
    countAllWords(); // edits made on your other devices count too, once they arrive
    if (syncAgain) { syncAgain = false; scheduleSync(500); }
  }
}

function setStatus(text) {
  let label, state;
  if (text) { label = text; state = 'busy'; }
  else if (lastError) { label = lastError; state = 'error'; }
  else if (!gh) { label = 'Local'; state = 'local'; }
  else if (!navigator.onLine) { label = 'Offline'; state = 'pending'; }
  else if (current?.dirty) { label = 'Saved'; state = 'pending'; } // on this device; GitHub follows when you pause
  else { label = 'Live'; state = 'ok'; }
  ui.status.dataset.state = state;
  ui.status.querySelector('.label').textContent = label;
  ui.status.title = { local: 'Saved on this device only. Connect GitHub in Settings to sync.',
    ok: `Synced with ${gh ? gh.owner + '/' + gh.repo : 'GitHub'}`, pending: 'Saved on this device. Syncs to GitHub when you pause or leave the app.',
    error: lastError === 'Sync failed' ? lastErrorDetail : '' }[state] || '';
  ui.syncLabel.textContent = gh ? `${gh.owner}/${gh.repo}` : 'Not connected';
  $('#sync-btn').hidden = !gh;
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
// Two simple rules for the menu button and status:
//  - writing (the cursor is in the draft): they fade away, and come back when you stop.
//  - reading: scrolling down hides them, scrolling up or reaching the top brings them back.
const writing = () => ui.doc.contains(document.activeElement);
if (touch) {
  ui.doc.addEventListener('focusin', hideChromeWhileTyping);
  ui.doc.addEventListener('focusout', () => setTimeout(() => { if (!writing()) showChrome(); }, 150));
} else {
  ui.doc.addEventListener('keydown', hideChromeWhileTyping);
  addEventListener('mousemove', showChrome, { passive: true });
}
let lastY = scrollY;
addEventListener('scroll', () => {
  const y = scrollY, dy = y - lastY;
  lastY = y;
  if (writing() || ui.chrome.classList.contains('drawer-open')) return;
  if (y <= 40 || dy < -6) showChrome();
  else if (dy > 6) hideChromeWhileTyping();
}, { passive: true });

function toggleDrawer(open = !ui.chrome.classList.contains('drawer-open'), { arrive = true } = {}) {
  const was = ui.chrome.classList.contains('drawer-open');
  ui.chrome.classList.toggle('drawer-open', open);
  localStorage.setItem('scratch-app:drawer', open ? '1' : '0');
  if (open && !was && arrive) {
    ui.list.classList.add('arriving');
    clearTimeout(toggleDrawer.t); toggleDrawer.t = setTimeout(() => ui.list.classList.remove('arriving'), 900);
  }
  if (open) { renderList(); showChrome(); }
  // Put away, the sidebar forgets it was showing settings (once it's out of sight).
  else setTimeout(() => {
    if (ui.chrome.classList.contains('drawer-open')) return;
    if (settingsOpen()) closeSettings();
    if (statsOpen()) closeStats();
  }, 450);
}

// ---------- Settings (in the sidebar) ----------
// The drafts lift away and the settings rise up in their place; the chevron (or Escape) slides them back.
const settingsOpen = () => ui.drawer.classList.contains('settings-open');
function openSettings() {
  const c = JSON.parse(localStorage.getItem(CFG_KEY) || '{}');
  ui.form.owner.value = c.owner || '';
  ui.form.repo.value = c.repo || '';
  ui.form.branch.value = c.branch || 'main';
  ui.form.token.value = c.token || '';
  ui.formMsg.textContent = '';
  showConnection(!gh);
  closePopovers();
  ui.list.querySelectorAll('.item.open').forEach(closeSwipe);
  if (!ui.chrome.classList.contains('drawer-open')) toggleDrawer(true, { arrive: false });
  ui.settings.inert = false;
  ui.settings.scrollTop = 0;
  // Every visible piece rises in, row by row (buttons too, not just the rows holding them).
  let row = 0;
  for (const el of ui.settings.querySelectorAll('#settings-form > *')) {
    const parts = el.matches('#gh-fields') ? [...el.children] : el.matches('.choice, .sync-row, .settings-head') ? [...el.children] : [el];
    if (el.matches('#gh-fields')) parts.forEach(p => { p.classList.add('rise'); p.style.setProperty('--i', row++); });
    else { parts.forEach(p => { p.classList.add('rise'); p.style.setProperty('--i', row); }); row++; }
  }
  ui.drawer.classList.add('settings-open');
  syncChoices();
}
// Connected: the repo and Sync now, with Change/Disconnect. Not connected, or changing: the form.
function showConnection(editing) {
  $('#gh-fields').hidden = !editing;
  $('#connected-actions').hidden = editing || !gh;
  for (const el of $('#gh-fields').querySelectorAll('input')) el.disabled = !editing; // a hidden form mustn't block anything
}
$('#change-connection').onclick = () => showConnection(true);
$('#settings-close').innerHTML = icon('down');
// ---------- Writing stats (in the sidebar, like Settings) ----------
// Words written per day: words added minus words deleted, per draft, never below zero for the day.
// Counted on this device, including edits that arrive from your other devices. Days before this
// started counting are filled in from the drafts started on each day.
const WORDS_KEY = 'scratch-app:words';
let wstats = (() => { try { return JSON.parse(localStorage.getItem(WORDS_KEY)); } catch { return null; } })()
  || { since: dayKey(Date.now()), days: {}, seen: {} };
const startDay = rec => {
  const m = rec.path?.match(/(\d{4})-(\d\d)-(\d\d)-/);
  return m ? `${+m[1]}-${+m[2]}-${+m[3]}` : dayKey(rec.updated || Date.now());
};
let wstatsTimer = null;
function saveWStats() {
  clearTimeout(wstatsTimer);
  wstatsTimer = setTimeout(() => localStorage.setItem(WORDS_KEY, JSON.stringify(wstats)), 400);
}
function countWords(rec) {
  if (!rec || rec.deleted) return;
  const today = dayKey(Date.now());
  const w = wordCount(rec.body || '');
  // First time this draft is seen: a draft started today counts from zero, an older one from now.
  const before = wstats.seen[rec.id] ?? (startDay(rec) === today ? 0 : w);
  if (w !== before) wstats.days[today] = (wstats.days[today] || 0) + (w - before);
  wstats.seen[rec.id] = w;
  saveWStats();
}
async function countAllWords() {
  const all = await drafts.all();
  for (const d of all) countWords(current && d.id === current.id ? current : d);
  const live = new Set(all.filter(d => !d.deleted).map(d => d.id));
  for (const id of Object.keys(wstats.seen)) if (!live.has(id) && id !== current?.id) delete wstats.seen[id];
  saveWStats();
  if (statsOpen()) renderStats(false);
}
async function weekOfWords() {
  const days = [];
  const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - 6);
  const all = (await drafts.all()).filter(x => !x.deleted);
  const sinceT = (() => { const [y, m, dd] = wstats.since.split('-').map(Number); return new Date(y, m - 1, dd, 12).getTime(); })();
  for (let i = 0; i < 7; i++, d.setDate(d.getDate() + 1)) {
    const k = dayKey(d);
    const tracked = Math.max(0, wstats.days[k] || 0);
    // Before counting began: the words in the drafts started that day.
    const backfill = d.getTime() <= sinceT
      ? all.filter(x => startDay(x) === k).reduce((n, x) => n + wordCount(current && x.id === current.id ? current.body : x.body), 0) : 0;
    days.push({ k, date: new Date(d), words: d.getTime() < sinceT ? backfill : Math.max(tracked, backfill) });
  }
  return days;
}
const fmtNum = n => n.toLocaleString();
async function renderStats(animate = true) {
  const days = await weekOfWords();
  const total = days.reduce((n, d) => n + d.words, 0);
  const avg = Math.round(total / 7);
  $('#stat-week').textContent = fmtNum(total);
  $('#stat-avg').textContent = fmtNum(avg);
  $('#stat-today').textContent = fmtNum(days[6].words);
  drawWeekChart($('#stats-chart'), days, avg, animate);
}
// Seven bars, one a day, with a dashed line at the daily average. Hover or tap a bar for its count.
function drawWeekChart(fig, days, avg, animate) {
  const W = Math.max(220, fig.clientWidth || 260), H = 150, top = 22, base = H - 24;
  const max = Math.max(...days.map(d => d.words), avg, 1);
  const y = v => base - (v / max) * (base - top);
  const slot = W / 7, bw = Math.min(26, slot * 0.56), r = 4;
  const svgNS = 'http://www.w3.org/2000/svg';
  const el = (name, attrs, text) => { const e = document.createElementNS(svgNS, name); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); if (text != null) e.textContent = text; return e; };
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img',
    'aria-label': `Words written each day, last 7 days: ${days.map(d => `${d.date.toLocaleDateString(undefined, { weekday: 'long' })} ${d.words}`).join(', ')}. Daily average ${avg}.` });
  svg.append(el('line', { x1: 0, x2: W, y1: base + .5, y2: base + .5, class: 'chart-base' }));
  const value = el('text', { class: 'chart-value', 'text-anchor': 'middle' });
  const show = i => {
    const cx = slot * i + slot / 2, h = days[i].words;
    value.textContent = fmtNum(h);
    value.setAttribute('x', Math.min(W - 14, Math.max(14, cx)));
    value.setAttribute('y', (h ? y(h) : base) - 7);
    svg.querySelectorAll('.bar').forEach((b, j) => b.classList.toggle('on', j === i));
  };
  days.forEach((d, i) => {
    const cx = slot * i + slot / 2, x = cx - bw / 2, today = i === 6;
    const g = el('g', { class: 'bar' + (today ? ' today' : ''), style: `--i:${i}` });
    if (d.words) {
      const yt = y(d.words), rr = Math.min(r, base - yt);
      g.append(el('path', { class: 'bar-fill', d: `M${x},${base} V${yt + rr} Q${x},${yt} ${x + rr},${yt} H${x + bw - rr} Q${x + bw},${yt} ${x + bw},${yt + rr} V${base} Z` }));
    } else g.append(el('rect', { class: 'bar-empty', x, y: base - 2, width: bw, height: 2, rx: 1 }));
    g.append(el('text', { class: 'chart-day', x: cx, y: H - 6, 'text-anchor': 'middle' }, today ? 'Today' : d.date.toLocaleDateString(undefined, { weekday: 'short' })));
    const hit = el('rect', { class: 'bar-hit', x: slot * i, y: 0, width: slot, height: H, fill: 'transparent' });
    hit.addEventListener('pointerenter', () => show(i));
    hit.addEventListener('click', () => show(i));
    g.append(hit);
    svg.append(g);
  });
  if (avg) {
    const ya = y(avg);
    svg.append(el('line', { class: 'chart-avg', x1: 0, x2: W, y1: ya, y2: ya }));
    svg.append(el('text', { class: 'chart-avg-label', x: W, y: ya - 5, 'text-anchor': 'end' }, `avg ${fmtNum(avg)}`));
  }
  svg.append(value);
  svg.addEventListener('pointerleave', () => show(6));
  show(6);
  fig.classList.toggle('grow', animate);
  fig.replaceChildren(svg);
}
const statsOpen = () => ui.drawer.classList.contains('stats-open');
async function openStats() {
  closePopovers();
  ui.list.querySelectorAll('.item.open').forEach(closeSwipe);
  if (settingsOpen()) closeSettings();
  if (!ui.chrome.classList.contains('drawer-open')) toggleDrawer(true, { arrive: false });
  const pane = $('#stats');
  pane.inert = false;
  pane.scrollTop = 0;
  let row = 0;
  for (const el of pane.querySelectorAll('#stats-body > *')) {
    const parts = el.matches('.settings-head, .stat-row') ? [...el.children] : [el];
    parts.forEach((p, j) => { p.classList.add('rise'); p.style.setProperty('--i', row + (el.matches('.stat-row') ? j : 0)); });
    row += el.matches('.stat-row') ? 3 : 1;
  }
  ui.drawer.classList.add('stats-open');
  await renderStats(true);
}
function closeStats() {
  const pane = $('#stats');
  if (pane.contains(document.activeElement)) document.activeElement.blur();
  ui.drawer.classList.remove('stats-open');
  pane.inert = true;
}

function closeSettings() {
  if (ui.settings.contains(document.activeElement)) document.activeElement.blur();
  ui.drawer.classList.remove('settings-open');
  ui.settings.inert = true;
}
$('#settings-close').onclick = closeSettings;

ui.form.addEventListener('submit', async e => {
  e.preventDefault();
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
  closeSettings();
  runSync();
});

$('#disconnect').onclick = () => {
  if (!confirm('Disconnect GitHub on this device? Your drafts stay here and on GitHub.')) return;
  localStorage.removeItem(CFG_KEY);
  gh = null; lastError = '';
  closeSettings();
  setStatus();
};

// ---------- Wiring ----------
ui.menuBtn.onclick = () => toggleDrawer();
ui.scrim.onclick = () => toggleDrawer(false);
ui.newBtn.onclick = createDraft;
ui.newBtn.innerHTML = icon('plus');
tickOn(ui.newBtn);
$('#settings-btn').innerHTML = icon('settings');
$('#stats-btn').innerHTML = icon('stats');
$('#stats-btn').onclick = openStats;
$('#stats-close').innerHTML = icon('down');
$('#stats-close').onclick = closeStats;
$('#settings-btn').onclick = openSettings;
$('#sync-btn').onclick = () => { if (gh) runSync(); };

// ---------- Popovers: the note's "⋯" menu and the tag filter ----------
const popOpen = p => !p.hidden && !p.classList.contains('closing');
function closePopovers(except) {
  document.querySelectorAll('.popover').forEach(p => {
    if (p === except || !popOpen(p)) return;
    p.classList.add('closing');
    setTimeout(() => { if (p.classList.contains('closing')) { p.classList.remove('closing'); p.hidden = true; } }, 140);
  });
  document.querySelectorAll('[aria-haspopup]').forEach(b => b.setAttribute('aria-expanded', 'false'));
}
function togglePopover(btn, pop) {
  const open = !popOpen(pop);
  if (open) { pop.classList.remove('closing'); closePopovers(pop); pop.hidden = false; }
  else closePopovers();
  btn.setAttribute('aria-expanded', String(open));
}
document.addEventListener('pointerdown', e => {
  if (!e.target.closest('.popover, [aria-haspopup]')) closePopovers();
});
$('#filter-btn').onclick = () => togglePopover($('#filter-btn'), ui.tagFilter);
$('#more-btn').onclick = () => {
  $('#note-menu [data-act=pin] span').textContent = isPinned(current?.frontmatter) ? 'Unpin' : 'Pin';
  $('#note-menu [data-act=priv] span').textContent = isPrivate(current?.frontmatter) ? 'Make not private' : 'Make private';
  togglePopover($('#more-btn'), $('#note-menu'));
};
for (const b of document.querySelectorAll('#note-menu [data-act]'))
  b.insertAdjacentHTML('afterbegin', icon({ pin: 'pin', priv: 'lock', copy: 'copy', download: 'download', delete: 'trash' }[b.dataset.act]));
$('#note-menu').addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (!b || !current) return;
  closePopovers();
  ({ pin: () => togglePin(current.id), priv: togglePrivate, copy: copyMarkdown, download, delete: () => removeDraft(current.id) })[b.dataset.act]();
});

addEventListener('keydown', e => {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key === '\\') { e.preventDefault(); toggleDrawer(); }
  else if (mod && e.altKey && (e.key === 'n' || e.code === 'KeyN')) { e.preventDefault(); createDraft(); }
  else if (mod && e.key === 's') { e.preventDefault(); flushSave().then(runSync); }
  else if (mod && e.shiftKey && e.code === 'Digit9' && ui.doc.contains(document.activeElement)) { e.preventDefault(); run('ToggleTaskList'); } // as in Google Docs
  else if (e.key === 'Escape' && painting) setPainting(false);
  else if (e.key === 'Escape' && ui.list.querySelector('.item.open')) ui.list.querySelectorAll('.item.open').forEach(closeSwipe);
  else if (e.key === 'Escape' && document.querySelector('.popover:not([hidden])')) closePopovers();
  else if (e.key === 'Escape' && settingsOpen()) closeSettings();
  else if (e.key === 'Escape' && statsOpen()) closeStats();
  else if (e.key === 'Escape' && ui.chrome.classList.contains('drawer-open')) toggleDrawer(false);
});

let awayAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { awayAt = Date.now(); flushSave(); if (current?.dirty) runSync(); }
  else {
    scheduleSync(200); // pull edits made elsewhere (e.g. by Claude)
    // Back after a minute away: private notes are put away again.
    if (Date.now() - awayAt > 60_000 && (privView || (current && isPrivate(current.frontmatter)))) setPrivView(false);
  }
});
addEventListener('online', () => { setStatus(); scheduleSync(200); });
addEventListener('offline', () => setStatus());
// Check for edits made elsewhere every minute, but not while you're mid-sentence (it would commit too).
setInterval(() => { if (document.visibilityState === 'visible' && Date.now() - lastEdit > PUSH_AFTER) scheduleSync(0); }, 60_000);

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(reg => {
    // A phone keeps the app open in the background for days, so look for a new version whenever it
    // comes back to the front, and once an hour while open.
    const check = () => reg.update().catch(() => {});
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
    setInterval(check, 3_600_000);
  }).catch(() => {});
  // A new version has taken over: reload into it, once you're not in the middle of writing.
  let controlled = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!controlled) { controlled = true; return; } // first install, nothing old to replace
    const reload = async () => {
      if (ui.doc.contains(document.activeElement) && document.visibilityState === 'visible') return setTimeout(reload, 5000);
      await flushSave();
      location.reload();
    };
    reload();
  });
}

// ---------- Start ----------
(async () => {
  if (localStorage.getItem('scratch-app:drawer') === '1' && matchMedia('(min-width: 901px)').matches) {
    ui.chrome.classList.add('drawer-open');
  }
  const all = await sortedDrafts();
  const last = localStorage.getItem('scratch-app:last');
  // Private notes never open by themselves at launch.
  const start = all.find(d => d.id === last && !isPrivate(d.frontmatter)) || all.find(d => !isPrivate(d.frontmatter)) || await freshDraft();
  try {
    await openDraft(start);
  } catch (err) {
    // A draft the editor can't open shouldn't leave a blank screen: say so, and offer the repair.
    window.__scratchFail?.(err);
    throw err;
  }
  window.__scratchStarted?.();
  setStatus();
  if (gh) runSync();
})();
