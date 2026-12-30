import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

const targets = {
  win: ['--win', 'nsis', '--x64'],
  mac: ['--mac', 'dmg', '--x64', '--arm64'],
  linux: ['--linux', 'AppImage', 'deb', '--' + (process.arch === 'arm64' ? 'arm64' : 'x64')],
};

const platformAliases = {
  win32: 'win',
  darwin: 'mac',
  linux: 'linux',
};

const requested = process.argv[2];
const platform = requested ?? platformAliases[process.platform];

if (!platform || !targets[platform]) {
  console.error(`不支持的打包平台：${requested ?? process.platform}`);
  process.exit(1);
}

const root = path.resolve(import.meta.dirname, '..');
const builderCli = path.join(root, 'node_modules', 'electron-builder', 'cli.js');

const result = spawnSync(
  process.execPath,
  [builderCli, ...targets[platform], '--publish', 'never'],
  { cwd: root, stdio: 'inherit' },
);

process.exit(result.status ?? 1);
