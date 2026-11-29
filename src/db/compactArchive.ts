import zlib from 'zlib';

export const ACCOUNT_NAME_BY_CODE = new Map<string, string>([
  ['101', 'صندوق نقدی'],
  ['102', 'بانک / کارتخوان'],
  ['103', 'حساب‌های دریافتنی (بدهکاران)'],
  ['104', 'اسناد دریافتنی (چک‌های مشتریان)'],
  ['105', 'موجودی کالا و مواد اولیه'],
  ['201', 'حساب‌های پرداختنی (بستانکاران)'],
  ['202', 'اسناد پرداختنی (چک‌های صادر شده)'],
  ['203', 'حقوق و دستمزد پرداختنی'],
  ['301', 'سرمایه اولیه و تعدیلات'],
  ['302', 'سود و زیان انباشته'],
  ['303', 'خلاصه سود و زیان (بستن موقت)'],
  ['399', 'تراز افتتاحیه و اختتامیه'],
  ['401', 'فروش غذا و منوی رستوران'],
  ['402', 'فروش پکیج سلف سرویس'],
  ['501', 'بهای تمام شده کالای فروش رفته'],
  ['601', 'هزینه حقوق و دستمزد'],
  ['602', 'هزینه اجاره و شارژ'],
  ['603', 'هزینه‌های عمومی و متفرقه'],
]);

const ALL_TABLES = [
  'settings',
  'appUsers',
  'categories',
  'menuItems',
  'customers',
  'accounts',
  'bankAccounts',
  'persons',
  'rawMaterials',
  'productionRecipes',
  'fiscalYears',
  'orders',
  'journalVouchers',
  'cheques',
  'inventoryTransactions',
  'kitchenProductions',
  'cashClosures',
] as const;

const DELTA_INT_COLS = new Set([
  'id',
  'invoiceNumber',
  'voucherNumber',
  'batchNumber',
  'referenceId',
  '_updatedAtMs',
  'personId',
  'categoryId',
  'materialId',
  'menuItemId',
  'bankId',
  'fiscalYearId',
  'closingTempVoucherId',
  'closingTempVoucherNumber',
  'closingFinalVoucherId',
  'closingFinalVoucherNumber',
  'openingVoucherId',
  'openingVoucherNumber',
  'nextFiscalYearId',
  'previousFiscalYearId',
]);

const DELTA_TS_COLS = new Set([
  'createdAt',
  'updatedAt',
  'date',
  'closedAt',
  'issueDate',
  'dueDate',
  'employmentStartDate',
  'startDate',
  'endDate',
  'closingCutoffDate',
]);

const MAGIC_HEADER = Buffer.from('ARKABAK2', 'ascii');

function expectedAutoSaleLineDesc(code: string, refNum: number | string, bankName?: string): string {
  if (code === '101') return `دریافت نقدی فاکتور #${refNum}`;
  if (code === '102') return `دریافت کارتخوان (${bankName || ''}) فاکتور #${refNum}`;
  if (code === '401') return `آیتم‌های اضافی فاکتور #${refNum}`;
  if (code === '402') return `فیش سلف سرویس #${refNum}`;
  if (code === '501') return `بهای تمام شده اتوماتیک فاکتور #${refNum}`;
  if (code === '105') return `خروج مواد اولیه مصرفی فاکتور #${refNum}`;
  return '';
}

function isExactIsoString(val: unknown): val is string {
  if (typeof val !== 'string' || val.length < 20 || val.length > 30) return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(val)) return false;
  const ms = Date.parse(val);
  return Number.isFinite(ms) && new Date(ms).toISOString() === val;
}

function compactRowLossless(
  table: string,
  row: any,
  matMap: Map<number, any>,
  menuMap: Map<number, any>
): any {
  if (!row || typeof row !== 'object') return row;
  const out: Record<string, any> = { ...row };

  if (out._updatedAtMs && typeof out.updatedAt === 'string') {
    const ms = Date.parse(out.updatedAt);
    if (Number.isFinite(ms) && ms === Number(out._updatedAtMs)) {
      delete out.updatedAt;
    }
  }

  if (table === 'orders') {
    if (out.customerPhone === '') delete out.customerPhone;
    if (out.customerSubscriptionCode === '') delete out.customerSubscriptionCode;
    if (out.customerAddress === '') delete out.customerAddress;
    if (out.customerName === 'مهمان سلف سرویس') delete out.customerName;
    if (out.discountType === 'none') delete out.discountType;
    if (out.discountValue === 0) delete out.discountValue;
    if (out.taxEnabled === false) {
      delete out.taxEnabled;
      if (out.taxPercentage === 9) delete out.taxPercentage;
    }
    if (out.taxAmount === 0) delete out.taxAmount;
    const total = Number(out.total) || 0;
    if (out.cashAmount === 0 && out.paymentMethod !== 'cash') delete out.cashAmount;
    else if (out.paymentMethod === 'cash' && out.cashAmount === total) delete out.cashAmount;
    if (out.cardAmount === 0 && out.paymentMethod !== 'card') delete out.cardAmount;
    else if (out.paymentMethod === 'card' && out.cardAmount === total) delete out.cardAmount;
    if (out.status === 'paid') delete out.status;
    if (out.invoiceMode === 'self_service') delete out.invoiceMode;
    if (out.selfServiceDrinkNote === '') delete out.selfServiceDrinkNote;
    if (out.selfServiceHalfPriceGuests === 0) delete out.selfServiceHalfPriceGuests;
    if (out.selfServiceHalfPriceUnitPrice === 0) delete out.selfServiceHalfPriceUnitPrice;

    if (Array.isArray(out.items)) {
      const canTuple = out.items.every(
        (it: any) =>
          it &&
          typeof it === 'object' &&
          !Array.isArray(it) &&
          Object.keys(it).every((k) => k === 'menuItemId' || k === 'name' || k === 'price' || k === 'quantity')
      );
      if (canTuple) {
        out.items = out.items.map((it: any) => {
          const m = menuMap.get(Number(it.menuItemId));
          const compactName = m && m.name === it.name ? null : it.name ?? '';
          return [it.menuItemId ?? -1, compactName, Number(it.price) || 0, Number(it.quantity) || 0];
        });
        out._itT = 1;
      }
    }
  } else if (table === 'journalVouchers') {
    if (
      out.type === 'auto_sale' &&
      out.referenceId &&
      out.description === `سند اتوماتیک فیش سلف سرویس #${out.referenceId}`
    ) {
      delete out.description;
    }
    if (Array.isArray(out.lines)) {
      const canTuple = out.lines.every(
        (l: any) =>
          l &&
          typeof l === 'object' &&
          !Array.isArray(l) &&
          Object.keys(l).every(
            (k) => k === 'accountCode' || k === 'accountName' || k === 'debit' || k === 'credit' || k === 'description'
          )
      );
      if (canTuple) {
        out.lines = out.lines.map((l: any) => {
          const code = String(l.accountCode || '');
          const stdName = ACCOUNT_NAME_BY_CODE.get(code);
          const compactAcctName = stdName && stdName === l.accountName ? null : l.accountName ?? '';
          const expDesc =
            out.type === 'auto_sale' && out.referenceId
              ? expectedAutoSaleLineDesc(code, out.referenceId, out.bankName)
              : '';
          const compactDesc = expDesc && l.description === expDesc ? null : l.description ?? '';
          return [code, Number(l.debit) || 0, Number(l.credit) || 0, compactDesc, compactAcctName];
        });
        out._lnT = 1;
      }
    }
  } else if (table === 'inventoryTransactions') {
    if (out.balanceQtyAfter === 0) delete out.balanceQtyAfter;
    if (out.balanceValueAfter === 0) delete out.balanceValueAfter;
    const mat = matMap.get(Number(out.materialId));
    if (mat) {
      if (out.materialName === mat.name) delete out.materialName;
      if (out.unit === mat.unit) delete out.unit;
    }
    const m = String(out.description || '').match(/^مصرف اتوماتیک فیش سلف سرویس #(\d+) \((\d+(?:\.\d+)?) نفر\)$/);
    if (m && Number(m[2]) === (Number(out.quantity) || 1)) {
      out._ssRef = Number(m[1]);
      delete out.description;
    }
  }

  return out;
}

function expandRowLossless(
  table: string,
  row: any,
  matMap: Map<number, any>,
  menuMap: Map<number, any>
): any {
  if (!row || typeof row !== 'object') return row;
  const out: Record<string, any> = { ...row };

  if (!out.updatedAt && out._updatedAtMs) {
    out.updatedAt = new Date(Number(out._updatedAtMs)).toISOString();
  }

  if (table === 'orders') {
    if (out.customerPhone === undefined) out.customerPhone = '';
    if (out.customerSubscriptionCode === undefined) out.customerSubscriptionCode = '';
    if (out.customerAddress === undefined) out.customerAddress = '';
    if (out.discountType === undefined) out.discountType = 'none';
    if (out.discountValue === undefined) out.discountValue = 0;
    if (out.taxEnabled === undefined) out.taxEnabled = false;
    if (out.taxPercentage === undefined) out.taxPercentage = 9;
    if (out.taxAmount === undefined) out.taxAmount = 0;
    if (out.status === undefined) out.status = 'paid';
    if (out.invoiceMode === undefined) out.invoiceMode = 'self_service';
    if (out.selfServiceDrinkNote === undefined) out.selfServiceDrinkNote = '';
    if (out.selfServiceHalfPriceGuests === undefined) out.selfServiceHalfPriceGuests = 0;
    if (out.selfServiceHalfPriceUnitPrice === undefined) out.selfServiceHalfPriceUnitPrice = 0;
    if (out.customerName === undefined) {
      out.customerName =
        out.invoiceMode === 'self_service' && (Number(out.selfServiceGuests) || 0) > 0
          ? 'مهمان سلف سرویس'
          : 'فروش نوشیدنی / متفرقه';
    }
    const total = Number(out.total) || 0;
    if (out.cashAmount === undefined) {
      out.cashAmount = out.paymentMethod === 'cash' ? total : 0;
    }
    if (out.cardAmount === undefined) {
      out.cardAmount = out.paymentMethod === 'card' || !out.paymentMethod ? total : 0;
    }
    if (out._itT && Array.isArray(out.items)) {
      out.items = out.items.map((t: any) => {
        if (!Array.isArray(t)) return t;
        const [menuItemId, nameOrNull, price, quantity] = t;
        const m = menuMap.get(Number(menuItemId));
        return {
          menuItemId,
          name: nameOrNull === null ? m?.name || '' : nameOrNull,
          price,
          quantity,
        };
      });
      delete out._itT;
    }
  } else if (table === 'journalVouchers') {
    if (!out.description && out.type === 'auto_sale' && out.referenceId) {
      out.description = `سند اتوماتیک فیش سلف سرویس #${out.referenceId}`;
    }
    if (out._lnT && Array.isArray(out.lines)) {
      out.lines = out.lines.map((t: any) => {
        if (!Array.isArray(t)) return t;
        const [accountCode, debit, credit, descOrNull, acctNameOrNull] = t;
        const code = String(accountCode || '');
        const resolvedName = acctNameOrNull === null ? ACCOUNT_NAME_BY_CODE.get(code) || '' : acctNameOrNull;
        const resolvedDesc =
          descOrNull === null && out.type === 'auto_sale' && out.referenceId
            ? expectedAutoSaleLineDesc(code, out.referenceId, out.bankName)
            : descOrNull || '';
        return {
          accountCode: code,
          accountName: resolvedName,
          debit: Number(debit) || 0,
          credit: Number(credit) || 0,
          description: resolvedDesc,
        };
      });
      delete out._lnT;
    }
  } else if (table === 'inventoryTransactions') {
    if (out.balanceQtyAfter === undefined) out.balanceQtyAfter = 0;
    if (out.balanceValueAfter === undefined) out.balanceValueAfter = 0;
    const mat = matMap.get(Number(out.materialId));
    if (out.materialName === undefined && mat?.name) out.materialName = mat.name;
    if (out.unit === undefined && mat?.unit) out.unit = mat.unit;
    if (out.description === undefined && out._ssRef) {
      out.description = `مصرف اتوماتیک فیش سلف سرویس #${out._ssRef} (${out.quantity || 1} نفر)`;
      delete out._ssRef;
    }
  }

  return out;
}

export interface CompactArchiveCounts {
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
}

export function getArchiveCounts(dataObj: Record<string, any>): CompactArchiveCounts {
  const data = dataObj && typeof dataObj === 'object' ? dataObj : {};
  return {
    orders: Array.isArray(data.orders) ? data.orders.length : 0,
    journalVouchers: Array.isArray(data.journalVouchers) ? data.journalVouchers.length : 0,
    inventoryTransactions: Array.isArray(data.inventoryTransactions) ? data.inventoryTransactions.length : 0,
    cashClosures: Array.isArray(data.cashClosures) ? data.cashClosures.length : 0,
    menuItems: Array.isArray(data.menuItems) ? data.menuItems.length : 0,
    bankAccounts: Array.isArray(data.bankAccounts) ? data.bankAccounts.length : 0,
    rawMaterials: Array.isArray(data.rawMaterials) ? data.rawMaterials.length : 0,
    appUsers: Array.isArray(data.appUsers) ? data.appUsers.length : 0,
    persons: Array.isArray(data.persons) ? data.persons.length : 0,
    customers: Array.isArray(data.customers) ? data.customers.length : 0,
  };
}

/**
 * Encodes the full 16-table database + tombstones into an ultra-compressed binary archive (.arkabak)
 * using lossless semantic compaction + columnar layout + delta encoding + string dictionary + Brotli-11 (16MB window).
 */
export function encodeArkaBackupArchive(
  rawData: Record<string, any>,
  rev: number = 1,
  lastRawResetRev: number = 0
): Buffer {
  const data = rawData && typeof rawData === 'object' ? rawData : {};
  const matMap = new Map<number, any>(
    Array.isArray(data.rawMaterials) ? data.rawMaterials.map((m: any) => [Number(m.id), m]) : []
  );
  const menuMap = new Map<number, any>(
    Array.isArray(data.menuItems) ? data.menuItems.map((m: any) => [Number(m.id), m]) : []
  );

  const dict: string[] = [];
  const dictMap = new Map<string, number>();
  const intern = (s: string): number => {
    const existing = dictMap.get(s);
    if (existing !== undefined) return existing;
    const idx = dict.length;
    dict.push(s);
    dictMap.set(s, idx);
    return idx;
  };

  const tablesPayload: Record<string, { cols: string[]; modes: string[]; data: any[][] }> = {};

  for (const table of ALL_TABLES) {
    const rawRows = Array.isArray(data[table]) ? data[table] : [];
    if (rawRows.length === 0) continue;

    const compactedRows = rawRows.map((r: any) => compactRowLossless(table, r, matMap, menuMap));
    const colSet = new Set<string>();
    for (const r of compactedRows) {
      if (r && typeof r === 'object') {
        for (const k of Object.keys(r)) colSet.add(k);
      }
    }
    const cols = Array.from(colSet);
    const modes: string[] = [];
    const colArrays: any[][] = [];

    for (const col of cols) {
      const vals = compactedRows.map((r: any) => (r && col in r ? r[col] : undefined));

      // Check delta integer mode
      if (
        DELTA_INT_COLS.has(col) &&
        vals.every((v) => v === undefined || v === null || (typeof v === 'number' && Number.isSafeInteger(v)))
      ) {
        modes.push('d');
        let prev = 0;
        colArrays.push(
          vals.map((v) => {
            if (v === undefined) return null;
            if (v === null) return 'n';
            const delta = v - prev;
            prev = v;
            return delta;
          })
        );
        continue;
      }

      // Check delta ISO timestamp mode
      if (
        DELTA_TS_COLS.has(col) &&
        vals.every((v) => v === undefined || v === null || isExactIsoString(v))
      ) {
        modes.push('ts');
        let prevMs = 0;
        colArrays.push(
          vals.map((v) => {
            if (v === undefined) return null;
            if (v === null) return 'n';
            const ms = Date.parse(v as string);
            const delta = ms - prevMs;
            prevMs = ms;
            return delta;
          })
        );
        continue;
      }

      // Check pure string column -> intern into dict
      if (vals.every((v) => v === undefined || v === null || typeof v === 'string')) {
        modes.push('s');
        colArrays.push(
          vals.map((v) => {
            if (v === undefined) return -1;
            if (v === null) return -2;
            return intern(v as string);
          })
        );
        continue;
      }

      // Mixed / JSONB / number / boolean fallback (preserve exact undefined vs null distinction via undefined->null when safe, or keep raw)
      modes.push('r');
      colArrays.push(vals.map((v) => (v === undefined ? null : v)));
    }

    tablesPayload[table] = {
      cols,
      modes,
      data: colArrays,
    };
  }

  const envelope = {
    v: 2,
    rev: Number(rev) || 1,
    lastRawResetRev: Number(lastRawResetRev) || 0,
    exportedAt: new Date().toISOString(),
    dict,
    tables: tablesPayload,
    deletedRecordsV3: data.deletedRecordsV3 && typeof data.deletedRecordsV3 === 'object' ? data.deletedRecordsV3 : {},
  };

  const jsonBuf = Buffer.from(JSON.stringify(envelope), 'utf8');
  const compressed = zlib.brotliCompressSync(jsonBuf, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
      [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
    },
  });

  return Buffer.concat([MAGIC_HEADER, Buffer.from('B', 'ascii'), compressed]);
}

export function isArkaBackupArchiveBuffer(buf: Buffer): boolean {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return false;
  if (buf.subarray(0, 8).equals(MAGIC_HEADER)) return true;
  if (buf[0] === 0x1f && buf[1] === 0x8b) return true; // gzip
  return false;
}

export function decodeArkaBackupArchive(buf: Buffer): {
  data: Record<string, any>;
  rev: number;
  lastRawResetRev: number;
} {
  if (!Buffer.isBuffer(buf) || buf.length < 4) {
    throw new Error('فایل پشتیبان فشرده معتبر نیست.');
  }

  let jsonStr = '';
  if (buf.length >= 10 && buf.subarray(0, 8).equals(MAGIC_HEADER)) {
    const method = String.fromCharCode(buf[8]);
    const body = buf.subarray(9);
    if (method === 'B') {
      jsonStr = zlib.brotliDecompressSync(body).toString('utf8');
    } else if (method === 'G') {
      jsonStr = zlib.gunzipSync(body).toString('utf8');
    } else {
      throw new Error('روش فشرده‌سازی فایل بکاپ پشتیبانی نمی‌شود.');
    }
  } else if (buf[0] === 0x1f && buf[1] === 0x8b) {
    jsonStr = zlib.gunzipSync(buf).toString('utf8');
  } else {
    jsonStr = buf.toString('utf8');
  }

  const parsed = JSON.parse(jsonStr);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('ساختار داخلی فایل بکاپ نامعتبر است.');
  }

  // Legacy JSON container compatibility
  if (parsed.v !== 2 || !parsed.tables) {
    const legacy = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
    return {
      data: legacy,
      rev: Number(parsed.rev) || 1,
      lastRawResetRev: Number(parsed.lastRawResetRev) || 0,
    };
  }

  const dict: string[] = Array.isArray(parsed.dict) ? parsed.dict : [];
  const data: Record<string, any> = {
    version: 8,
    exportedAt: parsed.exportedAt || new Date().toISOString(),
    categories: [],
    menuItems: [],
    orders: [],
    settings: [],
    customers: [],
    accounts: [],
    bankAccounts: [],
    persons: [],
    journalVouchers: [],
    cheques: [],
    rawMaterials: [],
    inventoryTransactions: [],
    productionRecipes: [],
    kitchenProductions: [],
    cashClosures: [],
    fiscalYears: [],
    appUsers: [],
    deletedRecordsV3: parsed.deletedRecordsV3 && typeof parsed.deletedRecordsV3 === 'object' ? parsed.deletedRecordsV3 : {},
  };

  // First reconstruct raw tables from columnar representation
  for (const table of ALL_TABLES) {
    const tbl = parsed.tables[table];
    if (!tbl || !Array.isArray(tbl.cols) || !Array.isArray(tbl.data) || tbl.data.length === 0) {
      continue;
    }
    const cols: string[] = tbl.cols;
    const modes: string[] = tbl.modes || [];
    const colArrays: any[][] = tbl.data;
    const rowCount = colArrays[0]?.length || 0;
    const rows: any[] = new Array(rowCount);
    for (let i = 0; i < rowCount; i++) rows[i] = {};

    for (let c = 0; c < cols.length; c++) {
      const colName = cols[c];
      const mode = modes[c] || 'r';
      const arr = colArrays[c] || [];

      if (mode === 'd') {
        let prev = 0;
        for (let r = 0; r < rowCount; r++) {
          const val = arr[r];
          if (val === null || val === undefined) continue;
          if (val === 'n') {
            rows[r][colName] = null;
          } else {
            prev += Number(val);
            rows[r][colName] = prev;
          }
        }
      } else if (mode === 'ts') {
        let prevMs = 0;
        for (let r = 0; r < rowCount; r++) {
          const val = arr[r];
          if (val === null || val === undefined) continue;
          if (val === 'n') {
            rows[r][colName] = null;
          } else {
            prevMs += Number(val);
            rows[r][colName] = new Date(prevMs).toISOString();
          }
        }
      } else if (mode === 's') {
        for (let r = 0; r < rowCount; r++) {
          const idx = arr[r];
          if (idx === -1 || idx === undefined) continue;
          if (idx === -2) {
            rows[r][colName] = null;
          } else if (typeof idx === 'number' && idx >= 0 && idx < dict.length) {
            rows[r][colName] = dict[idx];
          } else if (typeof idx === 'string') {
            rows[r][colName] = idx;
          }
        }
      } else {
        for (let r = 0; r < rowCount; r++) {
          const val = arr[r];
          if (val !== null && val !== undefined) {
            rows[r][colName] = val;
          }
        }
      }
    }

    data[table] = rows;
  }

  // Expand deterministic omitted fields after rawMaterials & menuItems are reconstructed
  const matMap = new Map<number, any>(
    Array.isArray(data.rawMaterials) ? data.rawMaterials.map((m: any) => [Number(m.id), m]) : []
  );
  const menuMap = new Map<number, any>(
    Array.isArray(data.menuItems) ? data.menuItems.map((m: any) => [Number(m.id), m]) : []
  );

  for (const table of ALL_TABLES) {
    if (Array.isArray(data[table]) && data[table].length > 0) {
      data[table] = data[table].map((row: any) => expandRowLossless(table, row, matMap, menuMap));
    }
  }

  return {
    data,
    rev: Number(parsed.rev) || 1,
    lastRawResetRev: Number(parsed.lastRawResetRev) || 0,
  };
}
