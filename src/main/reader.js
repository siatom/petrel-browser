function readerState(tab) {
  return {
    readerActive: Boolean(tab?.readerActive),
    readerAvailable: tab?.readerAvailable !== false,
  };
}

function canReadPage(tab, page, panel) {
  return Boolean(tab && page && !panel && !tab.home && !tab.error && /^https?:\/\//i.test(page.getURL()));
}

module.exports = { readerState, canReadPage };
