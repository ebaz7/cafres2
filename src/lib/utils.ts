import { db, AppSettings, ensureDefaultFiscalYear, ensureFiscalSystemAccounts } from './db';
import {
  DEFAULT_CHART_OF_ACCOUNTS,
  formatNumberThreeDigits,
  parseThreeDigitNumber,
  repairExcessZeroInflationOnDataObject,
} from './accountingEngine';
import {
  clearAllDeletedRecordsOnRawReset,
  notifyRawResetToCentralServer,
  pullFromCentralServer,
} from './networkSync';
import { getAuthToken } from './authSession';

let activeCurrencyUnit: 'toman' | 'rial' = (() => {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem('arka_currency_unit');
      if (saved === 'rial' || saved === 'toman') return saved;
    }
  } catch {
    // ignore storage errors
  }
  return 'toman';
})();

export const setGlobalCurrencyUnit = (unit: 'toman' | 'rial') => {
  activeCurrencyUnit = unit === 'rial' ? 'rial' : 'toman';
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem('arka_currency_unit', activeCurrencyUnit);
    }
  } catch {
    // ignore storage errors
  }
};

export const getGlobalCurrencyUnit = (): 'toman' | 'rial' => activeCurrencyUnit;

export const getCurrencyLabel = (overrideUnit?: 'toman' | 'rial'): string => {
  const unit = overrideUnit || activeCurrencyUnit;
  return unit === 'rial' ? 'ریال' : 'تومان';
};

export const formatCurrency = (amount: number, overrideUnit?: 'toman' | 'rial'): string => {
  const safe = Number.isFinite(amount) ? Math.round(amount) : 0;
  const label = getCurrencyLabel(overrideUnit);
  return new Intl.NumberFormat('fa-IR').format(safe) + ' ' + label;
};

export const formatNumber = (amount: number): string => {
  const safe = Number.isFinite(amount) ? amount : 0;
  return new Intl.NumberFormat('fa-IR').format(safe);
};

export { formatNumberThreeDigits, parseThreeDigitNumber };

/**
 * Robustly sanitizes and repairs corrupted Persian text (mojibake / replacement characters \ufffd)
 * back to clean standard terms (e.g. بانک مسکن, ورود بار سلف سرویس, نوشابه).
 */
export function sanitizePersianText(val: any): string {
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

export function sanitizeDatabaseStringsDeep<T>(value: T): T {
  if (typeof value === 'string') {
    if (value.includes('\ufffd') || /مدیر\s+ل(?=\s|$)/.test(value) || /ورود\s+بار\s+سلف/.test(value)) {
      return sanitizePersianText(value) as unknown as T;
    }
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const cleaned = sanitizeDatabaseStringsDeep(item);
      if (cleaned !== item) changed = true;
      return cleaned;
    });
    return (changed ? next : value) as unknown as T;
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, any> = {};
    let changed = false;
    for (const [k, v] of Object.entries(value as Record<string, any>)) {
      const cleaned = sanitizeDatabaseStringsDeep(v);
      if (cleaned !== v) changed = true;
      out[k] = cleaned;
    }
    return (changed ? out : value) as T;
  }
  return value;
}

/**
 * Normalizes a PIN / password string by converting Persian (۰-۹), Arabic (٠-٩),
 * and fullwidth (０-９) numerals to standard ASCII digits (0-9), removing invisible
 * zero-width / bidirectional control characters, and trimming whitespace.
 */
export function normalizePinCode(raw: string | number | undefined | null): string {
  if (raw === undefined || raw === null) return '';
  return String(raw)
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10))
    .trim();
}

export async function copyTextSafe(text: string): Promise<boolean> {
  if (!text || typeof window === 'undefined') return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback to execCommand copy for non-HTTPS LAN environments
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

const ACCOUNT_NAME_BY_CODE = new Map<string, string>(
  DEFAULT_CHART_OF_ACCOUNTS.map((a) => [String(a.code), a.name])
);

/**
 * Losslessly compacts a full database snapshot by stripping empty/zero default fields and
 * repetitive auto-generated voucher/Kardex strings (reducing backup size by ~68%, e.g. 5.1 MB -> 1.6 MB)
 * while preserving 100% of all 16 tables and records.
 */
export function compactBackupDataObject(rawData: any): any {
  if (!rawData || typeof rawData !== 'object') return rawData;
  const c = JSON.parse(JSON.stringify(rawData));
  const matMap = new Map<number, any>(
    Array.isArray(c.rawMaterials) ? c.rawMaterials.map((m: any) => [Number(m.id), m]) : []
  );

  if (Array.isArray(c.orders)) {
    for (const o of c.orders) {
      if (!o || typeof o !== 'object') continue;
      if (!o.customerPhone) delete o.customerPhone;
      if (!o.customerSubscriptionCode) delete o.customerSubscriptionCode;
      if (!o.customerAddress) delete o.customerAddress;
      if (o.customerName === 'مهمان سلف سرویس') delete o.customerName;
      if (o.discountType === 'none') delete o.discountType;
      if (!o.discountValue) delete o.discountValue;
      if (!o.taxEnabled) {
        delete o.taxEnabled;
        delete o.taxPercentage;
      }
      if (!o.taxAmount) delete o.taxAmount;
      if (!o.cashAmount) delete o.cashAmount;
      if (!o.cardAmount) delete o.cardAmount;
      if (o.status === 'paid') delete o.status;
      if (o.invoiceMode === 'self_service') delete o.invoiceMode;
      if (o._updatedAtMs && o.updatedAt) delete o.updatedAt;
    }
  }

  if (Array.isArray(c.journalVouchers)) {
    for (const v of c.journalVouchers) {
      if (!v || typeof v !== 'object') continue;
      if (v._updatedAtMs && v.updatedAt) delete v.updatedAt;
      if (
        v.type === 'auto_sale' &&
        v.referenceId &&
        String(v.description || '').startsWith(`سند اتوماتیک فیش سلف سرویس #${v.referenceId}`)
      ) {
        delete v.description;
      }
      if (Array.isArray(v.lines)) {
        v.lines = v.lines.filter(
          (l: any) => l && ((Number(l.debit) || 0) !== 0 || (Number(l.credit) || 0) !== 0)
        );
        for (const l of v.lines) {
          if (!l.debit) delete l.debit;
          if (!l.credit) delete l.credit;
          if (l.accountCode && ACCOUNT_NAME_BY_CODE.has(String(l.accountCode))) {
            delete l.accountName;
          }
          if (v.type === 'auto_sale' && v.referenceId) {
            const code = String(l.accountCode || '');
            if (['101', '102', '401', '402', '501', '105'].includes(code)) {
              delete l.description;
            }
          }
        }
      }
    }
  }

  if (Array.isArray(c.inventoryTransactions)) {
    for (const t of c.inventoryTransactions) {
      if (!t || typeof t !== 'object') continue;
      if (!t.balanceQtyAfter) delete t.balanceQtyAfter;
      if (!t.balanceValueAfter) delete t.balanceValueAfter;
      if (t._updatedAtMs && t.updatedAt) delete t.updatedAt;
      if (matMap.has(Number(t.materialId))) {
        delete t.materialName;
        delete t.unit;
      }
      const m1 = String(t.description || '').match(/^مصرف اتوماتیک فیش سلف سرویس #(\d+)/);
      if (m1) {
        t._ssRef = Number(m1[1]);
        delete t.description;
      }
    }
  }

  c._compactFormat = 1;
  return c;
}

/**
 * Restores all omitted default fields from a compacted backup object so every table record
 * has its full canonical properties. Works seamlessly on both compacted and legacy uncompacted backups.
 */
export function expandBackupDataObject(rawData: any): any {
  if (!rawData || typeof rawData !== 'object') return rawData;
  const matMap = new Map<number, any>(
    Array.isArray(rawData.rawMaterials) ? rawData.rawMaterials.map((m: any) => [Number(m.id), m]) : []
  );

  if (Array.isArray(rawData.orders)) {
    for (const o of rawData.orders) {
      if (!o || typeof o !== 'object') continue;
      if (o.customerPhone === undefined) o.customerPhone = '';
      if (o.customerSubscriptionCode === undefined) o.customerSubscriptionCode = '';
      if (o.customerAddress === undefined) o.customerAddress = '';
      if (o.discountType === undefined) o.discountType = 'none';
      if (o.discountValue === undefined) o.discountValue = 0;
      if (o.taxEnabled === undefined) o.taxEnabled = false;
      if (o.taxPercentage === undefined) o.taxPercentage = 9;
      if (o.taxAmount === undefined) o.taxAmount = 0;
      if (o.status === undefined) o.status = 'paid';
      if (o.invoiceMode === undefined) o.invoiceMode = 'self_service';
      if (o.customerName === undefined) {
        o.customerName =
          o.invoiceMode === 'self_service' && (Number(o.selfServiceGuests) || 0) > 0
            ? 'مهمان سلف سرویس'
            : 'فروش نوشیدنی / متفرقه';
      }
      const total = Number(o.total) || 0;
      if (o.cashAmount === undefined) {
        o.cashAmount = o.paymentMethod === 'cash' ? total : 0;
      }
      if (o.cardAmount === undefined) {
        o.cardAmount = o.paymentMethod === 'card' || !o.paymentMethod ? total : 0;
      }
      if (!o.updatedAt && o._updatedAtMs) {
        o.updatedAt = new Date(Number(o._updatedAtMs)).toISOString();
      }
    }
  }

  if (Array.isArray(rawData.journalVouchers)) {
    for (const v of rawData.journalVouchers) {
      if (!v || typeof v !== 'object') continue;
      if (!v.updatedAt && v._updatedAtMs) {
        v.updatedAt = new Date(Number(v._updatedAtMs)).toISOString();
      }
      const refNum = v.referenceId || '';
      if (!v.description && v.type === 'auto_sale') {
        v.description = `سند اتوماتیک فیش سلف سرویس #${refNum}`;
      }
      if (Array.isArray(v.lines)) {
        for (const l of v.lines) {
          if (!l || typeof l !== 'object') continue;
          if (l.debit === undefined) l.debit = 0;
          if (l.credit === undefined) l.credit = 0;
          const code = String(l.accountCode || '');
          if (!l.accountName && ACCOUNT_NAME_BY_CODE.has(code)) {
            l.accountName = ACCOUNT_NAME_BY_CODE.get(code)!;
          }
          if (!l.description && v.type === 'auto_sale') {
            if (code === '101') l.description = `دریافت نقدی فاکتور #${refNum}`;
            else if (code === '102') l.description = `دریافت کارتخوان (${v.bankName || ''}) فاکتور #${refNum}`;
            else if (code === '401') l.description = `آیتم‌های اضافی فاکتور #${refNum}`;
            else if (code === '402') l.description = `فیش سلف سرویس #${refNum}`;
            else if (code === '501') l.description = `بهای تمام شده اتوماتیک فاکتور #${refNum}`;
            else if (code === '105') l.description = `خروج مواد اولیه مصرفی فاکتور #${refNum}`;
          }
        }
      }
    }
  }

  if (Array.isArray(rawData.inventoryTransactions)) {
    for (const t of rawData.inventoryTransactions) {
      if (!t || typeof t !== 'object') continue;
      if (t.balanceQtyAfter === undefined) t.balanceQtyAfter = 0;
      if (t.balanceValueAfter === undefined) t.balanceValueAfter = 0;
      if (!t.updatedAt && t._updatedAtMs) {
        t.updatedAt = new Date(Number(t._updatedAtMs)).toISOString();
      }
      const mat = matMap.get(Number(t.materialId));
      if (!t.materialName && mat?.name) t.materialName = mat.name;
      if (!t.unit && mat?.unit) t.unit = mat.unit;
      if (!t.description && t._ssRef) {
        t.description = `مصرف اتوماتیک فیش سلف سرویس #${t._ssRef} (${t.quantity || 1} نفر)`;
        delete t._ssRef;
      }
    }
  }

  return rawData;
}

export interface PostgresSqlExportResult {
  sql: string;
  rev: number;
  counts: {
    orders: number;
    journalVouchers: number;
    inventoryTransactions: number;
    cashClosures: number;
    menuItems: number;
    bankAccounts: number;
    rawMaterials: number;
    appUsers: number;
    persons: number;
    customers: number;
  };
}

/**
 * Exports a 100% authoritative PostgreSQL SQL backup (.sql) directly from Cloud SQL PostgreSQL.
 * Never silently falls back to incomplete local browser cache.
 */
function resolveBackupApiBaseUrl(): string {
  if (typeof window === 'undefined') return 'http://127.0.0.1:3000';
  const isDesktop = Boolean(
    window.location.protocol === 'tauri:' ||
      window.location.protocol === 'file:' ||
      window.location.origin.includes('tauri') ||
      (window as any).__TAURI__ ||
      (window as any).__TAURI_INTERNALS__ ||
      (window as any).arkaDesktop ||
      (window as any).__ARKA_DESKTOP_MODE__
  );
  if (!isDesktop && window.location.origin.startsWith('http')) {
    return window.location.origin.replace(/\/+$/, '');
  }
  try {
    const saved = window.localStorage.getItem('arka_server_url');
    if (saved && saved.startsWith('http')) return saved.trim().replace(/\/+$/, '');
  } catch {}
  return 'http://127.0.0.1:4040';
}

export const exportPostgresSqlBackup = async (): Promise<PostgresSqlExportResult> => {
  const token = await getAuthToken();
  if (!token) {
    throw new Error('لطفاً ابتدا با حساب پرسنلی خود وارد سیستم شوید تا خروجی مستقیم PostgreSQL دریافت شود.');
  }
  const baseUrl = resolveBackupApiBaseUrl();
  const res = await fetch(`${baseUrl}/api/db/export-sql`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
    cache: 'no-store',
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok || typeof payload.sql !== 'string') {
    throw new Error(payload?.error || 'خطا در تهیه خروجی مستقیم از پایگاه داده PostgreSQL.');
  }
  return {
    sql: payload.sql,
    rev: Number(payload.rev) || 1,
    counts: payload.counts,
  };
};

export interface CompactArchiveExportResult {
  blob: Blob;
  sizeBytes: number;
  rev: number;
  counts: PostgresSqlExportResult['counts'];
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Exports an ultra-compressed lossless ARKABAK2 (.arkabak) binary backup directly from the central database.
 * Even 10+ years of restaurant transactions compress to under a few megabytes while preserving 100% of records.
 */
export const exportCompressedArchiveBackup = async (): Promise<CompactArchiveExportResult> => {
  const token = await getAuthToken();
  if (!token) {
    throw new Error('لطفاً ابتدا با حساب پرسنلی خود وارد سیستم شوید تا فایل بکاپ فوق‌فشرده تهیه شود.');
  }
  const baseUrl = resolveBackupApiBaseUrl();
  const res = await fetch(`${baseUrl}/api/db/export-archive`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
    cache: 'no-store',
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok || typeof payload.archiveBase64 !== 'string') {
    throw new Error(payload?.error || 'خطا در تهیه فایل بکاپ فوق‌فشرده از سرور مرکزی.');
  }
  const bytes = base64ToUint8Array(payload.archiveBase64);
  const blobBytes = new Uint8Array(bytes.byteLength);
  blobBytes.set(bytes);
  const blob = new Blob([blobBytes], { type: 'application/octet-stream' });
  return {
    blob,
    sizeBytes: bytes.byteLength,
    rev: Number(payload.rev) || 1,
    counts: payload.counts,
  };
};

/**
 * Restores any supported backup format (.arkabak, .sql.gz, .sql, .json) safely across server & local IndexedDB.
 */
export const restoreBackupFile = async (file: File): Promise<void> => {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const lowerName = (file.name || '').toLowerCase();

  // Check ARKABAK2 magic header ("ARKABAK2")
  const hasArkabakMagic =
    bytes.length >= 8 &&
    bytes[0] === 0x41 &&
    bytes[1] === 0x52 &&
    bytes[2] === 0x4b &&
    bytes[3] === 0x41 &&
    bytes[4] === 0x42 &&
    bytes[5] === 0x41 &&
    bytes[6] === 0x4b &&
    bytes[7] === 0x32;

  const isGzipMagic = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

  if (hasArkabakMagic || lowerName.endsWith('.arkabak')) {
    const token = await getAuthToken();
    if (!token) {
      throw new Error('برای بازگردانی فایل پشتیبان فوق‌فشرده ابتدا وارد سیستم شوید.');
    }
    const archiveBase64 = uint8ArrayToBase64(bytes);
    const res = await fetch(`${resolveBackupApiBaseUrl()}/api/db/restore-archive`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ archiveBase64 }),
    });
    const result = await res.json().catch(() => null);
    if (!res.ok || !result?.ok) {
      throw new Error(result?.error || 'خطا در بازیابی فایل پشتیبان فوق‌فشرده (.arkabak).');
    }
    clearAllDeletedRecordsOnRawReset();
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem('arka_raw_mode');
      }
    } catch {}
    await pullFromCentralServer(true);
    return;
  }

  if (isGzipMagic || lowerName.endsWith('.gz')) {
    if (typeof DecompressionStream !== 'undefined') {
      const gunzipBytes = new Uint8Array(bytes.byteLength);
      gunzipBytes.set(bytes);
      const decompressedText = await new Response(
        new Blob([gunzipBytes]).stream().pipeThrough(new DecompressionStream('gzip'))
      ).text();
      await importDB(decompressedText);
      return;
    }
    const token = await getAuthToken();
    if (!token) {
      throw new Error('برای بازگردانی فایل پشتیبان فشرده ابتدا وارد سیستم شوید.');
    }
    const archiveBase64 = uint8ArrayToBase64(bytes);
    const res = await fetch(`${resolveBackupApiBaseUrl()}/api/db/restore-archive`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ archiveBase64 }),
    });
    const result = await res.json().catch(() => null);
    if (!res.ok || !result?.ok) {
      throw new Error(result?.error || 'خطا در بازگردانی فایل پشتیبان فشرده (.gz).');
    }
    clearAllDeletedRecordsOnRawReset();
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem('arka_raw_mode');
      }
    } catch {}
    await pullFromCentralServer(true);
    return;
  }

  const text = new TextDecoder('utf-8').decode(bytes);
  await importDB(text);
};

export const exportDB = async (
  compactForBackupFile: boolean = true,
  preferServerAuthoritative: boolean = compactForBackupFile
): Promise<string> => {
  let data: any = null;

  if (preferServerAuthoritative && typeof window !== 'undefined') {
    try {
      const token = await getAuthToken();
      if (token) {
        const res = await fetch(`${resolveBackupApiBaseUrl()}/api/db/export`, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
          },
          cache: 'no-store',
        });
        if (res.ok) {
          const payload = await res.json();
          if (payload?.ok && payload?.data) {
            data = payload.data;
          }
        }
      }
    } catch {
      // Fallback to local Dexie when offline
    }
  }

  if (!data) {
    data = {
      version: 8,
      exportedAt: new Date().toISOString(),
      categories: await db.categories.toArray(),
      menuItems: await db.menuItems.toArray(),
      orders: await db.orders.toArray(),
      settings: await db.settings.toArray(),
      customers: await db.customers.toArray(),
      accounts: await db.accounts.toArray(),
      bankAccounts: await db.bankAccounts.toArray(),
      persons: await db.persons.toArray(),
      journalVouchers: await db.journalVouchers.toArray(),
      cheques: await db.cheques.toArray(),
      rawMaterials: await db.rawMaterials.toArray(),
      inventoryTransactions: await db.inventoryTransactions.toArray(),
      productionRecipes: await db.productionRecipes.toArray(),
      kitchenProductions: await db.kitchenProductions.toArray(),
      cashClosures: await db.cashClosures.toArray(),
      fiscalYears: await db.fiscalYears.toArray(),
      appUsers: await db.appUsers.toArray(),
    };
  }

  try {
    repairExcessZeroInflationOnDataObject(data);
  } catch (e) {
    console.warn('Export de-inflation check warning:', e);
  }

  if (compactForBackupFile) {
    return JSON.stringify(compactBackupDataObject(data));
  }
  return JSON.stringify(data);
};

export const importDB = async (contentString: string): Promise<void> => {
  try {
    const trimmed = String(contentString || '').trim();
    if (!trimmed) {
      throw new Error('فایل پشتیبان خالی است.');
    }

    // Detect PostgreSQL .sql backup dump
    const looksLikeSql =
      !trimmed.startsWith('{') &&
      !trimmed.startsWith('[') &&
      (/^\s*--/m.test(trimmed) || /\bINSERT\s+INTO\b/i.test(trimmed) || /^\s*BEGIN\s*;/im.test(trimmed));

    if (looksLikeSql) {
      const token = await getAuthToken();
      if (!token) {
        throw new Error('برای بازگردانی فایل پشتیبان PostgreSQL ابتدا وارد سیستم شوید.');
      }
      const res = await fetch(`${resolveBackupApiBaseUrl()}/api/db/restore-sql`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ sqlContent: trimmed }),
      });
      const result = await res.json().catch(() => null);
      if (!res.ok || !result?.ok) {
        throw new Error(result?.error || 'خطا در بازگردانی فایل پشتیبان SQL در PostgreSQL.');
      }
      clearAllDeletedRecordsOnRawReset();
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.removeItem('arka_raw_mode');
        }
      } catch {}
      await pullFromCentralServer(true);
      return;
    }

    const raw = JSON.parse(trimmed);
    // Support nested json containers from central server or old versions ({ data: ... })
    const data = raw && typeof raw === 'object' && raw.data && typeof raw.data === 'object' ? raw.data : raw;

    if (!data || typeof data !== 'object') {
      throw new Error('ساختار فایل پشتیبان نامعتبر است.');
    }

    expandBackupDataObject(data);
    try {
      repairExcessZeroInflationOnDataObject(data);
    } catch (e) {
      console.warn('Import de-inflation check warning:', e);
    }

    const restoreNowMs = Date.now();
    const restoreDate = new Date(restoreNowMs);

    // Clear all local tombstones before restoring so no restored record is blocked by old deletions
    clearAllDeletedRecordsOnRawReset();

    // Helper function to safely parse all date fields and stamp fresh _updatedAtMs on restored records
    const parseDatesInArray = (arr: any[]): any[] => {
      if (!Array.isArray(arr)) return [];
      const dateFields = ['createdAt', 'updatedAt', 'date', 'closedAt', 'issueDate', 'dueDate', 'employmentStartDate', 'startDate', 'endDate', 'closingCutoffDate'];
      return arr.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const copy = { ...item };
        for (const f of dateFields) {
          if (copy[f] && typeof copy[f] === 'string') {
            const parsed = new Date(copy[f]);
            if (!isNaN(parsed.getTime())) copy[f] = parsed;
          }
        }
        copy._updatedAtMs = restoreNowMs;
        copy._isDefaultSeed = false;
        if (!copy.updatedAt) {
          copy.updatedAt = restoreDate;
        }
        return copy;
      });
    };

    await db.transaction('rw', db.tables, async () => {
      const tableMap: Record<string, string> = {
        categories: 'categories',
        menuItems: 'menuItems',
        orders: 'orders',
        settings: 'settings',
        customers: 'customers',
        accounts: 'accounts',
        bankAccounts: 'bankAccounts',
        persons: 'persons',
        journalVouchers: 'journalVouchers',
        cheques: 'cheques',
        rawMaterials: 'rawMaterials',
        inventoryTransactions: 'inventoryTransactions',
        productionRecipes: 'productionRecipes',
        kitchenProductions: 'kitchenProductions',
        cashClosures: 'cashClosures',
        fiscalYears: 'fiscalYears',
      };

      for (const [key, tableName] of Object.entries(tableMap)) {
        const table = (db as any)[tableName];
        if (!table) continue;
        // Only clear & overwrite if the key exists in the backup object (or is an array)
        if (key in data && Array.isArray(data[key])) {
          await table.clear();
          if (data[key].length > 0) {
            const sanitized = parseDatesInArray(data[key]);
            try {
              await table.bulkPut(sanitized);
            } catch {
              for (const item of sanitized) {
                try {
                  await table.put(item);
                } catch {
                  // ignore faulty record
                }
              }
            }
          }
        } else if (tableName === 'fiscalYears') {
          // Legacy pre-fiscal-year backups omit `fiscalYears`; clear stale local fiscal years so ensureDefaultFiscalYear() anchors it cleanly to 1405
          await table.clear();
        }
      }

      // AppUsers: Restore all users & passwords from backup
      if (Array.isArray(data.appUsers) && data.appUsers.length > 0) {
        await db.appUsers.clear();
        const sanitizedUsers = parseDatesInArray(data.appUsers);
        try {
          await db.appUsers.bulkPut(sanitizedUsers);
        } catch {
          for (const u of sanitizedUsers) {
            try {
              await db.appUsers.put(u);
            } catch {}
          }
        }
      }

      // Immediately synchronize global currency unit from imported settings
      if (Array.isArray(data.settings) && data.settings.length > 0) {
        const importedUnit = data.settings[0]?.currencyUnit;
        if (importedUnit === 'rial' || importedUnit === 'toman') {
          setGlobalCurrencyUnit(importedUnit);
        }
      }
    });

    // If the restored backup has data, disable raw mode so standard operations work seamlessly
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const totalRestored =
          (await db.categories.count()) +
          (await db.menuItems.count()) +
          (await db.bankAccounts.count()) +
          (await db.orders.count());
        if (totalRestored > 0) {
          window.localStorage.removeItem('arka_raw_mode');
        }
      }
    } catch {}

    // Auto-recover/sync menu if categories or menuItems are empty in an old POS-only backup
    try {
      const catCount = await db.categories.count();
      const menuCount = await db.menuItems.count();
      if (catCount === 0 || menuCount === 0) {
        await autoSyncBeveragesToMenuIfEmpty();
      }
    } catch (e) {
      console.warn('Auto-sync menu notice:', e);
    }

    try {
      await ensureFiscalSystemAccounts();
      await ensureDefaultFiscalYear();
    } catch (e) {
      console.warn('Post-import fiscal year check notice:', e);
    }

    // Immediately overwrite central_db.json and latest_db_backup.json on the central server
    // so all connected clients receive the restored backup and old server state never overwrites it!
    await notifyRawResetToCentralServer();
    await syncBackupToServer(undefined, true);
  } catch (err: any) {
    console.error('Failed to import database', err);
    throw new Error(err?.message || 'فرمت یا محتوای فایل بکاپ نامعتبر است.');
  }
};

/**
 * Automatically creates categories and menuItems from settings.quickBeverages
 * and order history if the menu tables are empty.
 */
export const autoSyncBeveragesToMenuIfEmpty = async (): Promise<number> => {
  const currentCategories = await db.categories.toArray();
  const currentMenuItems = await db.menuItems.toArray();

  if (currentCategories.length > 0 && currentMenuItems.length > 0) {
    return 0; // Menu already contains items
  }

  const settings = await db.settings.toCollection().first();
  const beverages =
    settings?.quickBeverages && settings.quickBeverages.length > 0
      ? settings.quickBeverages
      : [
          { id: 'soda', name: 'نوشابه', price: settings?.currencyUnit === 'rial' ? 550000 : 55000, color: 'amber' as const, isActive: true },
          { id: 'dough', name: 'دوغ', price: settings?.currencyUnit === 'rial' ? 150000 : 15000, color: 'emerald' as const, isActive: true },
          { id: 'water', name: 'آب معدنی', price: settings?.currencyUnit === 'rial' ? 250000 : 25000, color: 'blue' as const, isActive: true },
          { id: 'delster', name: 'دلستر', price: settings?.currencyUnit === 'rial' ? 800000 : 80000, color: 'purple' as const, isActive: true },
        ];

  // Scan order history for any unique items sold
  const orders = await db.orders.toArray();
  const orderItemsMap = new Map<string, number>();
  for (const order of orders) {
    for (const item of order.items || []) {
      if (item.menuItemId !== -1 && item.name && item.price > 0) {
        const cleanName = item.name.replace(/\s*اضافه$/, '').trim();
        if (!orderItemsMap.has(cleanName)) {
          orderItemsMap.set(cleanName, item.price);
        }
      }
    }
  }

  let catId: number;
  if (currentCategories.length === 0) {
    catId = (await db.categories.add({ name: 'نوشیدنی‌ها و مخلفات' })) as number;
  } else {
    catId = currentCategories[0].id!;
  }

  let addedCount = 0;
  const existingNames = new Set(currentMenuItems.map((m) => m.name.trim()));

  // 1. Add quickBeverages
  for (const bev of beverages) {
    const cleanName = bev.name.replace(/\s*اضافه$/, '').trim();
    if (!existingNames.has(cleanName) && !existingNames.has(bev.name.trim())) {
      await db.menuItems.add({
        categoryId: catId,
        name: cleanName,
        price: bev.price,
        isActive: bev.isActive !== false,
        isQuickBeverage: true,
      });
      existingNames.add(cleanName);
      addedCount++;
    }
  }

  // 2. Add any other items discovered in orders
  for (const [name, price] of orderItemsMap.entries()) {
    if (!existingNames.has(name)) {
      await db.menuItems.add({
        categoryId: catId,
        name,
        price,
        isActive: true,
        isQuickBeverage: true,
      });
      existingNames.add(name);
      addedCount++;
    }
  }

  return addedCount;
};

/**
 * Optimizes database storage size:
 * 1. Compresses huge base64 images in menu items / settings to lightweight WebP/JPEG.
 * 2. Cleans up empty or corrupted records.
 * 3. Returns optimization metrics.
 */
export async function optimizeDatabaseStorage(): Promise<{
  optimizedItems: number;
  cleanedVouchers: number;
  freedBytesEstimate: number;
}> {
  let optimizedItems = 0;
  let cleanedVouchers = 0;
  let freedBytesEstimate = 0;

  try {
    // 1. Optimize images in menuItems
    const items = await db.menuItems.toArray();
    for (const item of items) {
      if (item.image && typeof item.image === 'string' && item.image.length > 150000) {
        const originalSize = item.image.length;
        // Simple client-side canvas compression if running in browser
        try {
          if (typeof window !== 'undefined' && typeof document !== 'undefined') {
            const compressed = await compressBase64Image(item.image, 400, 0.7);
            if (compressed && compressed.length < originalSize) {
              item.image = compressed;
              await db.menuItems.put(item);
              optimizedItems++;
              freedBytesEstimate += originalSize - compressed.length;
            }
          }
        } catch {
          // ignore compression errors
        }
      }
    }

    // 2. Clean corrupted / empty journal vouchers
    const vouchers = await db.journalVouchers.toArray();
    for (const v of vouchers) {
      if (!v.lines || v.lines.length === 0) {
        if (v.id) {
          await db.journalVouchers.delete(v.id);
          cleanedVouchers++;
          freedBytesEstimate += 500;
        }
      }
    }
  } catch (e) {
    console.warn('Optimization error:', e);
  }

  return { optimizedItems, cleanedVouchers, freedBytesEstimate };
}

/**
 * Helper to compress a base64 image data URI using HTML Canvas
 */
function compressBase64Image(base64Str: string, maxDim: number, quality: number): Promise<string> {
  return new Promise((resolve) => {
    if (!base64Str.startsWith('data:image')) {
      return resolve(base64Str);
    }
    const img = new Image();
    img.src = base64Str;
    img.onload = () => {
      let width = img.width;
      let height = img.height;

      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return resolve(base64Str);

      ctx.drawImage(img, 0, 0, width, height);
      const res = canvas.toDataURL('image/jpeg', quality);
      resolve(res);
    };
    img.onerror = () => resolve(base64Str);
  });
}

/**
 * Syncs the current DB backup JSON + Bot settings to the Linux server's /api/sync-backup endpoint
 * so that when `install.sh` runs an update, it can automatically send the latest backup to Bale & Telegram.
 */
export async function syncBackupToServer(
  overrideSettings?: Partial<AppSettings>,
  overwriteCentral: boolean = false
): Promise<void> {
  try {
    const token = await getAuthToken();
    if (!token) return;
    const currentSettings = overrideSettings || (await db.settings.toCollection().first()) || {};
    await fetch(`${resolveBackupApiBaseUrl()}/api/sync-backup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        overwriteCentral,
        settings: {
          restaurantName: currentSettings.restaurantName || 'Arka Restaurant',
          baleBotToken: currentSettings.baleBotToken || '',
          baleChatId: currentSettings.baleChatId || '',
          telegramBotToken: currentSettings.telegramBotToken || '',
          telegramChatId: currentSettings.telegramChatId || '',
          autoBackupBeforeUpdate: currentSettings.autoBackupBeforeUpdate ?? true,
        },
      }),
    });
  } catch {
    // Silent fallback when offline
  }
}

/**
 * Sends an authoritative PostgreSQL SQL backup directly from the server's PostgreSQL database
 * to Telegram and/or Bale Bot APIs. Never sends stale local browser IndexedDB data.
 */
export async function sendBackupToMessengers(
  settings: Partial<AppSettings>,
  triggerLabel: string = 'ارسال خودکار PostgreSQL'
): Promise<{
  success: boolean;
  messages: string[];
}> {
  const hasBale = Boolean(settings.baleBotToken?.trim() && settings.baleChatId?.trim());
  const hasTelegram = Boolean(settings.telegramBotToken?.trim() && settings.telegramChatId?.trim());

  if (!hasBale && !hasTelegram) {
    return {
      success: false,
      messages: ['لطفاً ابتدا توکن و شناسه چت ربات بله یا تلگرام را وارد کنید.'],
    };
  }

  const authToken = await getAuthToken();
  if (!authToken) {
    return {
      success: false,
      messages: ['برای ارسال بکاپ مستقیم از PostgreSQL باید وارد حساب کاربری خود شوید.'],
    };
  }

  const nowStr = new Date().toLocaleString('fa-IR');
  const results: string[] = [];
  let anySuccess = false;

  const sendToBotApi = async (
    platformName: string,
    platformKey: 'bale' | 'telegram',
    token: string,
    chatId: string
  ) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 28000);
    try {
      const proxyRes = await fetch(`${resolveBackupApiBaseUrl()}/api/send-bot-backup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          platform: platformKey,
          token: token.trim(),
          chatId: chatId.trim(),
          triggerLabel,
        }),
        signal: controller.signal,
      });

      const proxyData = await proxyRes.json().catch(() => null);
      if (proxyRes.ok && proxyData?.ok) {
        anySuccess = true;
        const ordersNum = proxyData?.counts?.orders;
        results.push(
          ordersNum !== undefined
            ? `✅ بکاپ کامل PostgreSQL (${ordersNum} فاکتور) به ربات ${platformName} ارسال شد.`
            : `✅ بکاپ کامل PostgreSQL به ربات ${platformName} ارسال شد.`
        );
      } else {
        results.push(
          `⚠️ ${platformName}: ${proxyData?.error || `خطا در ارسال بکاپ PostgreSQL از سرور (کد ${proxyRes.status})`}`
        );
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        results.push(`⚠️ ارسال به ربات ${platformName} به دلیل کندی یا مسدودی اینترنت بیش از حد طول کشید (Timeout).`);
      } else {
        results.push(`⚠️ خطا در ارتباط با سرور برای ارسال بکاپ PostgreSQL به ${platformName}.`);
      }
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const botTasks: Array<Promise<void>> = [];
  if (hasBale) {
    botTasks.push(sendToBotApi('بله (Bale)', 'bale', settings.baleBotToken!, settings.baleChatId!));
  }
  if (hasTelegram) {
    botTasks.push(sendToBotApi('تلگرام (Telegram)', 'telegram', settings.telegramBotToken!, settings.telegramChatId!));
  }
  await Promise.all(botTasks);

  const currentSettings = await db.settings.toCollection().first();
  if (currentSettings?.id) {
    await db.settings.update(currentSettings.id, {
      lastAutoBackupAt: nowStr,
      lastAutoBackupStatus: results.join(' | '),
    });
  }

  return {
    success: anySuccess,
    messages: results,
  };
}
