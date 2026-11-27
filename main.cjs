const fs = require('fs');
const path = require('path');

let mode = process.env.ARKA_DESKTOP_MODE || '';
if (!mode) {
  try {
    const modeFile = path.join(__dirname, 'electron', 'build-mode.json');
    if (fs.existsSync(modeFile)) {
      const parsed = JSON.parse(fs.readFileSync(modeFile, 'utf8'));
      if (parsed && parsed.mode) mode = parsed.mode;
    }
  } catch {}
}

if (mode === 'server') {
  require('./electron/server-main.cjs');
} else {
  require('./electron/client-main.cjs');
}
