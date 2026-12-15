const {app, BrowserWindow, shell, dialog, safeStorage} = require('electron'), path = require('path'), fs = require('fs');
const {startServer} = require('./server');
function findRoot() {   // walk up from where the app lives until we find the gallery folder (the one with START HERE.html)
  for (let d of [process.env.GALLERY_ROOT, process.env.PORTABLE_EXECUTABLE_DIR, path.dirname(process.execPath), __dirname].filter(Boolean)) {
    for (let i = 0; i < 8; i++) { if (fs.existsSync(path.join(d, 'START HERE.html'))) return d; const p = path.dirname(d); if (p === d) break; d = p; }
  } return null;
}
app.whenReady().then(async () => {
  const root = findRoot();
  if (!root) { dialog.showErrorBox('Family Gallery', 'Could not find "START HERE.html". Keep this app inside the gallery folder, for example in tools\\gallery-app.'); return app.quit(); }
  const enc = () => { try { return safeStorage.isEncryptionAvailable(); } catch (e) { return false; } };
  const {port} = await startServer({root, settingsDir: app.getPath('userData'),       // the Immich key stays on this computer, never on the drive
    encrypt: enc() ? s => safeStorage.encryptString(s).toString('base64') : null,
    decrypt: enc() ? s => safeStorage.decryptString(Buffer.from(s, 'base64')) : null,
    onUpdateInstall: () => app.quit()}), home = `http://127.0.0.1:${port}`;
  const w = new BrowserWindow({width: 1400, height: 900, backgroundColor: '#1c1e22', autoHideMenuBar: true, title: 'Family Gallery', show: false, fullscreenable: true});
  w.once('ready-to-show', () => { w.maximize(); w.show(); });          // open filling the screen
  w.webContents.on('before-input-event', (e, input) => {              // F11 = full screen, like a browser
    if (input.type === 'keyDown' && input.key === 'F11') { e.preventDefault(); w.setFullScreen(!w.isFullScreen()); }
    if (input.type === 'keyDown' && input.control && input.shift && input.key.toLowerCase() === 'r') { e.preventDefault(); openRefresh(); }   // Ctrl+Shift+R
  });
  const dataJs = path.join(root, 'gallery', 'data.js'), mtime = () => { try { return fs.statSync(dataJs).mtimeMs; } catch (e) { return 0; } };
  const refreshOpts = {width: 920, height: 800, backgroundColor: '#1c1e22', autoHideMenuBar: true, title: 'Refresh from Immich'};
  let rw = null;
  function openRefresh() {          // Refresh from Immich window; the gallery reloads when it closes after a refresh
    if (rw && !rw.isDestroyed()) return rw.focus();
    const t0 = mtime(); rw = new BrowserWindow(Object.assign({parent: w}, refreshOpts));
    rw.loadURL(home + '/refresh'); rw.on('closed', () => { rw = null; if (mtime() !== t0) w.webContents.reload(); });
  }
  w.loadURL(home + '/');
  w.webContents.setWindowOpenHandler(({url}) => { if (url.startsWith(home + '/refresh')) { openRefresh(); return {action: 'deny'}; } if (url.startsWith(home + '/queue')) return {action: 'allow', overrideBrowserWindowOptions: {width: 1060, height: 860, backgroundColor: '#1c1e22', autoHideMenuBar: true, title: 'Video jobs'}}; if (url.startsWith(home)) return {action: 'allow'}; shell.openExternal(url); return {action: 'deny'}; });
});
app.on('window-all-closed', () => app.quit());
