const { session } = require('electron');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { registerInternalProtocol } = require('./internal-navigation');
const { applyPagePermissionPolicy } = require('./page-capabilities');

function createPrivateSessions(resolvePage, { onSession } = {}) {
  let current;
  let count = 0;

  function acquire() {
    if (!current) {
      current = session.fromPartition('private-' + randomUUID(), { cache: false });
      registerInternalProtocol(current, resolvePage);
      applyPagePermissionPolicy(current);
      current.registerPreloadScript({
        type: 'frame', filePath: path.join(__dirname, '../preload/translation.js'), matches: ['http://*/*', 'https://*/*'],
      });
      current.registerPreloadScript({
        type: 'frame', filePath: path.join(__dirname, '../preload/reader.js'), matches: ['http://*/*', 'https://*/*'],
      });
      current.registerPreloadScript({
        type: 'frame',
        filePath: path.join(__dirname, '../preload/x.js'),
        matches: ['https://x.com/*', 'https://*.x.com/*', 'https://twitter.com/*', 'https://*.twitter.com/*'],
      });
      onSession?.(current);
    }
    count++;
    return current;
  }

  async function release() {
    if (--count) return;
    const previous = current;
    current = undefined;
    await Promise.all([previous.clearData(), previous.clearCache(), previous.closeAllConnections()]);
  }

  return { acquire, release };
}

module.exports = { createPrivateSessions };
