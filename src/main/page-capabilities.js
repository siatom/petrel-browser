// 页面能力策略：默认拒绝所有权限请求，仅放行用户手势触发的网页全屏；
// 同时识别 Chromium 文档画中画（Document PiP）打开窗口的内部请求，避免被窗口打开策略误拦截。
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

function isDocumentPictureInPictureRequest({ url, disposition, features } = {}) {
  return disposition === 'other' && url === 'about:blank' && !features;
}

module.exports = {
  ALLOWED_PAGE_PERMISSIONS,
  allowPagePermission,
  pagePermissionRequestHandler,
  applyPagePermissionPolicy,
  isDocumentPictureInPictureRequest,
};
