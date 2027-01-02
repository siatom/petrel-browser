// 页面能力策略：默认拒绝所有权限请求，仅放行用户手势触发的网页全屏；
// 同时识别 Chromium 文档画中画（Document PiP）打开窗口的内部请求。
const ALLOWED_PAGE_PERMISSIONS = new Set(['fullscreen']);

function allowPagePermission(_contents, permission) {
  return ALLOWED_PAGE_PERMISSIONS.has(permission);
}

function pagePermissionRequestHandler(_contents, permission, callback) {
  callback(ALLOWED_PAGE_PERMISSIONS.has(permission));
}

function applyPagePermissionPolicy(ses) {
  ses.setPermissionRequestHandler(pagePermissionRequestHandler);
  ses.setPermissionCheckHandler(allowPagePermission);
}

// 应用外壳（主窗口）权限策略：仅允许外壳自身为燕灵语音输入采集音频（media + audio），
// 其余权限与其他窗口一律拒绝；网页仍由 applyPagePermissionPolicy 完全拒绝媒体权限。
function shellAudioPermissionAllowed(contents, expected, permission, details) {
  if (!expected || contents !== expected) return false;
  if (permission !== 'media') return false;
  if (!details || typeof details !== 'object') return true;
  if (Array.isArray(details.mediaTypes)) {
    return details.mediaTypes.length > 0 && details.mediaTypes.every(type => type === 'audio');
  }
  if (typeof details.mediaType === 'string') return details.mediaType === 'audio' || details.mediaType === 'unknown';
  return true;
}

function applyShellPermissionPolicy(ses, contents) {
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(shellAudioPermissionAllowed(webContents, contents, permission, details));
  });
  ses.setPermissionCheckHandler((webContents, permission, _origin, details) => (
    shellAudioPermissionAllowed(webContents, contents, permission, details)
  ));
}

function isDocumentPictureInPictureRequest({ url, disposition, features } = {}) {
  return disposition === 'other' && url === 'about:blank' && !features;
}

module.exports = {
  ALLOWED_PAGE_PERMISSIONS,
  allowPagePermission,
  pagePermissionRequestHandler,
  applyPagePermissionPolicy,
  shellAudioPermissionAllowed,
  applyShellPermissionPolicy,
  isDocumentPictureInPictureRequest,
};
