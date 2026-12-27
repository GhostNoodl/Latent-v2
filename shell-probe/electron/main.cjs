const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.whenReady().then(() => {
  const w = new BrowserWindow({ width: 1500, height: 980, webPreferences: { sandbox: true, contextIsolation: true } });
  w.loadFile(path.join(__dirname, '..', 'dist-probe', 'index.html'));
});
