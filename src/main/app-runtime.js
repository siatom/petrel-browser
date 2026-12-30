const path = require('node:path');
const fs = require('node:fs');

function initializeRuntime({ app, development, onSecondInstance }) {
  if (development) {
    const directory = path.join(app.getPath('appData'), app.getName() + '-dev');
    fs.mkdirSync(directory, { recursive: true });
    app.setPath('userData', directory);
    app.setPath('sessionData', directory);
  }
  if (!app.requestSingleInstanceLock()) {
    app.exit(0);
    return false;
  }
  app.on('second-instance', (_event, commandLine) => onSecondInstance(commandLine));
  if (development && process.send) {
    process.on('message', message => {
      if (message === 'petrel:quit') app.quit();
    });
    process.on('disconnect', () => app.quit());
  }
  return true;
}

module.exports = { initializeRuntime };
