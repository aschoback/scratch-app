// Local storage of drafts (IndexedDB) and the sync logic with GitHub.
// Every draft lives on the device first, so writing works offline.

const DB_NAME = 'scratch-app';
let dbp;
function db() {
  dbp ||= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('drafts', { keyPath: 'id' });
      r.result.createObjectStore('blobs');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => resolve(out && typeof out === 'object' && 'result' in out ? out.result : out);
    t.onerror = () => reject(t.error);
  });
}

export const drafts = {
  all: () => tx('drafts', 'readonly', s => s.getAll()),
  get: id => tx('drafts', 'readonly', s => s.get(id)),
  put: rec => tx('drafts', 'readwrite', s => s.put(rec)),
  del: id => tx('drafts', 'readwrite', s => s.delete(id)),
  // Read-modify-write in one transaction. fn(existing) returns the new record, or null to skip.
  update: (id, fn) => tx('drafts', 'readwrite', s => {
    let out;
    const g = s.get(id);
    g.onsuccess = () => {
      out = fn(g.result);
      if (out) s.put(out);
    };
    return { get result() { return out ?? undefined; } };
  }),
};
export const blobs = {
  get: key => tx('blobs', 'readonly', s => s.get(key)),
  put: (key, blob) => tx('blobs', 'readwrite', s => s.put(blob, key)),
};

// ---------- Markdown helpers ----------
const FM = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
export function splitFrontmatter(text) {
  const m = text.match(FM);
  return m ? { frontmatter: m[0], body: text.slice(m[0].length) } : { frontmatter: '', body: text };
}
export function joinFrontmatter(rec) {
  return (rec.frontmatter || '') + (rec.body || '');
}
// Tags live in the front matter as `tags: [a, b]` (a YAML block list is read too).
const TAGS_LINE = /^tags:[ \t]*(.*)$/m;
export function tagsOf(frontmatter) {
  const fm = frontmatter || '';
  const m = fm.match(TAGS_LINE);
  if (!m) return [];
  let raw = m[1].trim();
  if (!raw) { // block list: "tags:" followed by "  - a" lines
    const after = fm.slice(m.index + m[0].length).split(/\r?\n/).slice(1);
    const items = [];
    for (const l of after) { const i = l.match(/^\s*-\s*(.*)$/); if (!i) break; items.push(i[1]); }
    raw = items.join(',');
  }
  return [...new Set(raw.replace(/^\[|\]$/g, '').split(',')
    .map(t => t.trim().replace(/^["']|["']$/g, '').trim()).filter(Boolean))];
}
export function cleanTag(t) {
  return t.replace(/[\[\]{},:#"'`]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 30);
}
export function withTags(frontmatter, tags) {
  let fm = frontmatter || '';
  // Drop the old tags key (and its block list items, if any).
  fm = fm.replace(/^tags:[ \t]*\r?\n(?:[ \t]*-.*\r?\n)*/m, '').replace(/^tags:.*\r?\n/m, '');
  const line = tags.length ? `tags: [${tags.join(', ')}]\n` : '';
  if (!fm) return line ? `---\n${line}---\n` : '';
  fm = fm.replace(/\r?\n---\r?\n?$/, `\n${line}---\n`).replace(/^---\r?\n---\r?\n$/, '');
  return fm;
}

// Pinned drafts carry `pinned: true` in their front matter, so the pin syncs like the text does.
export function isPinned(frontmatter) {
  return /^pinned:[ \t]*true[ \t]*$/m.test(frontmatter || '');
}
export function withPinned(frontmatter, on) {
  let fm = (frontmatter || '').replace(/^pinned:.*\r?\n/m, '');
  if (on) fm = fm ? fm.replace(/\r?\n---\r?\n?$/, '\npinned: true\n---\n') : '---\npinned: true\n---\n';
  return fm.replace(/^---\r?\n---\r?\n$/, '');
}

export function titleOf(body) {
  const line = (body || '').split('\n').map(l => l.trim()).find(l => l && !l.startsWith('!['));
  if (!line) return 'Untitled';
  return line.replace(/^#+\s*/, '').replace(/^([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '').replace(/[*_`~>]/g, '').trim().slice(0, 80) || 'Untitled';
}
function slugify(s) {
  return s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'untitled';
}
const today = () => new Date().toISOString().slice(0, 10);
export const rid = () => Math.random().toString(36).slice(2, 8);

export function newDraft() {
  return {
    id: 'local-' + Date.now() + '-' + rid(),
    path: null, // decided on first push, from the title
    frontmatter: '',
    body: '',
    sha: null,
    dirty: true,
    updated: Date.now(),
  };
}

// ---------- Sync ----------
// Returns a Set of draft ids whose content changed from the remote side.
export async function sync(gh) {
  const changed = new Set();
  const remoteList = await gh.list('drafts');
  const remote = new Map(remoteList.map(f => [f.path, f]));
  const locals = await drafts.all();
  const localPaths = new Set();

  for (const rec of locals) {
    if (rec.path) localPaths.add(rec.path);

    if (rec.deleted) {
      if (rec.path && remote.has(rec.path)) {
        try { await gh.remove(rec.path, remote.get(rec.path).sha); } catch (e) { if (e.status !== 404 && e.status !== 409) throw e; }
      }
      await drafts.del(rec.id);
      continue;
    }

    const r = rec.path ? remote.get(rec.path) : null;

    if (rec.dirty) {
      // Empty new drafts are not pushed.
      if (!rec.path && !rec.body.trim()) continue;
      if (!rec.path) {
        rec.path = uniquePath(`drafts/${today()}-${slugify(titleOf(rec.body))}.md`, remote, localPaths);
        localPaths.add(rec.path);
      }
      const text = joinFrontmatter(rec);
      if (r && r.sha !== rec.sha) {
        // Changed on both sides (e.g. Claude edited it while you typed). Keep both.
        const conflictPath = uniquePath(rec.path.replace(/\.md$/, `-conflict-${rid()}.md`), remote, localPaths);
        const sha = await gh.write(conflictPath, text, undefined, `Conflict copy of ${rec.path}`);
        localPaths.add(conflictPath);
        await drafts.put({ ...rec, id: conflictPath, path: conflictPath, sha, dirty: false, updated: Date.now() });
        const { text: rt, sha: rsha } = await gh.read(rec.path);
        await drafts.del(rec.id);
        await drafts.put({ ...rec, id: rec.path, ...splitFrontmatter(rt), sha: rsha, dirty: false, updated: Date.now() });
        changed.add(rec.id); changed.add(rec.path); changed.add('conflict');
        continue;
      }
      const sha = await gh.write(rec.path, text, r ? r.sha : undefined, `Update ${rec.path.split('/').pop()}`);
      // The draft may have been edited while the request was in flight.
      await drafts.update(rec.id, now => now && {
        ...now, path: rec.path, sha,
        dirty: now.body !== rec.body || now.frontmatter !== rec.frontmatter,
      });
      continue;
    }

    if (!r) {
      if (rec.sha) { await drafts.del(rec.id); changed.add(rec.id); } // deleted on GitHub
      continue;
    }
    if (r.sha !== rec.sha) {
      const { text, sha } = await gh.read(rec.path);
      let pulled = false;
      await drafts.update(rec.id, now => {
        if (!now || now.dirty) return null;
        pulled = true;
        return { ...now, ...splitFrontmatter(text), sha, updated: Date.now() };
      });
      if (pulled) changed.add(rec.id);
    }
  }

  for (const [path] of remote) {
    if (localPaths.has(path)) continue;
    const { text, sha } = await gh.read(path);
    await drafts.put({ id: path, path, ...splitFrontmatter(text), sha, dirty: false, updated: Date.now() });
    changed.add(path);
  }
  return changed;
}

function uniquePath(path, remote, localPaths) {
  let p = path, n = 2;
  while (remote.has(p) || localPaths.has(p)) p = path.replace(/\.md$/, `-${n++}.md`);
  return p;
}

// ---------- Images ----------
// Shrinks phone photos before they are stored: max 1600px, JPEG (PNG kept for graphics with transparency).
export async function compressImage(file) {
  if (file.type === 'image/gif' || file.type === 'image/svg+xml') return file;
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) return file;
  const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  if (scale === 1 && file.size < 400_000) return file;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  const blob = await new Promise(r => canvas.toBlob(r, type, 0.85));
  return blob && blob.size < file.size ? blob : file;
}

export function blobToB64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1]);
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}
export function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}
