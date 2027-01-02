'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { nativeTheme } = require('electron');
const { openHistory } = require('../history');
const { historyRangeFilter } = require('../history-range');
const { httpUrl } = require('../address');
const i18n = require('../i18n');
const { t } = i18n;

function createHistoryController(deps) {
  const {
    app, getTabs, getActive, getPanel, isTrustedShell,
    publish, schedulePublish, navigate, createTab,
  } = deps;

  let browsingHistory;
  let historyRevision = 0;
  let historyMessage = '';
  let topSitesCache;
  let topSitesTimer;
  const emptyTopSites = [];

function clearTopSitesCache() {
  topSitesCache = null;
}

function scheduleTopSitesRefresh() {
  if (!browsingHistory || topSitesTimer) return;
  topSitesTimer = setTimeout(() => {
    topSitesTimer = undefined;
    topSitesCache = null;
    schedulePublish();
  }, 300);
}

function currentTopSites() {
  if (!browsingHistory) return emptyTopSites;
  const dark = nativeTheme.shouldUseDarkColors;
  if (topSitesCache && topSitesCache.dark === dark) return topSitesCache.sites;
  try {
    topSitesCache = { dark, sites: browsingHistory.topSites(3, dark) };
  } catch {
    historyMessage = t('history.error.topSites');
    topSitesCache = { dark, sites: emptyTopSites };
  }
  return topSitesCache.sites;
}

function recordVisit(tab, rawUrl) {
  const url = httpUrl(rawUrl);
  tab.visitId = null;
  if (tab.incognito || !url || !browsingHistory) return;
  try {
    tab.visitId = browsingHistory.visit(url, Date.now());
    historyMessage = '';
    historyRevision++;
    scheduleTopSitesRefresh();
  } catch {
    historyMessage = t('history.error.save');
  }
}

function updateVisitTitle(tab, title) {
  if (!tab.visitId || !title) return;
  try {
    if (browsingHistory.title(tab.visitId, title)) historyRevision++;
  } catch {
    historyMessage = t('history.error.update');
  }
}

function historySelection(value) {
  if (!Array.isArray(value) || !value.length) return null;
  if (!value.every(id => Number.isSafeInteger(id) && id > 0)) return null;
  return [...new Set(value)];
}

function manageHistory(event, action, value) {
  if (!isTrustedShell(event) || getPanel() !== 'history') return { error: t('history.error.panelClosed') };
  if (!browsingHistory) return { error: t('history.error.unavailable') };
  try {
    if (action === 'list') {
      const { query, offset, range, from, to } = value ?? {};
      if (typeof query !== 'string' || !Number.isSafeInteger(offset) || offset < 0) return { error: t('history.error.invalidSearch') };
      const filter = historyRangeFilter(range, from, to);
      if (filter.error) return { error: filter.error };
      return browsingHistory.list(query.trim().slice(0, 512), offset, filter);
    }
    if (action === 'clear') browsingHistory.clear();
    else if (action === 'remove-many') {
      const ids = historySelection(value);
      if (!ids) return { error: t('history.error.invalidSelection') };
      browsingHistory.removeMany(ids);
    } else if (action === 'open-many') {
      const ids = historySelection(value);
      if (!ids) return { error: t('history.error.invalidSelection') };
      const urls = ids.map(id => httpUrl(browsingHistory.url(id))).filter(Boolean);
      if (!urls.length) return { error: t('history.error.selectionRemoved') };
      for (const [index, url] of urls.entries()) createTab(url, index === urls.length - 1);
      return {};
    } else if (Number.isSafeInteger(value) && value > 0) {
      if (action === 'remove') browsingHistory.remove(value);
      if (action === 'open') {
        const url = httpUrl(browsingHistory.url(value));
        if (url) navigate(getTabs().get(getActive()), url);
        else return { error: t('history.error.removed') };
      }
    }
    if (action === 'clear' || action === 'remove' || action === 'remove-many') {
      historyMessage = '';
      historyRevision++;
      clearTopSitesCache();
      publish();
    }
    return {};
  } catch {
    return { error: t('history.error.actionFailed') };
  }
}

  function init() {
    try {
      fs.mkdirSync(app.getPath('userData'), { recursive: true });
      browsingHistory = openHistory(path.join(app.getPath('userData'), 'history.sqlite'));
    } catch {
      historyMessage = t('history.error.unavailable');
    }
  }

  function bumpRevision() {
    historyRevision++;
  }

  function dispose() {
    if (topSitesTimer) clearTimeout(topSitesTimer);
    topSitesTimer = undefined;
  }

  return {
    init,
    dispose,
    recordVisit,
    updateVisitTitle,
    manageHistory,
    currentTopSites,
    clearTopSitesCache,
    scheduleTopSitesRefresh,
    bumpRevision,
    get browsingHistory() { return browsingHistory; },
    get historyRevision() { return historyRevision; },
    get historyMessage() { return historyMessage; },
    set historyMessage(value) { historyMessage = value; },
  };
}

module.exports = { createHistoryController };
