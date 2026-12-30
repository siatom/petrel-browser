const assert = require('node:assert/strict');
const { app, session } = require('electron');
const { createPrivateSessions } = require('../../src/main/private-sessions');

app.whenReady().then(async () => {
  const sessions = createPrivateSessions(() => null);
  const first = sessions.acquire();
  const url = 'https://private.example/';
  assert.equal(first.isPersistent(), false);
  await first.cookies.set({ url, name: 'test', value: 'private' });
  assert.equal((await session.defaultSession.cookies.get({ url })).length, 0);
  assert.equal(sessions.acquire(), first);
  await sessions.release();
  assert.equal((await first.cookies.get({ url })).length, 1);
  const cleanup = sessions.release();
  const next = sessions.acquire();
  assert.notEqual(next, first);
  assert.equal((await next.cookies.get({ url })).length, 0);
  await cleanup;
  assert.equal((await first.cookies.get({ url })).length, 0);
  await sessions.release();
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
