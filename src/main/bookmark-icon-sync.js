async function syncMissingBookmarkIcons({ getBookmarks, saveBookmarks, loadIcon, onProgress, concurrency }) {
  const missing = getBookmarks().filter(item => item.url && !item.favicon);
  const results = new Map();
  let cursor = 0;
  let completed = 0;
  onProgress(completed, missing.length);
  async function worker() {
    while (cursor < missing.length) {
      const item = missing[cursor++];
      const result = await loadIcon(item.iconUrl || item.url).catch(() => undefined);
      if (result) results.set(item.url, { ...result, previousIconUrl: item.iconUrl });
      onProgress(++completed, missing.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, missing.length) }, worker));
  let updated = 0;
  const next = getBookmarks().map(item => {
    const result = results.get(item.url);
    if (!result || item.favicon || item.iconUrl !== result.previousIconUrl) return item;
    updated++;
    return { ...item, favicon: result.favicon, iconUrl: result.iconUrl === item.url ? undefined : result.iconUrl };
  });
  const summary = { total: missing.length, updated, failed: missing.length - results.size };
  await saveBookmarks(next, summary);
  return summary;
}

module.exports = { syncMissingBookmarkIcons };
