#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const TARGET_DIR = path.join(ROOT, 'build-resources', 'postgresql');
const PG_ZIP_URL =
  process.env.ARKA_PG_WIN_ZIP_URL ||
  'https://get.enterprisedb.com/postgresql/postgresql-16.6-1-windows-x64-binaries.zip';

if (fs.existsSync(path.join(TARGET_DIR, 'bin', 'pg_ctl.exe'))) {
  console.log('[✔] Embedded Windows PostgreSQL binaries already staged at build-resources/postgresql/');
  process.exit(0);
}

fs.mkdirSync(path.join(ROOT, 'build-resources'), { recursive: true });
const tmpZip = path.join(ROOT, 'build-resources', 'pg-win-x64.zip');
const tmpExtract = path.join(ROOT, 'build-resources', '_pg_extract');

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const req = https.get(url, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        fs.unlinkSync(dest);
        download(res.headers.location, dest).then(resolve).catch(reject);
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP ${res.statusCode} downloading PostgreSQL binaries`));
        return;
      }
      res.pipe(file);
      file.on('finish', () => {
        file.close(() => resolve());
      });
    });
    req.on('error', (err) => {
      try { fs.unlinkSync(dest); } catch {}
      reject(err);
    });
  });
}

(async () => {
  try {
    console.log(`[i] Downloading official Windows x64 PostgreSQL binaries from:\n    ${PG_ZIP_URL}`);
    await download(PG_ZIP_URL, tmpZip);

    console.log('[i] Extracting compact PostgreSQL runtime (bin/, lib/, share/)...');
    fs.rmSync(tmpExtract, { recursive: true, force: true });
    fs.mkdirSync(tmpExtract, { recursive: true });

    if (process.platform === 'win32') {
      execSync(
        `powershell -NoProfile -Command "Expand-Archive -Path '${tmpZip}' -DestinationPath '${tmpExtract}' -Force"`,
        { stdio: 'inherit' }
      );
    } else {
      execSync(`python3 -c "import zipfile; zipfile.ZipFile('${tmpZip}').extractall('${tmpExtract}')"`, {
        stdio: 'inherit',
      });
    }

    const pgsqlRoot = path.join(tmpExtract, 'pgsql');
    if (!fs.existsSync(path.join(pgsqlRoot, 'bin', 'pg_ctl.exe'))) {
      throw new Error('pg_ctl.exe not found inside downloaded archive.');
    }

    fs.rmSync(TARGET_DIR, { recursive: true, force: true });
    fs.mkdirSync(TARGET_DIR, { recursive: true });

    // Keep only essential PostgreSQL server runtime folders (~compact footprint, excludes pgAdmin/docs/include)
    for (const sub of ['bin', 'lib', 'share']) {
      const srcSub = path.join(pgsqlRoot, sub);
      if (fs.existsSync(srcSub)) {
        fs.cpSync(srcSub, path.join(TARGET_DIR, sub), { recursive: true });
      }
    }

    fs.rmSync(tmpZip, { force: true });
    fs.rmSync(tmpExtract, { recursive: true, force: true });
    console.log('[✔] Compact Windows PostgreSQL server staged at: build-resources/postgresql/');
  } catch (err) {
    console.error('[-] Failed to stage Windows PostgreSQL binaries:', err.message);
    process.exit(1);
  }
})();
