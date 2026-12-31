const fs = require('node:fs/promises');
const { safeStorage } = require('electron');
const { t } = require('./i18n');

async function openEncryptedSettings(file, normalize) {
  if (!await safeStorage.isAsyncEncryptionAvailable() ||
      (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error(t('encrypted.error.unavailable'));
  }
  let settings = null;
  let queue = Promise.resolve();
  try {
    const { result } = await safeStorage.decryptStringAsync(await fs.readFile(file));
    settings = normalize(JSON.parse(result));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(t('encrypted.error.readFailed'));
  }
  return {
    read: () => settings && { ...settings },
    save(value) {
      const next = normalize(value);
      const pending = queue.then(async () => {
        const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(next));
        try {
          await fs.writeFile(file + '.tmp', encrypted, { mode: 0o600 });
          await fs.rename(file + '.tmp', file);
          settings = next;
        } finally {
          await fs.rm(file + '.tmp', { force: true });
        }
        return { ...settings };
      });
      queue = pending.catch(() => {});
      return pending;
    },
  };
}

module.exports = { openEncryptedSettings };
