const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { openPasswords } = require('../../src/main/passwords');
const { app, session, safeStorage } = require('electron');
const { openHistory } = require('../../src/main/history');
const { clearBrowsingData } = require('../../src/main/browsing-data');

async function test() {
  await app.whenReady();
  const profile = session.fromPartition('test-browsing-data');
  const history = openHistory(':memory:');
  const url = 'https://example.org/';
  const visit = history.visit(url, Date.now());
  const closed = [url];
  const downloads = new Map([[1, { row: { state: 'active' } }], [2, { row: { state: 'completed' } }]]);
  const clear = selection => clearBrowsingData(selection, profile, history, downloads, closed, null, 0, null);
  await profile.cookies.set({ url, name: 'test', value: '1' });
  await assert.rejects(clear([]), TypeError);
  await assert.rejects(clear(['history', 'unknown']), TypeError);
  await clear(['cache']);
  assert.equal(history.url(visit), url);
  assert.equal((await profile.cookies.get({ url })).length, 1);
  await clear(['sites']);
  assert.equal((await profile.cookies.get({ url })).length, 0);
  assert.equal(history.url(visit), url);
  await clear(['history']);
  assert.equal(history.list('', 0).rows.length, 0);
  assert.equal(closed.length, 0);
  assert.equal(downloads.size, 2);
  await clear(['downloads']);
  assert.deepEqual([...downloads.keys()], [1]);
  const origin = 'https://one.example.org';
  const other = 'https://two.example.org';
  const clearSite = selection => clearBrowsingData(selection, profile, history, downloads, closed, origin, 0, null);
  const first = history.visit(origin + '/a?q=1', 1);
  const second = history.visit(other + '/b', 2);
  closed.push({ url: origin + '/a' }, { url: other + '/b' });
  for (const site of [origin, other, 'https://example.net']) {
    await profile.cookies.set({ url: site, name: 'token', value: '1' });
  }
  await assert.rejects(clearSite(['downloads']), TypeError);
  await clearSite(['history', 'cache']);
  assert.equal(history.url(first), undefined);
  assert.equal(history.url(second), other + '/b');
  assert.deepEqual(closed, [{ url: other + '/b' }]);
  assert.equal((await profile.cookies.get({ url: origin })).length, 1);
  await profile.cookies.set({ url: origin, path: '/account', name: 'session', value: '2', httpOnly: true });
  await clearSite(['sites']);
  assert.equal((await profile.cookies.get({ url: origin + '/account' })).length, 0);
  assert.equal((await profile.cookies.get({ url: origin })).length, 0);
  assert.equal((await profile.cookies.get({ url: 'https://example.net' })).length, 1);
  assert.equal((await profile.cookies.get({ url: other })).length, 1);
  const recent = history.visit(origin + '/recent', Date.now());
  const old = history.visit(origin + '/old', 1);
  downloads.set(3, { row: { state: 'completed', startedAt: Date.now() } });
  downloads.set(4, { row: { state: 'completed', startedAt: 1 } });
  const ranged = keys => clearBrowsingData(keys, profile, history, downloads, closed, null, 60, null);
  await assert.rejects(ranged(['sites']), TypeError);
  await assert.rejects(ranged(['cache']), TypeError);
  await ranged(['history', 'downloads']);
  assert.equal(history.url(recent), undefined);
  assert.equal(history.url(old), origin + '/old');
  assert.deepEqual([...downloads.keys()], [1, 4]);
  history.close();

  const dir = await fs.mkdtemp(path.join(app.getPath('temp'), 'petrel-passwords-'));
  const file = path.join(dir, 'test.bin');
  try {
    const legacy = { id: 'old', origin, username: 'legacy', password: 'test' };
    await fs.writeFile(file, await safeStorage.encryptStringAsync(JSON.stringify([legacy])));
    const passwords = await openPasswords(file);
    await passwords.save({ origin, username: 'new', password: 'test' });
    await passwords.save({ origin: other, username: 'other', password: 'test' });
    const erase = (site, minutes) => clearBrowsingData(['passwords'], profile, null, downloads, closed, site, minutes, passwords);
    await erase(origin, 60);
    assert.deepEqual(passwords.list().map(row => row.username), ['other', 'legacy']);
    await erase(origin, 0);
    assert.deepEqual((await openPasswords(file)).list().map(row => row.username), ['other']);
    await erase(null, 0);
    assert.deepEqual((await openPasswords(file)).list(), []);
  } finally {
    await fs.rm(file, { force: true });
    await fs.rmdir(dir);
  }
}

test().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
