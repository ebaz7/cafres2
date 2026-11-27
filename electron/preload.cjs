const { contextBridge } = require('electron');

const modeArg = process.argv.find((a) => a.startsWith('--arka-mode='));
const mode = modeArg ? modeArg.split('=')[1] : (process.env.ARKA_DESKTOP_MODE || 'client');

contextBridge.exposeInMainWorld('arkaDesktop', {
  engine: 'electron',
  mode: mode === 'server' ? 'server' : 'client',
});
