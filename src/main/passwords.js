const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { safeStorage } = require('electron');
const { getDomain } = require('tldts');
const { t } = require('./i18n');

// 仅允许 https 或本机 http 用于页面登录表单捕获。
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

// 存储层同时接受 http/https 来源，便于导入其他浏览器已保存的内网系统凭据。
function storedOrigin(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

function siteHost(origin) {
  const url = new URL(origin);
  return getDomain(url.hostname, { allowPrivateDomains: true }) ?? url.hostname;
}

function siteKey(origin) {
  const url = new URL(origin);
  return url.protocol + '//' + siteHost(origin) + (url.port ? ':' + url.port : '');
}

function sameSite(origin, other) {
  return siteKey(origin) === siteKey(other);
}

// 自动填充与保存合并使用的域名匹配：按可注册域名（eTLD+1）匹配，忽略子域、端口和路径差异；
// 允许 http 凭据用于 https 页面，但禁止 https 凭据降级填充到 http 页面。
function relatedSite(origin, other) {
  if (siteHost(origin) !== siteHost(other)) return false;
  const source = new URL(origin);
  const target = new URL(other);
  return source.protocol === target.protocol || (source.protocol === 'http:' && target.protocol === 'https:');
}

function emptyImportStats() {
  return { imported: 0, updated: 0, duplicates: 0, invalid: 0 };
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
        item.origin && storedOrigin(item.origin) === item.origin && typeof item.username === 'string' &&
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
      item.username === username && item.password === password && relatedSite(item.origin, origin)),
    // 自动填充候选：按域名匹配（不要求来源完全一致），来源完全一致优先，其次同主机名，再按更新时间倒序。
    autofillCandidates: value => {
      const origin = storedOrigin(value);
      if (!origin) return [];
      const host = new URL(origin).hostname;
      return entries
        .filter(item => relatedSite(item.origin, origin))
        .map(item => ({
          item,
          rank: item.origin === origin ? 2 : new URL(item.origin).hostname === host ? 1 : 0,
        }))
        .sort((left, right) => right.rank - left.rank || (right.item.updatedAt ?? 0) - (left.item.updatedAt ?? 0))
        .slice(0, 12)
        .map(({ item }) => ({ id: item.id, origin: item.origin, username: item.username }));
    },
    // 仅向与页面站点关联的条目返回明文密码，防止通过伪造 id 读取其他站点凭据。
    autofillCredential: (id, value) => {
      const origin = storedOrigin(value);
      if (!origin) return null;
      const item = entries.find(entry => entry.id === id);
      return item && relatedSite(item.origin, origin)
        ? { origin: item.origin, username: item.username, password: item.password }
        : null;
    },
    save: ({ id, origin: value, username, password }) => {
      const origin = storedOrigin(value);
      if (!origin || typeof username !== 'string' || username.length > 512 ||
          typeof password !== 'string' || !password || password.length > 4096) {
        throw new Error(t('passwords.error.invalidEntry'));
      }
      return change(() => {
        const original = entries.find(item => item.id === id);
        if (id && !original) throw new Error(t('passwords.error.alreadyRemoved'));
        const existing = entries.find(item => item.origin === origin && item.username === username) ??
          entries.find(item => item.username === username && relatedSite(item.origin, origin));
        if (original && existing && original.id !== existing.id) throw new Error(t('passwords.error.duplicate'));
        const key = (original ?? existing)?.id ?? randomUUID();
        return [{ id: key, origin, username, password, updatedAt: Date.now() }, ...entries.filter(item => item.id !== key)];
      });
    },
    // 批量导入：按完整来源+用户名去重；密码不同则更新，相同则跳过；无效条目计数忽略。
    importMany: incoming => {
      let stats = emptyImportStats();
      return change(() => {
        stats = emptyImportStats();
        const merged = entries.slice();
        const originalCount = merged.length;
        const exact = new Map(merged.map((item, index) => [item.origin + '\0' + item.username, index]));
        const now = Date.now();
        for (const item of Array.isArray(incoming) ? incoming : []) {
          const origin = storedOrigin(item?.origin);
          const username = typeof item?.username === 'string' ? item.username : '';
          const password = typeof item?.password === 'string' ? item.password : '';
          if (!origin || username.length > 512 || !password || password.length > 4096) {
            stats.invalid++;
            continue;
          }
          const exactKey = origin + '\0' + username;
          const index = exact.get(exactKey);
          if (index !== undefined) {
            const existing = merged[index];
            if (existing.password === password) {
              stats.duplicates++;
              continue;
            }
            merged[index] = { ...existing, password, updatedAt: now };
            stats.updated++;
            continue;
          }
          const created = { id: randomUUID(), origin, username, password, updatedAt: now };
          exact.set(exactKey, merged.length);
          merged.push(created);
          stats.imported++;
        }
        return [...merged.slice(originalCount), ...merged.slice(0, originalCount)];
      }).then(() => stats);
    },
    exportEntries: () => entries.map(item => ({ origin: item.origin, username: item.username, password: item.password })),
    clearRange: (origin, since) => change(() => entries.filter(item =>
      (origin && !sameSite(item.origin, origin)) || (since && !(item.updatedAt >= since)))),
    remove: id => change(() => entries.filter(item => item.id !== id)),
  };
}

module.exports = { openPasswords, passwordOrigin, storedOrigin };
