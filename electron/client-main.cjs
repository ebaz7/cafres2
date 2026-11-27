const { app, BrowserWindow } = require('electron');
const path = require('path');

app.commandLine.appendSwitch('kiosk-printing');
app.commandLine.appendSwitch('disable-print-preview');

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'سامانه آرکا — نسخه کلاینت شبکه',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'dist', 'arka_logo.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.cjs'),
      additionalArguments: ['--arka-mode=client'],
    },
  });

  win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), {
    query: { mode: 'client' },
  });
  win.maximize();
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
