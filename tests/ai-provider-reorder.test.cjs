'use strict';

// 模型提供商拖动排序纯函数单测（src/main/ai.js reorderProvidersById）：
// 1) 合法排列：按 ids 重排、不修改入参、保留对象引用；
// 2) 空列表：[] 对 [] 合法；
// 3) 非法输入：非数组、长度不符、重复 id、非字符串 id → invalidProviderAction；
// 4) 未知 id → providerRemoved，且不会产生部分排序。

const assert = require('node:assert');
const { reorderProvidersById } = require('../src/main/ai');
const { t } = require('../src/main/i18n');

const providers = [
  { id: 'a', name: 'A' },
  { id: 'b', name: 'B' },
  { id: 'c', name: 'C' },
];
const snapshot = providers.map(item => item.id);

// 1) 合法排列
const moved = reorderProvidersById(providers, ['c', 'a', 'b']);
assert.deepStrictEqual(moved.map(item => item.id), ['c', 'a', 'b']);
assert.strictEqual(moved[0], providers[2], '应保留原对象引用');
assert.deepStrictEqual(providers.map(item => item.id), snapshot, '不应修改入参顺序');
assert.deepStrictEqual(reorderProvidersById(providers, ['a', 'b', 'c']).map(item => item.id), ['a', 'b', 'c'], '原顺序应合法');

// 2) 空列表
assert.deepStrictEqual(reorderProvidersById([], []), []);

// 3) 非法输入
const invalid = [
  undefined,
  null,
  'a,b,c',
  ['a', 'b'],
  ['a', 'b', 'c', 'd'],
  ['a', 'a', 'b'],
  ['a', 'b', 1],
  ['a', 'b', ''],
  ['a', 'b', null],
];
for (const ids of invalid) {
  assert.throws(
    () => reorderProvidersById(providers, ids),
    error => error instanceof Error && error.message === t('ai.error.invalidProviderAction'),
    `应拒绝非法 ids: ${JSON.stringify(ids)}`
  );
}

// 4) 未知 id
assert.throws(
  () => reorderProvidersById(providers, ['a', 'x', 'c']),
  error => error instanceof Error && error.message === t('ai.error.providerRemoved')
);

console.log('ai-provider-reorder: ok');
