const assert = require('node:assert/strict');
const { address } = require('../../src/main/address');
const { matchAddressSuggestions } = require('../../src/main/address-suggestions');

const query = '空气质量 & PM2.5 #1 + ?';
for (const [engine, host] of Object.entries({
  Google: 'www.google.com', Bing: 'www.bing.com', ChatGPT: 'chatgpt.com', DeepSeek: 'chat.deepseek.com',
})) {
  const url = new URL(address(query, engine));
  assert.equal(url.hostname, host);
  assert.equal(url.searchParams.get('q'), query);
}
assert.equal(address(query, '豆包'), 'https://www.doubao.com/chat/');
assert.equal(address('   ', 'ChatGPT'), null);
assert.equal(address('example.com', 'Bing'), 'https://example.com/');
for (const engine of ['ChatGPT', 'DeepSeek', '豆包']) {
  assert.equal(address('https://www.google.com/', engine), 'https://www.google.com/');
  assert.equal(address('example.com', engine), 'https://example.com/');
}
assert.equal(address('localhost:3000', 'Google'), 'http://localhost:3000/');
assert.equal(address('petrel://history', 'Bing'), 'petrel://history');
assert.equal(address(query, 'unknown'), address(query, 'Google'));
const rows = matchAddressSuggestions({
  query, history: null, bookmarks: [], internalPages: new Map(), resolveAddress: input => address(input, 'Bing'),
});
assert.equal(rows[0].url, address(query, 'Bing'));
