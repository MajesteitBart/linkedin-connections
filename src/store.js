// File-based storage. Tokens are encrypted at rest with AES-256-GCM.
// Node runs this single-threaded and every write is synchronous, so writes never interleave.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ID_PATTERN = /^[0-9a-f-]{36}$/;

export function createStore({ dataDir, encryptionKey }) {
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) {
    throw new Error('encryptionKey must be 32 bytes');
  }
  const connectionsDir = path.join(dataDir, 'connections');
  fs.mkdirSync(connectionsDir, { recursive: true });
  const membersFile = path.join(dataDir, 'members.json');
  let members = fs.existsSync(membersFile) ? JSON.parse(fs.readFileSync(membersFile, 'utf8')) : [];

  const persist = () => writeAtomic(membersFile, JSON.stringify(members, null, 2));
  const connectionsFile = (id) => {
    if (!ID_PATTERN.test(id)) throw new Error('invalid id');
    return path.join(connectionsDir, `${id}.json`);
  };
  const find = (id) => members.find((m) => m.id === id);

  return {
    list() {
      return members.map(publicView);
    },
    get(id) {
      const m = find(id);
      return m ? publicView(m) : null;
    },
    add({ name, accessToken, expiresAt, scope }) {
      const member = {
        id: crypto.randomUUID(),
        name,
        sharedAt: new Date().toISOString(),
        tokenExpiresAt: expiresAt,
        scope,
        token: encrypt(encryptionKey, accessToken),
        status: 'waiting',
        connectionCount: null,
        fetchedAt: null,
        lastCheckedAt: null,
        lastError: null,
      };
      members.push(member);
      persist();
      return publicView(member);
    },
    update(id, patch) {
      const m = find(id);
      if (!m) return null;
      const { token: _ignored, id: _id, ...allowed } = patch;
      Object.assign(m, allowed);
      persist();
      return publicView(m);
    },
    remove(id) {
      const before = members.length;
      members = members.filter((m) => m.id !== id);
      if (members.length === before) return false;
      persist();
      fs.rmSync(connectionsFile(id), { force: true });
      return true;
    },
    tokenFor(id) {
      const m = find(id);
      return m ? decrypt(encryptionKey, m.token) : null;
    },
    saveConnections(id, rows) {
      writeAtomic(connectionsFile(id), JSON.stringify(rows));
    },
    loadConnections(id) {
      const file = connectionsFile(id);
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    },
  };
}

function publicView({ token: _token, ...rest }) {
  return { ...rest };
}

function writeAtomic(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function encrypt(key, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

export function decrypt(key, payload) {
  const [iv, tag, data] = payload.split('.').map((s) => Buffer.from(s, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
