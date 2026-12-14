const {app, BrowserWindow, shell, dialog} = require('electron'), path = require('path'), fs = require('fs');
const {startServer} = require('./server');
function findRoot() {   // walk up from where the app lives until we find the gallery folder (the one with START HERE.html)
  for (let d of [process.env.GALLERY_ROOT, process.env.PORTABLE_EXECUTABLE_DIR, path.dirname(process.execPath), __dirname].filter(Boolean)) {
    for (let i = 0; i < 8; i++) { if (fs.existsSync(path.join(d, 'START HERE.html'))) return d; const p = path.dirname(d); if (p === d) break; d = p; }
  } return null;
}
app.whenReady().then(async () => {
  const root = findRoot();
  if (!root) { dialog.showErrorBox('Family Gallery', 'Could not find "START HERE.html". Keep this app inside the gallery folder, for example in tools\\gallery-app.'); return app.quit(); }
  const {port} = await startServer({root}), home = `http://127.0.0.1:${port}`;
  const w = new BrowserWindow({width: 1400, height: 900, backgroundColor: '#1c1e22', autoHideMenuBar: true, title: 'Family Gallery', show: false, fullscreenable: true});
  w.once('ready-to-show', () => { w.maximize(); w.show(); });          // open filling the screen
  w.webContents.on('before-input-event', (e, input) => {              // F11 = full screen, like a browser
    if (input.type === 'keyDown' && input.key === 'F11') { e.preventDefault(); w.setFullScreen(!w.isFullScreen()); }
  });
  w.loadURL(home + '/');
  w.webContents.setWindowOpenHandler(({url}) => { if (url.startsWith(home)) return {action: 'allow'}; shell.openExternal(url); return {action: 'deny'}; });
});
app.on('window-all-closed', () => app.quit());
