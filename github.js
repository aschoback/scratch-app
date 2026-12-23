// Minimal GitHub Contents API client. Drafts live in drafts/*.md, images in images/.
const API = 'https://api.github.com';

export class GitHub {
  constructor({ owner, repo, branch = 'main', token }) {
    Object.assign(this, { owner, repo, branch, token });
  }

  url(path) {
    const p = path.split('/').map(encodeURIComponent).join('/');
    return `${API}/repos/${this.owner}/${this.repo}/contents/${p}`;
  }

  async req(path, { method = 'GET', body, accept = 'application/vnd.github+json', query = '' } = {}) {
    const res = await fetch(this.url(path) + query, {
      method,
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const err = new Error(`GitHub ${method} ${path}: ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  ref() { return `?ref=${encodeURIComponent(this.branch)}`; }

  // [{ name, path, sha }]
  async list(dir = 'drafts') {
    try {
      const res = await this.req(dir, { query: this.ref() });
      const items = await res.json();
      if (!Array.isArray(items)) throw Object.assign(new Error(`"${dir}" in ${this.owner}/${this.repo} is a file, not a folder. Is Settings pointing at the right repo?`), { status: 0 });
      return items.filter(i => i.type === 'file' && i.name.endsWith('.md'))
        .map(({ name, path, sha }) => ({ name, path, sha }));
    } catch (e) {
      if (e.status === 404) return [];
      throw e;
    }
  }

  // { text, sha }
  async read(path) {
    const res = await this.req(path, { query: this.ref() });
    const json = await res.json();
    if (json.content && json.encoding === 'base64') {
      return { text: b64ToUtf8(json.content), sha: json.sha };
    }
    // Files over 1 MB come back without content: fetch raw.
    const raw = await this.req(path, { query: this.ref(), accept: 'application/vnd.github.raw+json' });
    return { text: await raw.text(), sha: json.sha };
  }

  // Returns new sha. Pass sha to update an existing file; omit to create.
  async write(path, text, sha, message) {
    return this.writeB64(path, utf8ToB64(text), sha, message);
  }

  async writeB64(path, b64, sha, message) {
    const res = await this.req(path, {
      method: 'PUT',
      body: { message: message || `Update ${path}`, content: b64, branch: this.branch, ...(sha ? { sha } : {}) },
    });
    return (await res.json()).content.sha;
  }

  async remove(path, sha) {
    await this.req(path, { method: 'DELETE', body: { message: `Delete ${path}`, sha, branch: this.branch } });
  }

  async readBlob(path) {
    const res = await this.req(path, { query: this.ref(), accept: 'application/vnd.github.raw+json' });
    return res.blob();
  }

  async check() {
    const res = await fetch(`${API}/repos/${this.owner}/${this.repo}`, {
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json' },
    });
    if (res.status === 401) throw new Error('GitHub did not accept this token. Check it was copied in full and has not expired.');
    if (!res.ok) throw new Error(res.status === 404
      ? `Can't find ${this.owner}/${this.repo} with this token. Check the owner and repo names, and that the token's repository access includes this repo.`
      : `GitHub said ${res.status}.`);
    const json = await res.json();
    if (!json.private) throw new Error(`${this.owner}/${this.repo} is public, so anyone could read your drafts. Use your private drafts repo (usually "drafts").`);
    if (json.permissions && !json.permissions.push) throw new Error('Your GitHub account can read this repo but not write to it.');

    // Can the token read files? (Needs Contents permission.)
    // The repo root always exists, so a refusal here means the token lacks Contents (or the branch is wrong).
    try { await this.req('', { query: this.ref() }); }
    catch (e) {
      if (e.status === 404 && this.branch !== 'main') throw new Error(`Can't find the branch "${this.branch}". It is usually "main".`);
      if (e.status === 403 || e.status === 404) throw new Error(contentsMsg('read'));
      throw e;
    }

    // Can the token write files? A save request with no content is refused as invalid (422) when the
    // token may write, and as forbidden (403/404) when it may not. Nothing is written either way.
    const probe = await fetch(this.url('.scratch-access-check'), {
      method: 'PUT',
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'access check', branch: this.branch }),
    });
    if (probe.status === 403 || probe.status === 404) throw new Error(contentsMsg('write'));
    return json;
  }
}

function contentsMsg(what) {
  return `This token can't ${what} files in the repo. Edit the token on GitHub and set Repository permissions → Contents to "Read and write".`;
}

// Turns a failed sync into a short status line that says what to fix.
export function syncErrorMessage(e) {
  if (!e) return 'Unknown error';
  // fetch() itself failing (offline, blocked, CORS) vs. a bug in the app: show the browser's own words.
  const netMsgs = ['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.'];
  if (e.name === 'TypeError' && netMsgs.includes(e.message)) return `Couldn't connect to GitHub (${e.message}), will retry`;
  if (!e.status) return `App error: ${e.name}: ${e.message}`;
  switch (e.status) {
    case 401: return 'Token expired or revoked. Update it in Settings';
    case 403: return "Token can't save. Set Contents to Read and write";
    case 404: return "Can't find the repo. Check Settings";
    case 409: return 'Branch changed on GitHub, will retry';
    case 422: return 'GitHub refused the save (422), will retry';
    default: return `GitHub said ${e.status}: ${e.message}`;
  }
}

export function utf8ToB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function b64ToUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
