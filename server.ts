import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import https from 'https';
import { fileURLToPath } from 'url';
import { asc, eq } from 'drizzle-orm';
import {
  normalizePinServer,
  requireAuth,
  signSessionToken,
  verifyNormalizedPin,
  type AuthRequest,
  type StaffSessionUser,
} from './src/middleware/auth.ts';
import { db } from './src/db/index.ts';
import { appUsers, settings } from './src/db/schema.ts';
import {
  ensurePostgresFiscalSchema,
  exportFullDatabaseFromPg,
  getDbMeta,
  rawResetDatabaseInPg,
  syncDatabaseIntoPg,
  updateAutoBackupStatusInPg,
  updateServerLicenseInSettings,
} from './src/db/repository.ts';
import {
  exportPostgresSqlDumpFromPg,
  parsePostgresSqlDumpToDataObject,
  type PostgresBackupBundle,
} from './src/db/pgBackup.ts';
import {
  decodeArkaBackupArchive,
  encodeArkaBackupArchive,
  getArchiveCounts,
  isArkaBackupArchiveBuffer,
} from './src/db/compactArchive.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MASTER_SECRET_SALT = 'ARKA_POS_OFFLINE_SECRET_SALT_2026_x987654321_REST_SYS';
const MASTER_EMERGENCY_KEY = 'ARKA-9999-MASTER-OVERRIDE-KEY';

function sanitizePersianTextServer(val: any): string {
  if (val === undefined || val === null) return '';
  return String(val)
    .replace(/بانک\s*[\ufffd\?]*\s*م[سس]کن/g, 'بانک مسکن')
    .replace(/بانک\s*[\ufffd\?]*\s*ملت/g, 'بانک ملت')
    .replace(/بانک\s*[\ufffd\?]*\s*صادرات/g, 'بانک صادرات')
    .replace(/بانک\s*[\ufffd\?]*\s*ملی/g, 'بانک ملی')
    .replace(/ورود[\ufffd\?\s]+بار\s*سلف\s*سرو[ی]?[\ufffd\?]*س?/g, 'ورودی بار سلف سرویس')
    .replace(/نو[\ufffd\?]+ابه/g, 'نوشابه')
    .replace(/امیر\s*حسی[\ufffd\?]*(?=\s|$)/g, 'امیر حسین')
    .replace(/مدیر\s*[\ufffd\?]+\s*ل/g, 'مدیر کل')
    .replace(/مدیر\s*ل(?=\s|$)/g, 'مدیر کل')
    .replace(/ورود[\ufffd\?]+/g, 'ورودی')
    .replace(/سیست[\ufffd\?]+/g, 'سیستم')
    .replace(/تول[\ufffd\?]+د/g, 'تولید')
    .replace(/سرو[\ufffd\?]+س/g, 'سرویس')
    .replace(/آشپزخان[\ufffd\?]+/g, 'آشپزخانه')
    .replace(/[\ufffd]+/g, '')
    .trim();
}

let isAutoBackupRunning = false;

let cachedTsBuildId = '';
let cachedTsBuildIdAt = 0;
function getDistBuildIdNode(): string {
  const now = Date.now();
  if (cachedTsBuildId && now - cachedTsBuildIdAt < 3000) return cachedTsBuildId;
  cachedTsBuildIdAt = now;
  try {
    const idxPath = path.resolve(__dirname, 'dist', 'index.html');
    if (fs.existsSync(idxPath)) {
      const stat = fs.statSync(idxPath);
      const html = fs.readFileSync(idxPath, 'utf8');
      const m = html.match(/index-[A-Za-z0-9_-]+\.js/);
      cachedTsBuildId = m ? `${m[0]}_${Math.round(stat.mtimeMs)}` : `dist_${Math.round(stat.mtimeMs)}`;
      return cachedTsBuildId;
    }
  } catch {}
  return cachedTsBuildId || 'dev';
}

function fnvFallbackHexNode(str: string): string {
  let hash1 = 2166136261;
  let hash2 = 30503041;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash1 ^= char;
    hash1 = Math.imul(hash1, 16777619);
    hash2 ^= char;
    hash2 = Math.imul(hash2, 16777619);
  }
  const h1Hex = (hash1 >>> 0).toString(16).padStart(8, '0');
  const h2Hex = (hash2 >>> 0).toString(16).padStart(8, '0');
  return h1Hex + h2Hex + h1Hex + h2Hex;
}

function isKeyValidForCodeNode(userKey: string, sysCode: string): { valid: boolean; isEmergency: boolean } {
  if (!userKey || !sysCode) return { valid: false, isEmergency: false };
  const cleanKey = String(userKey).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const cleanEmergency = MASTER_EMERGENCY_KEY.replace(/[^A-Z0-9]/g, '');
  if (cleanKey === cleanEmergency) {
    return { valid: true, isEmergency: true };
  }
  const cleanCode = String(sysCode).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const combined = `${cleanCode}_${MASTER_SECRET_SALT}`;
  const shaHash = crypto.createHash('sha256').update(combined, 'utf8').digest('hex').substring(0, 16).toUpperCase();
  const fnvHash = fnvFallbackHexNode(combined).substring(0, 16).toUpperCase();
  if (cleanKey === shaHash || cleanKey === fnvHash) {
    return { valid: true, isEmergency: false };
  }
  return { valid: false, isEmergency: false };
}

function buildPostgresBotCaption(
  restaurantName: string,
  counts: PostgresBackupBundle['counts'],
  rev: number,
  triggerLabel: string
): string {
  const nowStr = new Date().toLocaleString('fa-IR');
  return (
    `🐘 فایل پشتیبان جامع PostgreSQL آرکا سیستم\n` +
    `🏢 نام مجموعه: ${restaurantName || 'آرکا'}\n` +
    `⏰ زمان بکاپ: ${nowStr}\n` +
    `🔔 نوع ارسال: ${triggerLabel}\n` +
    `🧾 فاکتورها: ${counts.orders} | 📒 اسناد حسابداری: ${counts.journalVouchers}\n` +
    `📦 تراکنش انبار: ${counts.inventoryTransactions} | 🧮 بستن صندوق: ${counts.cashClosures}\n` +
    `🍽️ اقلام منو: ${counts.menuItems} | 🏦 بانک‌ها: ${counts.bankAccounts} | 👤 کاربران: ${counts.appUsers}\n` +
    `🔖 نسخه دیتابیس PostgreSQL: v${rev}`
  );
}

function sendBotMessageNode(
  token: string,
  chatId: string,
  caption: string,
  fileName: string,
  fileContent: string | Buffer,
  platform: 'bale' | 'telegram',
  contentType: string = 'application/octet-stream'
): Promise<{ ok: boolean; error?: string }> {
  const host = platform === 'bale' ? 'tapi.bale.ai' : 'api.telegram.org';
  const safeFileName =
    path.basename(String(fileName || 'arka_backup.arkabak')).replace(/[^a-zA-Z0-9._-]/g, '_') || 'arka_backup.arkabak';

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: { ok: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    let bodyHead = '';
    bodyHead += `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n`;
    bodyHead += `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption}\r\n`;
    bodyHead += `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${safeFileName}"\r\nContent-Type: ${contentType}\r\n\r\n`;

    const bodyTail = `\r\n--${boundary}--\r\n`;
    const fileBuf = Buffer.isBuffer(fileContent) ? fileContent : Buffer.from(fileContent, 'utf8');
    const contentLength = Buffer.byteLength(bodyHead) + fileBuf.length + Buffer.byteLength(bodyTail);

    const req = https.request(
      {
        hostname: host,
        port: 443,
        path: `/bot${encodeURIComponent(token)}/sendDocument`,
        method: 'POST',
        timeout: 25000,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': contentLength,
        },
      },
      (res) => {
        let resData = '';
        res.on('data', (chunk) => {
          resData += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(resData || '{}');
            if (parsed.ok) {
              finish({ ok: true });
            } else {
              let errText = parsed.description || `کد ${res.statusCode}`;
              if (errText.includes('chat not found') || errText.includes('blocked') || errText.includes('deactivated')) {
                errText = `کاربر/ادمین با شناسه چت (${chatId}) هنوز ربات را استارت نکرده است.`;
              }
              finish({ ok: false, error: errText });
            }
          } catch {
            finish({ ok: false, error: `پاسخ نامعتبر از سرور (کد ${res.statusCode})` });
          }
        });
      }
    );

    req.setTimeout(25000, () => {
      req.destroy(new Error('اتصال به سرور پیام‌رسان بیش از حد طول کشید (Timeout)'));
    });

    req.on('error', (e) => {
      finish({ ok: false, error: `خطای شبکه‌ای: ${e.message}` });
    });

    req.write(bodyHead);
    req.write(fileBuf);
    req.write(bodyTail);
    req.end();
  });
}

function getOrCreateServerLicense(dataDir: string) {
  const licenseFile = path.join(dataDir, 'server_license.json');
  let record: any = null;
  if (fs.existsSync(licenseFile)) {
    try {
      record = JSON.parse(fs.readFileSync(licenseFile, 'utf8'));
    } catch {
      record = null;
    }
  }

  if (record && record.systemCode) {
    if (record.licenseKey) {
      const check = isKeyValidForCodeNode(record.licenseKey, record.systemCode);
      record.isActivated = check.valid;
      record.isEmergencyOverride = check.isEmergency;
    } else {
      record.isActivated = false;
    }
    return record;
  }

  const cpuModel = (os.cpus() && os.cpus()[0] && os.cpus()[0].model) || 'CPU';
  const rawHw = `ARKA_CENTRAL_SRV_${os.hostname()}_${os.platform()}_${os.arch()}_${cpuModel}`;
  const hash = crypto.createHash('sha256').update(rawHw, 'utf8').digest('hex').toUpperCase();
  const systemCode = `ARKA-${hash.substring(0, 4)}-${hash.substring(4, 8)}-${hash.substring(8, 12)}`;

  const initialRecord = {
    systemCode,
    isActivated: false,
    licenseKey: '',
    activatedAt: null,
  };
  try {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(licenseFile, JSON.stringify(initialRecord, null, 2), 'utf8');
  } catch {
    // ignore in read-only environment
  }
  return initialRecord;
}

function writeServerSideCompactBackup(
  dataDir: string,
  archiveBuf: Buffer,
  reason: string = 'manual'
) {
  if (!Buffer.isBuffer(archiveBuf) || archiveBuf.length === 0) return;
  try {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const safeReason = String(reason || 'manual').replace(/[^a-zA-Z0-9_-]/g, '');
    const filename = `arka_backup_${stamp}_${safeReason}.arkabak`;

    const backupDir = path.join(dataDir, 'backups');
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, filename), archiveBuf);
    fs.writeFileSync(path.join(dataDir, 'latest_pg_backup.arkabak'), archiveBuf);
    try {
      const legacySqlPath = path.join(dataDir, 'latest_pg_backup.sql');
      if (fs.existsSync(legacySqlPath)) fs.unlinkSync(legacySqlPath);
    } catch {}

    const userHome = os.homedir();
    const docsDir =
      process.platform === 'win32'
        ? process.env.USERPROFILE
          ? path.join(process.env.USERPROFILE, 'Documents', 'Arka_POS_Backups')
          : path.join(userHome, 'Documents', 'Arka_POS_Backups')
        : path.join(userHome, 'Arka_POS_Backups');

    try {
      if (!fs.existsSync(docsDir)) fs.mkdirSync(docsDir, { recursive: true });
      if (fs.existsSync(docsDir)) {
        fs.writeFileSync(path.join(docsDir, filename), archiveBuf);
        const files = fs
          .readdirSync(docsDir)
          .filter((f) => f.startsWith('arka_backup_') && f.endsWith('.arkabak'))
          .sort();
        for (let i = 0; i < files.length - 30; i++) {
          try {
            fs.unlinkSync(path.join(docsDir, files[i]));
          } catch {}
        }
      }
    } catch {}

    const localFiles = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith('arka_backup_') && f.endsWith('.arkabak'))
      .sort();
    for (let i = 0; i < localFiles.length - 30; i++) {
      try {
        fs.unlinkSync(path.join(backupDir, localFiles[i]));
      } catch {}
    }
  } catch (err: any) {
    console.warn('Compact archival backup notice:', err?.message);
  }
}

function writeServerSidePostgresBackup(dataDir: string, sqlContent: string, reason: string = 'manual') {
  if (!sqlContent || typeof sqlContent !== 'string') return;
  try {
    const parsedData = parsePostgresSqlDumpToDataObject(sqlContent);
    const archiveBuf = encodeArkaBackupArchive(parsedData, 1, 0);
    writeServerSideCompactBackup(dataDir, archiveBuf, reason);
  } catch (err: any) {
    console.warn('PostgreSQL archival backup notice:', err?.message);
  }
}

function readAutoBackupLastSentMs(dataDir: string): number {
  try {
    const file = path.join(dataDir, 'auto_backup_state.json');
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const ms = Number(parsed?.lastSentMs) || 0;
      return Number.isFinite(ms) ? ms : 0;
    }
  } catch {}
  return 0;
}

function writeAutoBackupLastSentMs(dataDir: string, ms: number) {
  try {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'auto_backup_state.json'), JSON.stringify({ lastSentMs: ms }), 'utf8');
  } catch {}
}

let lastAutoBackupFailCooldownMs = 0;

/**
 * Autonomous server-side PostgreSQL auto-backup runner (hourly/interval archive + Bale/Telegram bot delivery).
 * Reads settings and all tables 100% directly from PostgreSQL and prevents duplicate sends across tabs.
 */
async function runScheduledPostgresAutoBackup(
  dataDir: string,
  forceIntervalBypass: boolean = false
): Promise<{ executed: boolean; reason?: string; messages?: string[] }> {
  if (isAutoBackupRunning) {
    return { executed: false, reason: 'already_running' };
  }
  isAutoBackupRunning = true;
  try {
    const exported = await exportFullDatabaseFromPg();
    const s = Array.isArray(exported.data?.settings) ? exported.data.settings[0] : null;
    if (!s || !s.autoBackupEnabled) {
      return { executed: false, reason: 'disabled' };
    }

    const intervalHours = Math.max(1, Number(s.autoBackupIntervalHours) || 1);
    const intervalMs = intervalHours * 3600 * 1000;
    const nowMs = Date.now();
    const lastSentMs = readAutoBackupLastSentMs(dataDir);

    if (!forceIntervalBypass) {
      if (lastSentMs > 0 && nowMs - lastSentMs < intervalMs - 60_000) {
        return { executed: false, reason: 'interval_not_elapsed' };
      }
      if (lastAutoBackupFailCooldownMs > 0 && nowMs - lastAutoBackupFailCooldownMs < 5 * 60 * 1000) {
        return { executed: false, reason: 'retry_cooldown' };
      }
    }

    const archiveBuf = encodeArkaBackupArchive(
      exported.data,
      exported.meta.rev,
      exported.meta.lastRawResetRev
    );
    const counts = getArchiveCounts(exported.data);
    writeServerSideCompactBackup(dataDir, archiveBuf, 'auto_interval');

    const pad = (n: number) => String(n).padStart(2, '0');
    const now = new Date();
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}`;
    const fileName = `arka_backup_${stamp}.arkabak`;
    const sizeText =
      archiveBuf.length >= 1024 * 1024
        ? `${(archiveBuf.length / (1024 * 1024)).toFixed(2)} MB`
        : `${Math.max(1, Math.round(archiveBuf.length / 1024))} KB`;
    const caption =
      buildPostgresBotCaption(
        s.restaurantName || 'آرکا',
        counts,
        exported.meta.rev,
        `ارسال خودکار فوق‌فشرده (${intervalHours} ساعته)`
      ) + `\n📦 حجم فایل فشرده: ${sizeText}`;

    const results: string[] = [];
    let anyBotSuccess = false;
    const hasBale = Boolean(s.baleBotToken?.trim() && s.baleChatId?.trim());
    const hasTelegram = Boolean(s.telegramBotToken?.trim() && s.telegramChatId?.trim());
    const tasks: Array<Promise<void>> = [];

    if (hasBale) {
      tasks.push(
        sendBotMessageNode(
          s.baleBotToken.trim(),
          s.baleChatId.trim(),
          caption,
          fileName,
          archiveBuf,
          'bale',
          'application/octet-stream'
        ).then((r) => {
          if (r.ok) anyBotSuccess = true;
          results.push(r.ok ? `✅ بکاپ فشرده (${sizeText}) به بله ارسال شد` : `⚠️ بله: ${r.error}`);
        })
      );
    }

    if (hasTelegram) {
      tasks.push(
        sendBotMessageNode(
          s.telegramBotToken.trim(),
          s.telegramChatId.trim(),
          caption,
          fileName,
          archiveBuf,
          'telegram',
          'application/octet-stream'
        ).then((r) => {
          if (r.ok) anyBotSuccess = true;
          results.push(r.ok ? `✅ بکاپ فشرده (${sizeText}) به تلگرام ارسال شد` : `⚠️ تلگرام: ${r.error}`);
        })
      );
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    } else {
      results.push(`💾 بکاپ خودکار فوق‌فشرده (${sizeText}) روی سرور ذخیره شد.`);
    }

    if (!hasBale && !hasTelegram) {
      writeAutoBackupLastSentMs(dataDir, nowMs);
      lastAutoBackupFailCooldownMs = 0;
    } else if (anyBotSuccess) {
      writeAutoBackupLastSentMs(dataDir, nowMs);
      lastAutoBackupFailCooldownMs = 0;
    } else {
      lastAutoBackupFailCooldownMs = nowMs;
    }

    await updateAutoBackupStatusInPg(results.join(' | '), now.toLocaleString('fa-IR'));
    return { executed: true, messages: results };
  } catch (err: any) {
    console.warn('Scheduled PostgreSQL auto-backup error:', err?.message);
    return { executed: false, reason: err?.message || 'error' };
  } finally {
    isAutoBackupRunning = false;
  }
}

function isAllowedOrigin(origin: string, reqHost?: string): boolean {
  try {
    const parsed = new URL(origin);
    if (reqHost && parsed.host === reqHost) return true;
    const h = parsed.hostname;
    if (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h.endsWith('.run.app') ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(h) ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(h)
    ) {
      return true;
    }
  } catch {}
  return false;
}

async function startServer() {
  await ensurePostgresFiscalSchema();
  const app = express();
  const dataDir = path.resolve(__dirname, 'data');

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const reqHost = req.headers['x-forwarded-host']?.toString() || req.headers.host;
    if (origin && isAllowedOrigin(origin, reqHost)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, DELETE');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Accept, Authorization, X-Requested-With, Access-Control-Request-Private-Network'
    );
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '50mb' }));

  app.get('/registerSW.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.send('// No-op\n');
  });
  app.get('/sw.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.send('// No-op\n');
  });
  app.get('/dev-sw.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.send('// No-op\n');
  });

  const toStaffSessionUser = (u: typeof appUsers.$inferSelect): StaffSessionUser => ({
    userId: u.id,
    username: u.username,
    fullName: sanitizePersianTextServer(u.fullName),
    roleLabel: sanitizePersianTextServer(u.roleLabel),
    isAdmin: Boolean(u.isAdmin),
    permissions: Array.isArray(u.permissions) ? u.permissions.map(String) : [],
  });

  // Classic Staff & Terminal Session Authentication (Zero Google Sign-In)
  app.get('/api/auth/bootstrap', async (_req, res) => {
    try {
      const [settingsRows, userRows] = await Promise.all([
        db.select().from(settings).orderBy(asc(settings.id)),
        db.select().from(appUsers).where(eq(appUsers.isActive, true)).orderBy(asc(appUsers.id)),
      ]);
      const s = settingsRows[0];
      const hasCustomUsers =
        userRows.length > 1 ||
        userRows.some((u) => !u.isDefaultSeed && normalizePinServer(u.pin) !== '1234' && normalizePinServer(u.pin) !== '');
      const hasCustomSettings = Boolean(
        s &&
          s.restaurantName &&
          !s.isDefaultSeed &&
          s.restaurantName.trim() !== 'رستوران و سلف سرویس آرکا'
      );
      const isSeedOnly = userRows.length === 0 || (!hasCustomUsers && !hasCustomSettings);

      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
      res.setHeader('CDN-Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      res.json({
        ok: true,
        restaurantName: sanitizePersianTextServer(s?.restaurantName) || 'سیستم رستورانی و حسابداری آرکا',
        requireLoginOnStart: userRows.length > 0 ? true : Boolean(s?.requireLoginOnStart),
        isSeedOnly,
        users: userRows.map((u) => {
          const cleanLen = normalizePinServer(u.pin).length;
          return {
            id: u.id,
            username: u.username,
            fullName: sanitizePersianTextServer(u.fullName),
            roleLabel: sanitizePersianTextServer(u.roleLabel),
            isAdmin: Boolean(u.isAdmin),
            pinLength: cleanLen > 0 ? cleanLen : 4,
          };
        }),
      });
    } catch (error) {
      console.error('Error in GET /api/auth/bootstrap:', error);
      res.status(500).json({ ok: false, error: 'خطا در بررسی وضعیت ورود سیستم.' });
    }
  });

  app.post('/api/auth/terminal-session', async (_req, res) => {
    try {
      const userRows = await db
        .select()
        .from(appUsers)
        .where(eq(appUsers.isActive, true))
        .orderBy(asc(appUsers.id));
      const requirePin = userRows.length > 0;
      if (requirePin) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
        res.status(401).json({ ok: false, requirePin: true, error: 'احراز هویت با پین پرسنل فعال است.' });
        return;
      }

      const sessionUser: StaffSessionUser = {
        userId: 0,
        username: 'admin',
        fullName: 'مدیر سیستم',
        roleLabel: 'مدیر کل',
        isAdmin: true,
        permissions: [],
      };

      const token = signSessionToken(sessionUser);
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
      res.json({
        ok: true,
        token,
        user: {
          id: sessionUser.userId,
          username: sessionUser.username,
          fullName: sanitizePersianTextServer(sessionUser.fullName),
          roleLabel: sanitizePersianTextServer(sessionUser.roleLabel),
          isAdmin: sessionUser.isAdmin,
          permissions: sessionUser.permissions,
        },
      });
    } catch (error) {
      console.error('Error in POST /api/auth/terminal-session:', error);
      res.status(500).json({ ok: false, error: 'خطا در راه‌اندازی نشست ترمینال.' });
    }
  });

  app.post('/api/auth/pin-login', async (req, res) => {
    try {
      const { userId, username, pin } = req.body || {};
      const activeRows = await db
        .select()
        .from(appUsers)
        .where(eq(appUsers.isActive, true))
        .orderBy(asc(appUsers.id));

      if (activeRows.length === 0) {
        res.status(404).json({ ok: false, noServerUsers: true, error: 'هیچ کاربر فعالی در سیستم تعریف نشده است.' });
        return;
      }

      // Match by username FIRST so local Dexie ID differences never match the wrong staff account
      let targetUser = undefined;
      if (username) {
        const cleanUname = String(username).trim().toLowerCase();
        targetUser = activeRows.find((u) => (u.username || '').trim().toLowerCase() === cleanUname);
      }
      if (!targetUser && userId !== undefined && userId !== null) {
        targetUser = activeRows.find((u) => u.id === Number(userId));
      }
      if (!targetUser) {
        res.status(401).json({ ok: false, error: 'کاربر انتخاب شده معتبر نیست.' });
        return;
      }

      const rawPinStr = pin === undefined || pin === null ? '' : String(pin);
      const expectedRaw = (targetUser.pin || '').trim();
      let isPinValid = false;

      if (expectedRaw) {
        isPinValid = verifyNormalizedPin(expectedRaw, rawPinStr);
      } else if (targetUser.isAdmin && targetUser.username.trim().toLowerCase() === 'admin') {
        isPinValid = verifyNormalizedPin('1234', rawPinStr);
      }

      if (!isPinValid) {
        res.status(401).json({
          ok: false,
          error: 'رمز عبور / کد پین وارد شده صحیح نیست. لطفاً دوباره وارد کنید.',
        });
        return;
      }

      const sessionUser = toStaffSessionUser(targetUser);
      const token = signSessionToken(sessionUser);
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
      res.json({
        ok: true,
        token,
        user: {
          id: targetUser.id,
          username: targetUser.username,
          fullName: sanitizePersianTextServer(targetUser.fullName),
          roleLabel: sanitizePersianTextServer(targetUser.roleLabel),
          isAdmin: Boolean(targetUser.isAdmin),
          permissions: sessionUser.permissions,
        },
      });
    } catch (error) {
      console.error('Error in POST /api/auth/pin-login:', error);
      res.status(500).json({ ok: false, error: 'خطا در بررسی رمز عبور پرسنل.' });
    }
  });

  // PostgreSQL-backed Database & Sync APIs (Authenticated)
  app.get('/api/db/version', requireAuth, async (_req: AuthRequest, res) => {
    try {
      const meta = await getDbMeta();
      res.setHeader('Cache-Control', 'no-cache, no-store');
      res.json({
        ok: true,
        rev: meta.rev,
        lastRawResetRev: meta.lastRawResetRev,
        appBuildId: getDistBuildIdNode(),
        lastModified: meta.updatedAt?.toISOString() || new Date().toISOString(),
        serverTimeMs: Date.now(),
      });
    } catch (error) {
      console.error('Error in GET /api/db/version:', error);
      res.status(500).json({ ok: false, error: 'خطا در بررسی نسخه پایگاه داده.' });
    }
  });

  app.get('/api/db/state', requireAuth, async (_req: AuthRequest, res) => {
    try {
      const exported = await exportFullDatabaseFromPg();
      res.setHeader('Cache-Control', 'no-cache, no-store');
      res.json({
        ok: true,
        rev: exported.meta.rev,
        serverTimeMs: Date.now(),
        data: exported.data,
      });
    } catch (error) {
      console.error('Error in GET /api/db/state:', error);
      res.status(500).json({ ok: false, error: 'خطا در دریافت اطلاعات از سرور.' });
    }
  });

  app.get('/api/db/export', requireAuth, async (_req: AuthRequest, res) => {
    try {
      const exported = await exportFullDatabaseFromPg();
      res.setHeader('Cache-Control', 'no-cache, no-store');
      res.json({
        ok: true,
        engine: 'postgresql',
        rev: exported.meta.rev,
        serverTimeMs: Date.now(),
        data: exported.data,
      });
    } catch (error) {
      console.error('Error in GET /api/db/export:', error);
      res.status(500).json({ ok: false, error: 'خطا در خروجی گرفتن از فایل پشتیبان.' });
    }
  });

  // Authoritative PostgreSQL SQL Dump Export (.sql) directly from Cloud SQL PostgreSQL
  app.get('/api/db/export-sql', requireAuth, async (req: AuthRequest, res) => {
    try {
      const bundle = await exportPostgresSqlDumpFromPg();
      writeServerSidePostgresBackup(dataDir, bundle.sql, 'manual_export');

      res.setHeader('Cache-Control', 'no-cache, no-store');
      if (req.query.download === '1') {
        const stamp = new Date().toISOString().split('T')[0];
        res.setHeader('Content-Type', 'application/sql; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="arka_postgres_backup_${stamp}.sql"`);
        res.send(bundle.sql);
        return;
      }

      res.json({
        ok: true,
        engine: 'postgresql',
        rev: bundle.rev,
        counts: bundle.counts,
        sql: bundle.sql,
        serverTimeMs: Date.now(),
      });
    } catch (error) {
      console.error('Error in GET /api/db/export-sql:', error);
      res.status(500).json({ ok: false, error: 'خطا در تهیه خروجی SQL از پایگاه داده PostgreSQL.' });
    }
  });

  // Ultra-compressed lossless ARKABAK2 Archive Export (.arkabak)
  app.get('/api/db/export-archive', requireAuth, async (req: AuthRequest, res) => {
    try {
      const exported = await exportFullDatabaseFromPg();
      const archiveBuf = encodeArkaBackupArchive(
        exported.data,
        exported.meta.rev,
        exported.meta.lastRawResetRev
      );
      const counts = getArchiveCounts(exported.data);
      writeServerSideCompactBackup(dataDir, archiveBuf, 'manual_export');

      res.setHeader('Cache-Control', 'no-cache, no-store');
      if (req.query.download === '1') {
        const stamp = new Date().toISOString().split('T')[0];
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="arka_backup_${stamp}.arkabak"`);
        res.send(archiveBuf);
        return;
      }

      res.json({
        ok: true,
        engine: 'postgresql',
        format: 'arkabak2',
        rev: exported.meta.rev,
        counts,
        sizeBytes: archiveBuf.length,
        archiveBase64: archiveBuf.toString('base64'),
        serverTimeMs: Date.now(),
      });
    } catch (error) {
      console.error('Error in GET /api/db/export-archive:', error);
      res.status(500).json({ ok: false, error: 'خطا در تهیه بکاپ فوق‌فشرده از پایگاه داده.' });
    }
  });

  // Safe Restore from Ultra-Compressed Archive (.arkabak / .gz / .sql / .json)
  app.post('/api/db/restore-archive', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.user?.isAdmin && !req.user?.permissions?.includes('settings')) {
        res.status(403).json({ ok: false, error: 'فقط مدیر سیستم مجاز به بازیابی فایل پشتیبان است.' });
        return;
      }
      const archiveBase64 = req.body?.archiveBase64;
      if (typeof archiveBase64 !== 'string' || !archiveBase64.trim()) {
        res.status(400).json({ ok: false, error: 'فایل پشتیبان فشرده ارسال نشده است.' });
        return;
      }

      const rawBuf = Buffer.from(archiveBase64, 'base64');
      let parsedData: Record<string, any>;

      if (isArkaBackupArchiveBuffer(rawBuf)) {
        try {
          parsedData = decodeArkaBackupArchive(rawBuf).data;
        } catch {
          // If it's a gzipped .sql file
          const zlib = await import('zlib');
          const txt = zlib.gunzipSync(rawBuf).toString('utf8');
          parsedData = parsePostgresSqlDumpToDataObject(txt);
        }
      } else {
        const text = rawBuf.toString('utf8').trim();
        if (text.startsWith('{') || text.startsWith('[')) {
          const obj = JSON.parse(text);
          parsedData = obj?.data && typeof obj.data === 'object' ? obj.data : obj;
        } else {
          parsedData = parsePostgresSqlDumpToDataObject(text);
        }
      }

      try {
        const preExp = await exportFullDatabaseFromPg();
        writeServerSideCompactBackup(
          dataDir,
          encodeArkaBackupArchive(preExp.data, preExp.meta.rev, preExp.meta.lastRawResetRev),
          'pre_restore_safety'
        );
      } catch {}

      const result = await rawResetDatabaseInPg(parsedData, { explicitFactoryReset: false });
      const postExp = await exportFullDatabaseFromPg();
      writeServerSideCompactBackup(
        dataDir,
        encodeArkaBackupArchive(postExp.data, postExp.meta.rev, postExp.meta.lastRawResetRev),
        'post_archive_restore'
      );

      res.json({
        ok: true,
        rev: result.rev,
        counts: getArchiveCounts(postExp.data),
        serverTimeMs: Date.now(),
      });
    } catch (error: any) {
      console.error('Error in POST /api/db/restore-archive:', error);
      res.status(400).json({
        ok: false,
        error: error?.message || 'خطا در بازگردانی فایل پشتیبان فشرده.',
      });
    }
  });

  // Safe Allowlisted PostgreSQL SQL Backup Restore (.sql)
  app.post('/api/db/restore-sql', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.user?.isAdmin && !req.user?.permissions?.includes('settings')) {
        res.status(403).json({ ok: false, error: 'فقط مدیر سیستم مجاز به بازیابی فایل پشتیبان است.' });
        return;
      }
      const sqlContent = req.body?.sqlContent;
      if (typeof sqlContent !== 'string' || !sqlContent.trim()) {
        res.status(400).json({ ok: false, error: 'محتوای فایل پشتیبان SQL خالی است.' });
        return;
      }

      // 1. Parse and validate all INSERT rows safely in TypeScript BEFORE touching PostgreSQL
      const parsedData = parsePostgresSqlDumpToDataObject(sqlContent);

      // 2. Archive current PostgreSQL state before replacing
      try {
        const preExp = await exportFullDatabaseFromPg();
        writeServerSideCompactBackup(
          dataDir,
          encodeArkaBackupArchive(preExp.data, preExp.meta.rev, preExp.meta.lastRawResetRev),
          'pre_restore_safety'
        );
      } catch {}

      // 3. Atomically restore into PostgreSQL via parameterized Drizzle transaction
      const result = await rawResetDatabaseInPg(parsedData, { explicitFactoryReset: false });
      const postExp = await exportFullDatabaseFromPg();
      writeServerSideCompactBackup(
        dataDir,
        encodeArkaBackupArchive(postExp.data, postExp.meta.rev, postExp.meta.lastRawResetRev),
        'post_sql_restore'
      );

      res.json({
        ok: true,
        rev: result.rev,
        counts: getArchiveCounts(postExp.data),
        serverTimeMs: Date.now(),
      });
    } catch (error: any) {
      console.error('Error in POST /api/db/restore-sql:', error);
      res.status(400).json({
        ok: false,
        error: error?.message || 'خطا در بازیابی فایل پشتیبان PostgreSQL.',
      });
    }
  });

  app.post('/api/db/settings', requireAuth, async (req: AuthRequest, res) => {
    try {
      const payload = req.body || {};
      const incoming = payload.settings && typeof payload.settings === 'object' ? payload.settings : payload;
      if (!incoming || typeof incoming !== 'object') {
        res.status(400).json({ ok: false, error: 'ساختار تنظیمات معتبر نیست.' });
        return;
      }
      const clientRev = Number(payload.clientRevision) || 0;
      const result = await syncDatabaseIntoPg({ settings: [incoming] }, clientRev);
      if (result.conflict) {
        res.status(409).json({ ok: false, isOutdated: true, rev: result.rev, serverTimeMs: Date.now() });
        return;
      }
      res.json({
        ok: true,
        rev: result.rev,
        serverTimeMs: Date.now(),
        settings: Array.isArray(result.data?.settings) ? result.data.settings[0] : incoming,
      });
    } catch (error) {
      console.error('Error in POST /api/db/settings:', error);
      res.status(500).json({ ok: false, error: 'خطا در ذخیره تنظیمات روی سرور مرکزی.' });
    }
  });

  app.post('/api/db/sync', requireAuth, async (req: AuthRequest, res) => {
    try {
      const payload = req.body || {};
      if (!payload.data || typeof payload.data !== 'object') {
        res.status(400).json({ ok: false, error: 'ساختار داده‌های ارسالی معتبر نیست.' });
        return;
      }
      const clientRev = Number(payload.clientRevision) || 0;
      const preMeta = await getDbMeta();
      const result = await syncDatabaseIntoPg(payload.data, clientRev);

      if (result.conflict) {
        res.status(409).json({
          ok: false,
          isOutdated: true,
          rev: result.rev,
          serverTimeMs: Date.now(),
          error:
            result.reason === 'EMPTY_CLIENT'
              ? 'دیتابیس سرور دارای اطلاعات است و کلاینت خالی مجاز به پاک کردن آن نیست.'
              : 'اطلاعات این کلاینت قدیمی است و سرور بروزرسانی شده است.',
        });
        return;
      }

      const shouldReturnMerged = clientRev === 0 || clientRev < preMeta.rev;
      res.json({
        ok: true,
        rev: result.rev,
        serverTimeMs: Date.now(),
        merged: shouldReturnMerged,
        data: shouldReturnMerged ? result.data : undefined,
      });
    } catch (error) {
      console.error('Error in POST /api/db/sync:', error);
      res.status(500).json({ ok: false, error: 'خطا در همگام‌سازی با پایگاه داده مرکزی.' });
    }
  });

  app.post('/api/db/raw-reset', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.user?.isAdmin && !req.user?.permissions?.includes('settings')) {
        res.status(403).json({ ok: false, error: 'فقط مدیر سیستم مجاز به بازنشانی پایگاه داده است.' });
        return;
      }
      const payload = req.body || {};
      if (!payload.data || typeof payload.data !== 'object') {
        res.status(400).json({ ok: false, error: 'ساختار داده بازیابی نامعتبر است.' });
        return;
      }

      // Always create a safety PostgreSQL .sql snapshot before wiping/restoring
      try {
        const preBundle = await exportPostgresSqlDumpFromPg();
        writeServerSidePostgresBackup(dataDir, preBundle.sql, 'pre_reset_safety');
      } catch {}

      const result = await rawResetDatabaseInPg(payload.data, {
        explicitFactoryReset: Boolean(payload.explicitFactoryReset),
      });
      const postBundle = await exportPostgresSqlDumpFromPg();
      writeServerSidePostgresBackup(dataDir, postBundle.sql, 'restore');
      res.json({
        ok: true,
        rev: result.rev,
        serverTimeMs: Date.now(),
      });
    } catch (error: any) {
      console.error('Error in POST /api/db/raw-reset:', error);
      res.status(400).json({ ok: false, error: error?.message || 'خطا در بازنشانی پایگاه داده.' });
    }
  });

  app.post('/api/db/backup-on-close', requireAuth, async (req: AuthRequest, res) => {
    try {
      const reason = String(req.body?.reason || 'close');
      const bundle = await exportPostgresSqlDumpFromPg();
      writeServerSidePostgresBackup(dataDir, bundle.sql, reason);
      res.json({ ok: true, saved: true, engine: 'postgresql', rev: bundle.rev });
    } catch (error) {
      console.error('Error in POST /api/db/backup-on-close:', error);
      res.status(500).json({ ok: false, error: 'خطا در ذخیره فایل پشتیبان PostgreSQL.' });
    }
  });

  app.post('/api/sync-backup', requireAuth, async (_req: AuthRequest, res) => {
    try {
      const bundle = await exportPostgresSqlDumpFromPg();
      writeServerSidePostgresBackup(dataDir, bundle.sql, 'sync');
      res.json({ ok: true, engine: 'postgresql', rev: bundle.rev });
    } catch (error) {
      console.error('Error in POST /api/sync-backup:', error);
      res.status(500).json({ ok: false, error: 'خطا در بروزرسانی نسخه پشتیبان PostgreSQL.' });
    }
  });

  app.post('/api/backup/run-auto', requireAuth, async (req: AuthRequest, res) => {
    try {
      const out = await runScheduledPostgresAutoBackup(dataDir, Boolean(req.body?.force));
      res.json({ ok: true, ...out });
    } catch (error) {
      console.error('Error in POST /api/backup/run-auto:', error);
      res.status(500).json({ ok: false, error: 'خطا در اجرای بکاپ خودکار PostgreSQL.' });
    }
  });

  app.post('/api/send-bot-backup', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { token, chatId, platform, triggerLabel } = req.body || {};
      const cleanToken = String(token || '').trim();
      const cleanChatId = String(chatId || '').trim();
      const safePlatform = platform === 'bale' ? 'bale' : 'telegram';

      if (!cleanToken || !cleanChatId) {
        res.status(400).json({ ok: false, error: 'توکن یا شناسه چت ارسال نشده است.' });
        return;
      }

      // Always export 100% authoritative ultra-compressed ARKABAK2 backup directly from PostgreSQL
      const exported = await exportFullDatabaseFromPg();
      const archiveBuf = encodeArkaBackupArchive(
        exported.data,
        exported.meta.rev,
        exported.meta.lastRawResetRev
      );
      const counts = getArchiveCounts(exported.data);
      writeServerSideCompactBackup(dataDir, archiveBuf, `bot_${safePlatform}`);

      const s = Array.isArray(exported.data?.settings) ? exported.data.settings[0] : null;
      const sizeText =
        archiveBuf.length >= 1024 * 1024
          ? `${(archiveBuf.length / (1024 * 1024)).toFixed(2)} MB`
          : `${Math.max(1, Math.round(archiveBuf.length / 1024))} KB`;
      const caption =
        buildPostgresBotCaption(
          String(s?.restaurantName || 'آرکا'),
          counts,
          exported.meta.rev,
          String(triggerLabel || 'ارسال بکاپ فوق‌فشرده از پایگاه داده PostgreSQL')
        ) + `\n📦 حجم فایل فشرده: ${sizeText}`;

      const pad = (n: number) => String(n).padStart(2, '0');
      const now = new Date();
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}`;
      const archiveFileName = `arka_backup_${stamp}.arkabak`;

      const result = await sendBotMessageNode(
        cleanToken,
        cleanChatId,
        caption,
        archiveFileName,
        archiveBuf,
        safePlatform,
        'application/octet-stream'
      );

      if (result.ok) {
        writeAutoBackupLastSentMs(dataDir, Date.now());
        const statusMsg = `✅ بکاپ فوق‌فشرده (${counts.orders} فاکتور — ${sizeText}) به ${safePlatform === 'bale' ? 'بله' : 'تلگرام'} ارسال شد.`;
        await updateAutoBackupStatusInPg(statusMsg, now.toLocaleString('fa-IR'));
      }

      res.json({
        ...result,
        engine: 'postgresql',
        counts,
        sizeBytes: archiveBuf.length,
        rev: exported.meta.rev,
      });
    } catch (error) {
      console.error('Error in POST /api/send-bot-backup:', error);
      res.status(500).json({ ok: false, error: 'خطا در ارسال فایل پشتیبان فشرده به پیام‌رسان.' });
    }
  });

  app.get('/api/network/info', requireAuth, async (_req: AuthRequest, res) => {
    try {
      const meta = await getDbMeta();
      const interfaces = os.networkInterfaces();
      const ips: string[] = [];
      for (const name of Object.keys(interfaces)) {
        const ifaceList = interfaces[name];
        if (!ifaceList) continue;
        for (const iface of ifaceList) {
          if (iface.family === 'IPv4' && !iface.internal) {
            ips.push(iface.address);
          }
        }
      }
      const port = Number(process.env.PORT) || 3000;
      res.setHeader('Cache-Control', 'no-cache, no-store');
      res.json({
        ok: true,
        hostname: os.hostname(),
        platform: os.platform(),
        isLinuxServer: os.platform() === 'linux',
        port,
        localIps: ips,
        primaryUrl: ips.length > 0 ? `http://${ips[0]}:${port}` : `http://localhost:${port}`,
        serverTime: new Date().toISOString(),
        serverTimeMs: Date.now(),
        rev: meta.rev,
      });
    } catch (error) {
      console.error('Error in GET /api/network/info:', error);
      res.status(500).json({ ok: false, error: 'خطا در دریافت اطلاعات شبکه.' });
    }
  });

  app.get('/api/license/status', requireAuth, async (_req: AuthRequest, res) => {
    try {
      const record = getOrCreateServerLicense(dataDir);
      if (!record.isActivated) {
        const exported = await exportFullDatabaseFromPg();
        const firstSetting = Array.isArray(exported.data?.settings) ? exported.data.settings[0] : null;
        const cli = firstSetting?.centralLicenseInfo as any;
        if (cli?.isActivated && cli?.licenseKey && cli?.systemCode) {
          const check = isKeyValidForCodeNode(cli.licenseKey, cli.systemCode);
          if (check.valid) {
            record.systemCode = cli.systemCode;
            record.licenseKey = cli.licenseKey;
            record.activatedAt = cli.activatedAt || new Date().toISOString();
            record.isActivated = true;
            record.isEmergencyOverride = check.isEmergency;
          }
        }
      }
      res.setHeader('Cache-Control', 'no-cache, no-store');
      res.json({
        ok: true,
        isActivated: Boolean(record.isActivated),
        systemCode: record.systemCode,
        licenseKey: record.isActivated ? record.licenseKey : undefined,
        activatedAt: record.activatedAt || undefined,
        isEmergencyOverride: Boolean(record.isEmergencyOverride),
        serverHostname: os.hostname(),
      });
    } catch (error) {
      console.error('Error in GET /api/license/status:', error);
      res.status(500).json({ ok: false, error: 'خطا در بررسی وضعیت لایسنس.' });
    }
  });

  app.post('/api/license/activate', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.user?.isAdmin && !req.user?.permissions?.includes('settings')) {
        res.status(403).json({ ok: false, message: 'فقط مدیر سیستم مجاز به فعال‌سازی لایسنس است.' });
        return;
      }
      const payload = req.body || {};
      const userKey = String(payload.licenseKey || '').trim().toUpperCase();
      const clientSystemCode = String(payload.clientSystemCode || '').trim().toUpperCase();
      const record = getOrCreateServerLicense(dataDir);

      let targetCode = record.systemCode;
      let check = isKeyValidForCodeNode(userKey, record.systemCode);

      if (!check.valid && clientSystemCode) {
        const clientCheck = isKeyValidForCodeNode(userKey, clientSystemCode);
        if (clientCheck.valid) {
          check = clientCheck;
          targetCode = clientSystemCode;
        }
      }

      if (!check.valid) {
        res.status(400).json({ ok: false, message: 'کد فعال‌سازی وارد شده معتبر نمی‌باشد.' });
        return;
      }

      const updatedRecord = {
        systemCode: targetCode,
        licenseKey: userKey,
        activatedAt: new Date().toISOString(),
        isActivated: true,
        isEmergencyOverride: check.isEmergency,
      };

      try {
        if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'server_license.json'), JSON.stringify(updatedRecord, null, 2), 'utf8');
      } catch {}

      await updateServerLicenseInSettings(updatedRecord);

      res.json({
        ok: true,
        ...updatedRecord,
        message: 'لایسنس روی سرور مرکزی فعال شد.',
      });
    } catch (error) {
      console.error('Error in POST /api/license/activate:', error);
      res.status(400).json({ ok: false, message: 'خطا در فعال‌سازی لایسنس.' });
    }
  });

  // Vite middleware in development, static dist/ serving in production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      express.static(distDir, {
        index: false,
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (
            filePath.endsWith('.html') ||
            filePath.endsWith('.webmanifest') ||
            base.includes('sw.js') ||
            base.includes('registerSW')
          ) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
            res.setHeader('CDN-Cache-Control', 'no-store');
            res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
            res.setHeader('Surrogate-Control', 'no-store');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (req, res) => {
      const reqPath = req.path || '/';
      if (
        reqPath.startsWith('/assets/') ||
        /\.(js|mjs|css|map|png|jpg|jpeg|svg|ico|woff|woff2|ttf|webp|json)$/i.test(reqPath)
      ) {
        res.status(404).type('text/plain').send('Asset Not Found');
        return;
      }
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
      res.setHeader('CDN-Cache-Control', 'no-store');
      res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
      res.setHeader('Surrogate-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Arka System server listening on port ${port}`);
  });

  // Autonomous Server-Side PostgreSQL Auto-Backup Loop (every 2 minutes checks PostgreSQL interval)
  setTimeout(() => {
    runScheduledPostgresAutoBackup(dataDir, false).catch(() => {});
  }, 30_000);
  setInterval(() => {
    runScheduledPostgresAutoBackup(dataDir, false).catch(() => {});
  }, 2 * 60 * 1000);
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
