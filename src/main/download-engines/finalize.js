'use strict';

// 下载产物校验与落地：任何引擎都必须先写自己的暂存文件，通过校验后由这里 rename 到 destination。
// 硬约束：只有 finalizeStaged 会 rename，失败路径绝不把半成品搬到最终路径。
const fs = require('node:fs/promises');
const { t } = require('../i18n');

function codedError(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra && typeof extra === 'object') Object.assign(error, extra);
  return error;
}

// 校验暂存文件：
// - expectedSize > 0 且文件 0 字节 → sizeMismatch
// - strict 时要求长度严格等于 expectedSize（分片合并后的确定长度）
// - 长度未知（expectedSize === 0）且不是声明为 text/html 时，嗅探是否返回了 HTML 登录/错误页
async function verifyStaged({ staging, expectedSize = 0, mimeType = '', strict = false }) {
  const size = (await fs.stat(staging)).size;
  if (expectedSize > 0 && size === 0) throw codedError('sizeMismatch', t('download.error.sizeMismatch'));
  if (strict && expectedSize > 0 && size !== expectedSize) {
    throw codedError('sizeMismatch', t('download.error.sizeMismatch'));
  }
  // 完整性与大小校验不完全依赖 expectedSize：Chromium 的 getTotalBytes() 可能是解码后长度（gzip 等），
  // 与外部引擎实际落盘字节数口径不同，这里只在明显异常（0 字节 / HTML 页面）时报错。
  if (!expectedSize && mimeType !== 'text/html') {
    const file = await fs.open(staging, 'r');
    try {
      const prefix = Buffer.alloc(512);
      const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
      if (/^\s*<(?:!doctype\s+html|html\b)/i.test(prefix.toString('utf8', 0, bytesRead))) {
        throw codedError('htmlResponse', t('download.error.htmlResponse'));
      }
    } finally {
      await file.close();
    }
  }
  return size;
}

// 校验通过后把暂存文件搬到最终路径，返回最终文件字节数。
async function finalizeStaged({ staging, destination, expectedSize = 0, mimeType = '', control, strict = false }) {
  if (control?.signal?.aborted) throw codedError('cancelled', 'aborted');
  const size = await verifyStaged({ staging, expectedSize, mimeType, strict });
  if (control?.signal?.aborted) throw codedError('cancelled', 'aborted');
  await fs.rename(staging, destination);
  return size;
}

module.exports = { codedError, verifyStaged, finalizeStaged };
