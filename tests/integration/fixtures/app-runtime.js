const path = require('node:path');
const fs = require('node:fs');
const { app, session } = require('electron');
const { initializeRuntime } = require('../../../src/main/app-runtime');

const directory = process.argv[2];
const development = process.argv[3] === 'development';
app.setName('Petrel');
app.setPath('appData', directory);
const production = path.join(directory, 'Petrel');
fs.mkdirSync(production, { recursive: true });
app.setPath('userData', production);
app.setPath('sessionData', production);

const primary = initializeRuntime({
  app,
  development,
  onSecondInstance: commandLine => process.send({ type: 'second-instance', commandLine }),
});
if (!development) process.on('message', message => {
  if (message === 'petrel:quit') app.quit();
});
if (primary) app.whenReady().then(async () => {
  const profile = session.fromPartition('persist:petrel');
  await profile.cookies.set({ url: 'https://petrel.test', name: 'runtime', value: 'ready' });
  await profile.cookies.flushStore();
  process.send({
    type: 'ready',
    userData: app.getPath('userData'),
    sessionData: app.getPath('sessionData'),
    storage: profile.getStoragePath(),
  });
}).catch(error => {
  console.error(error);
  app.exit(1);
});
