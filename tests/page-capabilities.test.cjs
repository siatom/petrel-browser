const assert = require('node:assert/strict');
const {
  ALLOWED_PAGE_PERMISSIONS,
  allowPagePermission,
  pagePermissionRequestHandler,
  applyPagePermissionPolicy,
  isDocumentPictureInPictureRequest,
} = require('../src/main/page-capabilities');

// 仅放行用户手势触发的网页全屏，其余页面权限保持拒绝。
assert.deepEqual([...ALLOWED_PAGE_PERMISSIONS], ['fullscreen']);
assert.equal(allowPagePermission(null, 'fullscreen', 'https://example.com'), true);
for (const permission of ['media', 'geolocation', 'notifications', 'clipboard-read', 'clipboard-sanitized-write', 'openExternal', 'automatic-fullscreen', 'unknown']) {
  assert.equal(allowPagePermission(null, permission, 'https://example.com'), false, permission);
}

const decisions = [];
pagePermissionRequestHandler(null, 'fullscreen', granted => decisions.push(['fullscreen', granted]));
pagePermissionRequestHandler(null, 'media', granted => decisions.push(['media', granted]));
pagePermissionRequestHandler(null, 'automatic-fullscreen', granted => decisions.push(['automatic-fullscreen', granted]));
assert.deepEqual(decisions, [['fullscreen', true], ['media', false], ['automatic-fullscreen', false]]);

// 会话策略同时安装请求与检查两个处理器。
const handlers = {};
applyPagePermissionPolicy({
  setPermissionRequestHandler: handler => { handlers.request = handler; },
  setPermissionCheckHandler: handler => { handlers.check = handler; },
});
assert.equal(typeof handlers.request, 'function');
assert.equal(typeof handlers.check, 'function');
assert.equal(handlers.check(null, 'fullscreen'), true);
assert.equal(handlers.check(null, 'media'), false);
let granted = null;
handlers.request(null, 'fullscreen', value => { granted = value; });
assert.equal(granted, true);
handlers.request(null, 'media', value => { granted = value; });
assert.equal(granted, false);

// 文档画中画：about:blank、disposition 'other'、无 features。
assert.equal(isDocumentPictureInPictureRequest({ url: 'about:blank', disposition: 'other', features: '' }), true);
assert.equal(isDocumentPictureInPictureRequest({ url: 'about:blank', disposition: 'other' }), true);
assert.equal(isDocumentPictureInPictureRequest({ url: 'about:blank', disposition: 'other', features: 'width=300' }), false);
assert.equal(isDocumentPictureInPictureRequest({ url: 'https://example.com', disposition: 'other', features: '' }), false);
assert.equal(isDocumentPictureInPictureRequest({ url: 'about:blank', disposition: 'foreground-tab', features: '' }), false);
assert.equal(isDocumentPictureInPictureRequest({ url: 'about:blank', disposition: 'new-window', features: '' }), false);
assert.equal(isDocumentPictureInPictureRequest(), false);

console.log('page-capabilities tests passed');
