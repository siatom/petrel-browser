const { t } = require('./i18n');

const siteData = ['localStorage', 'indexedDB', 'fileSystems', 'serviceWorkers', 'backgroundFetch', 'webSQL'];
const categories = new Set(['history', 'sites', 'cache', 'downloads', 'passwords']);

async function clearSiteCookies(profile, origin) {
  const { hostname, protocol } = new URL(origin);
  const cookies = await profile.cookies.get({});
  const removals = [];
  for (const cookie of cookies) {
    const domain = cookie.domain.replace(/^\./, '');
    if (hostname !== domain && (cookie.hostOnly || !hostname.endsWith('.' + domain))) continue;
    if (cookie.secure && protocol !== 'https:') continue;
    const url = new URL(origin);
    url.pathname = cookie.path;
    removals.push(profile.cookies.remove(url.href, cookie.name));
  }
  await Promise.all(removals);
}

async function clearBrowsingData(selection, profile, history, downloads, closedTabs, origin, minutes, passwords) {
  if (![0, 15, 60, 1440, 10080, 40320].includes(minutes)) throw new TypeError(t('browsingData.error.invalidRange'));
  const since = minutes ? Date.now() - minutes * 60000 : 0;
  if (origin !== null && (!/^https?:\/\//.test(origin) || new URL(origin).origin !== origin)) {
    throw new TypeError(t('browsingData.error.invalidOrigin'));
  }
  if (!Array.isArray(selection) || !selection.length || selection.some(key => !categories.has(key))) {
    throw new TypeError(t('browsingData.error.invalidType'));
  }
  if (since && selection.some(key => key === 'sites' || key === 'cache')) throw new TypeError(t('browsingData.error.allTimeOnly'));
  if (origin && selection.includes('downloads')) throw new TypeError(t('browsingData.error.noDownloads'));
  if (selection.includes('history') && !history) throw new Error(t('browsingData.error.noHistory'));

  if (selection.includes('passwords') && !passwords) throw new Error(t('browsingData.error.noPasswords'));

  const dataTypes = selection.includes('sites') ? [...siteData] : [];
  if (selection.includes('sites')) {
    if (origin) await clearSiteCookies(profile, origin);
    else dataTypes.push('cookies');
  }
  if (selection.includes('cache')) dataTypes.push('cache');
  if (!since && selection.includes('downloads')) dataTypes.push('downloads');
  if (dataTypes.length) {
    const options = origin ? { dataTypes, origins: [origin], originMatchingMode: 'origin-in-all-contexts' } : { dataTypes };
    await profile.clearData(options);
  }

  if (selection.includes('passwords')) await passwords.clearRange(origin, since);
  if (selection.includes('history')) {
    history.clearRange(origin, since);
    for (let i = closedTabs.length - 1; i >= 0; i--) {
      const tab = closedTabs[i];
      if (since && !(tab.closedAt >= since)) continue;
      if (!origin || URL.parse(tab.url)?.origin === origin) closedTabs.splice(i, 1);
    }
  }
  if (selection.includes('downloads')) {
    for (const [id, entry] of downloads) {
      if (entry.row.state !== 'active' && entry.row.state !== 'paused' && (!since || entry.row.startedAt >= since)) downloads.delete(id);
    }
  }
}

module.exports = { clearBrowsingData };
