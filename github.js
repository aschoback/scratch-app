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
    if (!res.ok) throw new Error(res.status === 404 ? 'Repo not found, or the token cannot see it.' : `GitHub said ${res.status}.`);
    const json = await res.json();
    if (json.permissions && !json.permissions.push) throw new Error('This token can read the repo but not write to it.');
    return json;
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
