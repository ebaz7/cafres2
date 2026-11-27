const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execSync } = require('child_process');

app.commandLine.appendSwitch('kiosk-printing');
app.commandLine.appendSwitch('disable-print-preview');

let serverProcess = null;
let pgCtlPath = null;
let pgDataDir = null;

function resolveServerPaths() {
  const resourcesRoot = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '..');
  const appRoot = path.resolve(__dirname, '..');
  const localAppData = process.env.LOCALAPPDATA || path.join(app.getPath('userData'));
  const dataDir = path.join(localAppData, 'ArkaSystemServer');
  fs.mkdirSync(dataDir, { recursive: true });

  const serverScript = fs.existsSync(path.join(resourcesRoot, 'server.cjs'))
    ? path.join(resourcesRoot, 'server.cjs')
    : path.join(appRoot, 'server.cjs');

  const setupPgScript = fs.existsSync(path.join(resourcesRoot, 'windows-installer', 'setup-postgres.ps1'))
    ? path.join(resourcesRoot, 'windows-installer', 'setup-postgres.ps1')
    : path.join(appRoot, 'windows-installer', 'setup-postgres.ps1');

  const distIndex = fs.existsSync(path.join(resourcesRoot, 'app.asar', 'dist', 'index.html'))
    ? path.join(resourcesRoot, 'app.asar', 'dist', 'index.html')
    : path.join(appRoot, 'dist', 'index.html');

  return { resourcesRoot, appRoot, dataDir, serverScript, setupPgScript, distIndex };
}

function ensurePostgresStarted(resourcesRoot, dataDir, setupPgScript) {
  pgDataDir = path.join(dataDir, 'pgdata');
  const candidates = [
    path.join(resourcesRoot, 'postgresql', 'bin', 'pg_ctl.exe'),
    path.join(dataDir, 'postgresql', 'bin', 'pg_ctl.exe'),
    'C:\\Program Files\\PostgreSQL\\17\\bin\\pg_ctl.exe',
    'C:\\Program Files\\PostgreSQL\\16\\bin\\pg_ctl.exe',
    'C:\\Program Files\\PostgreSQL\\15\\bin\\pg_ctl.exe',
  ];

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      pgCtlPath = c;
      break;
    }
  }

  if (process.platform === 'win32' && fs.existsSync(setupPgScript)) {
    try {
      execSync(
        `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${setupPgScript}" -AppDir "${resourcesRoot}" -DataDir "${dataDir}" -Silent`,
        { stdio: 'ignore', timeout: 180000, windowsHide: true }
      );
      for (const c of candidates) {
        if (fs.existsSync(c)) {
          pgCtlPath = c;
          break;
        }
      }
    } catch (err) {
      console.warn('[Electron-Server] setup-postgres notice:', err.message);
    }
  }
}

function startCentralServer(paths) {
  const portFile = path.join(paths.dataDir, 'server_port.conf');
  let port = 4040;
  try {
    if (fs.existsSync(portFile)) {
      const p = parseInt(fs.readFileSync(portFile, 'utf8').trim(), 10);
      if (p >= 80 && p <= 65535) port = p;
    }
  } catch {}

  const nodeModulesCand = [
    path.join(paths.resourcesRoot, 'node_modules'),
    path.join(paths.appRoot, 'node_modules'),
  ].filter((p) => fs.existsSync(p));

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    PORT: String(port),
    ARKA_DATA_DIR: paths.dataDir,
    ARKA_DIST_DIR: path.join(paths.appRoot, 'dist'),
    DATABASE_URL: process.env.DATABASE_URL || 'postgres://postgres@127.0.0.1:5432/arka_pos',
    NODE_PATH: nodeModulesCand.join(path.delimiter),
  };

  serverProcess = spawn(process.execPath, [paths.serverScript], {
    env,
    stdio: 'ignore',
    windowsHide: true,
  });

  return port;
}

function waitForServer(port, timeoutMs = 8000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/db/version`, (res) => {
        res.resume();
        resolve(true);
      });
      req.on('error', () => {
        if (Date.now() - start >= timeoutMs) {
          resolve(false);
        } else {
          setTimeout(check, 250);
        }
      });
      req.end();
    };
    check();
  });
}

function createWindow(port, distIndex) {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'سامانه آرکا — سرور مرکزی و PostgreSQL',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'dist', 'arka_logo.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.cjs'),
      additionalArguments: ['--arka-mode=server'],
    },
  });

  win.loadURL(`http://127.0.0.1:${port}/?mode=server`).catch(() => {
    win.loadFile(distIndex, { query: { mode: 'server' } });
  });
  win.maximize();
}

app.whenReady().then(async () => {
  const paths = resolveServerPaths();
  ensurePostgresStarted(paths.resourcesRoot, paths.dataDir, paths.setupPgScript);
  const port = startCentralServer(paths);
  await waitForServer(port);
  createWindow(port, paths.distIndex);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(port, paths.distIndex);
    }
  });
});

app.on('before-quit', () => {
  try {
    if (serverProcess && !serverProcess.killed) {
      serverProcess.kill('SIGTERM');
    }
  } catch {}
  try {
    if (process.platform === 'win32' && pgCtlPath && pgDataDir && fs.existsSync(pgCtlPath)) {
      execSync(`"${pgCtlPath}" -D "${pgDataDir}" stop -m fast`, { stdio: 'ignore', windowsHide: true });
    }
  } catch {}
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
