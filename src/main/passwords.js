const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { safeStorage } = require('electron');
const { getDomain } = require('tldts');
const { t } = require('./i18n');

function passwordOrigin(value) {
  try {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password) return null;
    return url.protocol === 'https:' || (local && url.protocol === 'http:') ? url.origin : null;
  } catch {
    return null;
  }
}

function siteKey(origin) {
  const url = new URL(origin);
  const host = getDomain(url.hostname, { allowPrivateDomains: true }) ?? url.hostname;
  return url.protocol + '//' + host + (url.port ? ':' + url.port : '');
}

function sameSite(origin, other) {
  return siteKey(origin) === siteKey(other);
}

async function openPasswords(file) {
  if (!await safeStorage.isAsyncEncryptionAvailable() ||
      (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error(t('passwords.error.noEncryption'));
  }

  let entries = [];
  let listCache;
  let queue = Promise.resolve();

  async function commit(next) {
    const temporary = file + '.tmp';
    const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(next));
    try {
      await fs.writeFile(temporary, encrypted, { mode: 0o600 });
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  let encrypted;
  try {
    encrypted = await fs.readFile(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (encrypted) {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(encrypted);
    entries = JSON.parse(result);
    if (!Array.isArray(entries) || !entries.every(item => item && typeof item.id === 'string' &&
        item.origin && passwordOrigin(item.origin) === item.origin && typeof item.username === 'string' &&
        typeof item.password === 'string' && item.password)) throw new Error(t('passwords.error.invalidFile'));
    if (shouldReEncrypt) await commit(entries);
  }

  function change(getNext) {
    const pending = queue.then(async () => {
      const next = getNext();
      await commit(next);
      entries = next;
      listCache = undefined;
    });
    queue = pending.catch(() => {});
    return pending;
  }

  return {
    list: () => listCache ?? (listCache = entries.map(({ id, origin, username }) => ({ id, origin, username }))),
    read: id => entries.find(item => item.id === id)?.password,
    matches: ({ origin, username, password }) => entries.some(item =>
      item.username === username && item.password === password && sameSite(item.origin, origin)),
    save: ({ id, origin: value, username, password }) => {
      const origin = passwordOrigin(value);
      if (!origin || typeof username !== 'string' || username.length > 512 ||
          typeof password !== 'string' || !password || password.length > 4096) {
        throw new Error(t('passwords.error.invalidEntry'));
      }
      return change(() => {
        const original = entries.find(item => item.id === id);
        if (id && !original) throw new Error(t('passwords.error.alreadyRemoved'));
        const existing = entries.find(item => item.origin === origin && item.username === username) ??
          entries.find(item => item.username === username && sameSite(item.origin, origin));
        if (original && existing && original.id !== existing.id) throw new Error(t('passwords.error.duplicate'));
        const key = (original ?? existing)?.id ?? randomUUID();
        return [{ id: key, origin, username, password, updatedAt: Date.now() }, ...entries.filter(item => item.id !== key)];
      });
    },
    clearRange: (origin, since) => change(() => entries.filter(item =>
      (origin && !sameSite(item.origin, origin)) || (since && !(item.updatedAt >= since)))),
    remove: id => change(() => entries.filter(item => item.id !== id)),
  };
}

module.exports = { openPasswords, passwordOrigin };
