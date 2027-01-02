'use strict';

// 外部下载引擎的命令归一化 / 解析 / 生效命令计算（叶子模块，不依赖其它引擎模块）。
const path = require('node:path');
const { statSync } = require('node:fs');

function isWindows(platform = process.platform) {
  return platform === 'win32';
}

// 去掉首尾空白与包裹引号（用户在设置页粘贴带引号的路径很常见）。
function normalizeCommand(value) {
  return typeof value === 'string' ? value.trim().replace(/^"(.*)"$/, '$1') : '';
}

// 解析命令到实际文件：含路径分隔符按绝对/相对路径判断；否则按 PATH × PATHEXT 探测。
function resolveCommand(command, { platform = process.platform, env = process.env } = {}) {
  if (!command) return '';
  if (command.includes('/') || command.includes('\\')) {
    const resolved = path.resolve(command);
    try {
      return statSync(resolved).isFile() ? resolved : '';
    } catch {
      return '';
    }
  }
  const extensions = isWindows(platform)
    ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map(item => item.toLowerCase())
    : [''];
  for (const entry of (env.PATH || '').split(path.delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, command + extension);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return '';
}

// 优先级：自定义路径 > 环境变量 > 默认命令名（与既有 aria2Command() 行为一致）。
function effectiveCommand({ custom = '', envVar = '', defaultCommand = '' } = {}, env = process.env) {
  const customPath = normalizeCommand(custom);
  if (customPath) return customPath;
  const fromEnv = normalizeCommand(env && envVar ? env[envVar] : '');
  if (fromEnv) return fromEnv;
  return defaultCommand;
}

module.exports = { isWindows, normalizeCommand, resolveCommand, effectiveCommand };
