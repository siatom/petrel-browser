const { session } = require('electron');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { registerInternalProtocol } = require('./internal-navigation');

function createPrivateSessions(resolvePage, { onSession } = {}) {
  let current;
  let count = 0;

  function acquire() {
    if (!current) {
      current = session.fromPartition('private-' + randomUUID(), { cache: false });
      registerInternalProtocol(current, resolvePage);
      current.setPermissionRequestHandler((_page, _permission, callback) => callback(false));
      current.setPermissionCheckHandler(() => false);
      current.registerPreloadScript({
        type: 'frame', filePath: path.join(__dirname, '../preload/translation.js'), matches: ['http://*/*', 'https://*/*'],
      });
      current.registerPreloadScript({
        type: 'frame', filePath: path.join(__dirname, '../preload/reader.js'), matches: ['http://*/*', 'https://*/*'],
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
