import { asc, count, eq, inArray, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { db } from './index.ts';
import {
  accounts,
  appUsers,
  bankAccounts,
  cashClosures,
  categories,
  cheques,
  customers,
  dbMeta,
  fiscalYears,
  inventoryTransactions,
  journalVouchers,
  kitchenProductions,
  menuItems,
  orders,
  persons,
  productionRecipes,
  rawMaterials,
  settings,
  syncTombstones,
} from './schema.ts';
import { DEFAULT_CHART_OF_ACCOUNTS, repairExcessZeroInflationOnDataObject } from '../lib/accountingEngine.ts';

const META_KEY = 'primary';

function toDateOrNull(val: any): Date | null {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d;
}

function toDateOrNow(val: any): Date {
  return toDateOrNull(val) || new Date();
}

function toIntOrNull(val: any): number | null {
  if (val === undefined || val === null || val === '') return null;
  const n = Math.round(Number(val));
  return Number.isFinite(n) ? n : null;
}

function toIntZero(val: any): number {
  const n = Math.round(Number(val));
  return Number.isFinite(n) ? n : 0;
}

function toFloatZero(val: any): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function sanitizePersianText(val: any): string {
  if (val === undefined || val === null) return '';
  return String(val)
    .replace(/امیر\s*حسی\uFFFD+/g, 'امیر حسین')
    .replace(/مدیر\s*\uFFFD+ل/g, 'مدیر کل')
    .replace(/ورود\uFFFD+/g, 'ورودی')
    .replace(/نو\uFFFD+ابه/g, 'نوشابه')
    .replace(/\uFFFD+/g, '')
    .trim();
}

function normalizePinServer(raw: any): string {
  if (raw === undefined || raw === null) return '';
  return String(raw)
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10))
    .trim();
}

function extractUpdatedAtMs(item: any): number {
  if (!item || typeof item !== 'object') return 1;
  const rawMs = Number(item._updatedAtMs ?? item.updatedAtMs);
  if (Number.isFinite(rawMs) && rawMs > 0) return Math.round(rawMs);
  for (const field of ['updatedAt', 'createdAt', 'closedAt', 'date', 'issueDate']) {
    if (item[field]) {
      const t = new Date(item[field]).getTime();
      if (Number.isFinite(t) && t > 0) return t;
    }
  }
  return 1;
}

function getCanonicalKey(tableName: string, item: any): string {
  if (!item || typeof item !== 'object') return '';
  switch (tableName) {
    case 'orders':
      return String(item.invoiceNumber ?? item.id ?? '');
    case 'journalVouchers':
      return String(item.voucherNumber ?? item.id ?? '');
    case 'customers':
      return String(item.phone || item.id || '');
    case 'cashClosures':
      return String(item.dateLabel || item.closedAt || item.id || '');
    case 'kitchenProductions':
      return String(item.batchNumber ?? item.id ?? '');
    case 'appUsers':
      return String(item.username || item.id || '').trim().toLowerCase();
    case 'accounts':
      return String(item.code || item.id || '').trim();
    case 'productionRecipes':
      return String(item.menuItemId ?? item.id ?? '');
    case 'fiscalYears':
      return String(item.code || item.id || '');
    default:
      return String(item.id ?? item.name ?? '');
  }
}

let _schemaEnsurePromise: Promise<void> | null = null;
let _schemaVerifiedOnce = false;

const REQUIRED_TABLE_DDLS: Array<{ table: string; ddl: string }> = [
  {
    table: 'fiscal_years',
    ddl: `
      CREATE TABLE IF NOT EXISTS "fiscal_years" (
        "id" serial PRIMARY KEY,
        "code" text NOT NULL,
        "title" text NOT NULL,
        "start_date" timestamp NOT NULL,
        "end_date" timestamp NOT NULL,
        "status" text NOT NULL DEFAULT 'open',
        "is_closed" boolean NOT NULL DEFAULT false,
        "closed_at" timestamp,
        "closing_cutoff_date" timestamp,
        "closed_by_name" text,
        "closing_temp_voucher_id" integer,
        "closing_temp_voucher_number" integer,
        "closing_final_voucher_id" integer,
        "closing_final_voucher_number" integer,
        "opening_voucher_id" integer,
        "opening_voucher_number" integer,
        "next_fiscal_year_id" integer,
        "previous_fiscal_year_id" integer,
        "closing_summary" jsonb,
        "notes" text,
        "created_at" timestamp NOT NULL DEFAULT now(),
        "updated_at" timestamp DEFAULT now(),
        "updated_at_ms" bigint NOT NULL DEFAULT 1
      );
    `,
  },
  {
    table: 'sync_tombstones',
    ddl: `
      CREATE TABLE IF NOT EXISTS "sync_tombstones" (
        "table_name" text NOT NULL,
        "record_key" text NOT NULL,
        "deleted_at_ms" bigint NOT NULL,
        PRIMARY KEY ("table_name", "record_key")
      );
    `,
  },
  {
    table: 'db_meta',
    ddl: `
      CREATE TABLE IF NOT EXISTS "db_meta" (
        "key" text PRIMARY KEY,
        "rev" integer NOT NULL DEFAULT 1,
        "last_raw_reset_rev" integer NOT NULL DEFAULT 0,
        "updated_at" timestamp DEFAULT now()
      );
    `,
  },
];

const REQUIRED_COLUMNS: Array<{ table: string; column: string; typeSql: string }> = [
  { table: 'orders', column: 'self_service_half_price_guests', typeSql: 'integer' },
  { table: 'orders', column: 'self_service_half_price_unit_price', typeSql: 'bigint' },
  { table: 'orders', column: 'cogs_amount', typeSql: 'bigint' },
  { table: 'orders', column: 'fiscal_year_id', typeSql: 'integer' },
  { table: 'orders', column: 'updated_at', typeSql: 'timestamp DEFAULT now()' },
  { table: 'orders', column: 'updated_at_ms', typeSql: 'bigint NOT NULL DEFAULT 1' },
  { table: 'journal_vouchers', column: 'salary_period_key', typeSql: 'text' },
  { table: 'journal_vouchers', column: 'fiscal_year_id', typeSql: 'integer' },
  { table: 'journal_vouchers', column: 'updated_at', typeSql: 'timestamp DEFAULT now()' },
  { table: 'journal_vouchers', column: 'updated_at_ms', typeSql: 'bigint NOT NULL DEFAULT 1' },
  { table: 'cheques', column: 'fiscal_year_id', typeSql: 'integer' },
  { table: 'cheques', column: 'updated_at', typeSql: 'timestamp DEFAULT now()' },
  { table: 'cheques', column: 'updated_at_ms', typeSql: 'bigint NOT NULL DEFAULT 1' },
  { table: 'inventory_transactions', column: 'fiscal_year_id', typeSql: 'integer' },
  { table: 'inventory_transactions', column: 'updated_at', typeSql: 'timestamp DEFAULT now()' },
  { table: 'inventory_transactions', column: 'updated_at_ms', typeSql: 'bigint NOT NULL DEFAULT 1' },
  { table: 'kitchen_productions', column: 'fiscal_year_id', typeSql: 'integer' },
  { table: 'kitchen_productions', column: 'updated_at', typeSql: 'timestamp DEFAULT now()' },
  { table: 'kitchen_productions', column: 'updated_at_ms', typeSql: 'bigint NOT NULL DEFAULT 1' },
  { table: 'cash_closures', column: 'fiscal_year_id', typeSql: 'integer' },
  { table: 'cash_closures', column: 'updated_at', typeSql: 'timestamp DEFAULT now()' },
  { table: 'cash_closures', column: 'updated_at_ms', typeSql: 'bigint NOT NULL DEFAULT 1' },
  { table: 'settings', column: 'quick_beverages', typeSql: 'jsonb' },
  { table: 'settings', column: 'default_soda_price', typeSql: 'bigint NOT NULL DEFAULT 0' },
  { table: 'settings', column: 'default_dough_price', typeSql: 'bigint NOT NULL DEFAULT 0' },
  { table: 'settings', column: 'default_water_price', typeSql: 'bigint NOT NULL DEFAULT 0' },
  { table: 'settings', column: 'default_delster_price', typeSql: 'bigint NOT NULL DEFAULT 0' },
  { table: 'settings', column: 'terminal_role', typeSql: 'text' },
  { table: 'settings', column: 'central_server_address', typeSql: 'text' },
  { table: 'settings', column: 'require_login_on_start', typeSql: 'boolean NOT NULL DEFAULT true' },
  { table: 'settings', column: 'auto_backup_before_update', typeSql: 'boolean NOT NULL DEFAULT true' },
  { table: 'settings', column: 'hide_cost_price_from_kitchen', typeSql: 'boolean NOT NULL DEFAULT false' },
  { table: 'settings', column: 'central_license_info', typeSql: 'jsonb' },
  { table: 'settings', column: 'quick_beverages_currency_synced', typeSql: 'boolean DEFAULT true' },
  { table: 'settings', column: 'is_default_seed', typeSql: 'boolean DEFAULT false' },
  { table: 'persons', column: 'monthly_salary', typeSql: 'bigint DEFAULT 0' },
  { table: 'persons', column: 'employment_start_date', typeSql: 'timestamp' },
  { table: 'persons', column: 'accrue_current_month_immediately', typeSql: 'boolean DEFAULT true' },
  { table: 'bank_accounts', column: 'has_cheque_book', typeSql: 'boolean DEFAULT false' },
  { table: 'bank_accounts', column: 'cheque_book_series', typeSql: 'text' },
  { table: 'bank_accounts', column: 'cheque_book_pages', typeSql: 'integer DEFAULT 50' },
  { table: 'categories', column: 'is_default_seed', typeSql: 'boolean DEFAULT false' },
  { table: 'menu_items', column: 'is_quick_beverage', typeSql: 'boolean DEFAULT false' },
  { table: 'menu_items', column: 'is_default_seed', typeSql: 'boolean DEFAULT false' },
  { table: 'accounts', column: 'is_default_seed', typeSql: 'boolean DEFAULT false' },
  { table: 'app_users', column: 'is_default_seed', typeSql: 'boolean DEFAULT false' },
];

function isPgMissingColumnOrTableError(err: any): boolean {
  const code = err?.code || err?.cause?.code;
  if (code === '42703' || code === '42P01') return true;
  const msg = String(err?.cause?.message || err?.message || '');
  return msg.includes('does not exist');
}

async function runDdlWithOptionalAdminFallback(statements: string[]): Promise<void> {
  if (statements.length === 0) return;
  const adminStatements: string[] = [];

  for (const stmt of statements) {
    try {
      await db.execute(sql.raw(stmt));
    } catch (err: any) {
      const code = err?.code || err?.cause?.code;
      if (code === '42501') {
        adminStatements.push(stmt);
      } else {
        console.warn('DDL statement warning:', stmt.trim().split('\n')[0], err?.cause?.message || err?.message);
      }
    }
  }

  if (
    adminStatements.length > 0 &&
    process.env.SQL_HOST &&
    process.env.SQL_DB_NAME &&
    process.env.SQL_ADMIN_USER &&
    process.env.SQL_ADMIN_PASSWORD
  ) {
    const adminPool = new Pool({
      host: process.env.SQL_HOST,
      user: process.env.SQL_ADMIN_USER,
      password: process.env.SQL_ADMIN_PASSWORD,
      database: process.env.SQL_DB_NAME,
      max: 2,
      connectionTimeoutMillis: 10000,
    });
    try {
      for (const stmt of adminStatements) {
        try {
          await adminPool.query(stmt);
        } catch (err: any) {
          console.warn('Admin DDL statement warning:', stmt.trim().split('\n')[0], err?.message);
        }
      }
    } finally {
      await adminPool.end().catch(() => {});
    }
  }
}

export async function ensurePostgresFiscalSchema(forceRefresh: boolean = false): Promise<void> {
  if (_schemaVerifiedOnce && !forceRefresh) return;
  if (_schemaEnsurePromise && !forceRefresh) {
    return _schemaEnsurePromise;
  }

  const run = (async () => {
    try {
      // Inspect existing tables & columns first so restricted SQL_USER never fails unnecessarily on ALTER TABLE ownership
      const colsRes = await db.execute(
        sql.raw(
          `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`
        )
      );
      const rows: Array<{ table_name?: string; column_name?: string }> = Array.isArray((colsRes as any)?.rows)
        ? (colsRes as any).rows
        : Array.isArray(colsRes)
        ? (colsRes as any)
        : [];

      const existingColsByTable = new Map<string, Set<string>>();
      for (const r of rows) {
        if (!r?.table_name || !r?.column_name) continue;
        let set = existingColsByTable.get(r.table_name);
        if (!set) {
          set = new Set<string>();
          existingColsByTable.set(r.table_name, set);
        }
        set.add(r.column_name);
      }

      const ddlStatements: string[] = [];
      for (const tbl of REQUIRED_TABLE_DDLS) {
        if (!existingColsByTable.has(tbl.table)) {
          ddlStatements.push(tbl.ddl);
        }
      }
      for (const col of REQUIRED_COLUMNS) {
        const tblCols = existingColsByTable.get(col.table);
        if (tblCols && !tblCols.has(col.column)) {
          ddlStatements.push(`ALTER TABLE "${col.table}" ADD COLUMN IF NOT EXISTS "${col.column}" ${col.typeSql};`);
        }
      }

      if (ddlStatements.length > 0) {
        await runDdlWithOptionalAdminFallback(ddlStatements);
      }

      await ensureDefaultFiscalYearAndAccountsInPg(db);
      _schemaVerifiedOnce = true;
    } catch (error) {
      console.warn('ensurePostgresFiscalSchema warning:', error);
    } finally {
      _schemaEnsurePromise = null;
    }
  })();

  _schemaEnsurePromise = run;
  return run;
}

/**
 * Non-destructively identifies an existing production database (which has no fiscal_years rows yet)
 * as the single open Fiscal Year 1405 (سال مالی ۱۴۰۵) and ensures closing system accounts (302, 303, 399) exist.
 * Never alters, deletes, or overwrites any existing business data or customized chart of accounts.
 */
export async function ensureDefaultFiscalYearAndAccountsInPg(
  executor: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0] = db
): Promise<void> {
  const existingFys = await executor.select().from(fiscalYears);
  if (existingFys.length === 0) {
    // 1405/01/01 00:00:00 IRST (+03:30) = 2026-03-20T20:30:00.000Z
    // 1405/12/29 23:59:59.999 IRST (+03:30) = 2027-03-20T20:29:59.999Z
    await executor.insert(fiscalYears).values({
      code: '1405',
      title: 'سال مالی ۱۴۰۵',
      startDate: new Date('2026-03-20T20:30:00.000Z'),
      endDate: new Date('2027-03-20T20:29:59.999Z'),
      status: 'open',
      isClosed: false,
      notes: 'سال مالی جاری سیستم (شناسایی خودکار پایگاه داده)',
      createdAt: new Date(1),
      updatedAt: new Date(1),
      updatedAtMs: 1,
    });
  }

  // Ensure critical fiscal closing system accounts exist without touching customized accounts
  const criticalClosingCodes = new Set(['302', '303', '399']);
  for (const acc of DEFAULT_CHART_OF_ACCOUNTS) {
    if (!criticalClosingCodes.has(acc.code)) continue;
    await executor
      .insert(accounts)
      .values({
        code: acc.code,
        name: acc.name,
        type: acc.type,
        isSystem: true,
        description: acc.description || null,
        isDefaultSeed: true,
        updatedAt: new Date(1),
        updatedAtMs: 1,
      })
      .onConflictDoNothing({ target: accounts.code });
  }
}

export async function getDbMeta() {
  try {
    const rows = await db.select().from(dbMeta).where(eq(dbMeta.key, META_KEY));
    if (rows.length > 0) {
      return {
        rev: rows[0].rev,
        lastRawResetRev: rows[0].lastRawResetRev,
        updatedAt: rows[0].updatedAt,
      };
    }
    const inserted = await db
      .insert(dbMeta)
      .values({ key: META_KEY, rev: 1, lastRawResetRev: 0, updatedAt: new Date() })
      .onConflictDoNothing()
      .returning();
    if (inserted.length > 0) {
      return {
        rev: inserted[0].rev,
        lastRawResetRev: inserted[0].lastRawResetRev,
        updatedAt: inserted[0].updatedAt,
      };
    }
    return { rev: 1, lastRawResetRev: 0, updatedAt: new Date() };
  } catch (error) {
    console.error('Database query failed in getDbMeta:', error);
    throw new Error('Failed to load database revision metadata.', { cause: error });
  }
}

async function queryAllTablesForExport() {
  return Promise.all([
    getDbMeta(),
    db.select().from(settings).orderBy(asc(settings.id)),
    db.select().from(appUsers).orderBy(asc(appUsers.id)),
    db.select().from(categories).orderBy(asc(categories.id)),
    db.select().from(menuItems).orderBy(asc(menuItems.id)),
    db.select().from(customers).orderBy(asc(customers.id)),
    db.select().from(orders).orderBy(asc(orders.invoiceNumber)),
    db.select().from(accounts).orderBy(asc(accounts.code)),
    db.select().from(bankAccounts).orderBy(asc(bankAccounts.id)),
    db.select().from(persons).orderBy(asc(persons.id)),
    db.select().from(journalVouchers).orderBy(asc(journalVouchers.voucherNumber)),
    db.select().from(cheques).orderBy(asc(cheques.id)),
    db.select().from(rawMaterials).orderBy(asc(rawMaterials.id)),
    db.select().from(inventoryTransactions).orderBy(asc(inventoryTransactions.id)),
    db.select().from(productionRecipes).orderBy(asc(productionRecipes.id)),
    db.select().from(kitchenProductions).orderBy(asc(kitchenProductions.id)),
    db.select().from(cashClosures).orderBy(asc(cashClosures.id)),
    db.select().from(fiscalYears).orderBy(asc(fiscalYears.startDate)),
    db.select().from(syncTombstones),
  ]);
}

export async function exportFullDatabaseFromPg() {
  try {
    let queryResult;
    try {
      queryResult = await queryAllTablesForExport();
    } catch (err) {
      if (isPgMissingColumnOrTableError(err)) {
        await ensurePostgresFiscalSchema(true);
        queryResult = await queryAllTablesForExport();
      } else {
        throw err;
      }
    }

    const [
      meta,
      settingsRows,
      appUsersRows,
      categoriesRows,
      menuItemsRows,
      customersRows,
      ordersRows,
      accountsRows,
      bankAccountsRows,
      personsRows,
      vouchersRows,
      chequesRows,
      materialsRows,
      invTxRows,
      recipesRows,
      kitchenRows,
      closuresRows,
      fiscalYearRows,
      tombstoneRows,
    ] = queryResult;

    const deletedRecordsV3: Record<string, Record<string, number>> = {};
    for (const t of tombstoneRows) {
      if (!deletedRecordsV3[t.tableName]) deletedRecordsV3[t.tableName] = {};
      deletedRecordsV3[t.tableName][t.recordKey] = t.deletedAtMs;
    }

    const data = {
      version: 8,
      exportedAt: new Date().toISOString(),
      categories: categoriesRows.map((c) => ({
        id: c.id,
        name: c.name,
        _isDefaultSeed: c.isDefaultSeed ?? false,
        updatedAt: c.updatedAt,
        _updatedAtMs: c.updatedAtMs,
      })),
      menuItems: menuItemsRows.map((m) => ({
        id: m.id,
        categoryId: m.categoryId,
        name: m.name,
        price: m.price,
        isActive: m.isActive,
        image: m.image ?? undefined,
        isQuickBeverage: m.isQuickBeverage ?? false,
        _isDefaultSeed: m.isDefaultSeed ?? false,
        updatedAt: m.updatedAt,
        _updatedAtMs: m.updatedAtMs,
      })),
      orders: ordersRows.map((o) => ({
        id: o.id,
        invoiceNumber: o.invoiceNumber,
        createdAt: o.createdAt,
        customerPhone: o.customerPhone,
        customerName: o.customerName ?? undefined,
        customerSubscriptionCode: o.customerSubscriptionCode ?? undefined,
        customerAddress: o.customerAddress ?? undefined,
        items: o.items || [],
        subtotal: o.subtotal,
        discountType: o.discountType,
        discountValue: o.discountValue,
        taxEnabled: o.taxEnabled,
        taxPercentage: o.taxPercentage,
        taxAmount: o.taxAmount,
        total: o.total,
        status: o.status,
        invoiceMode: o.invoiceMode ?? 'self_service',
        selfServiceGuests: o.selfServiceGuests ?? undefined,
        selfServiceHalfPriceGuests: o.selfServiceHalfPriceGuests ?? undefined,
        selfServiceUnitPrice: o.selfServiceUnitPrice ?? undefined,
        selfServiceHalfPriceUnitPrice: o.selfServiceHalfPriceUnitPrice ?? undefined,
        selfServiceDrinkNote: o.selfServiceDrinkNote ?? undefined,
        paymentMethod: o.paymentMethod ?? undefined,
        bankId: o.bankId ?? undefined,
        bankName: o.bankName ?? undefined,
        cashAmount: o.cashAmount ?? undefined,
        cardAmount: o.cardAmount ?? undefined,
        personId: o.personId ?? undefined,
        cogsAmount: o.cogsAmount ?? undefined,
        fiscalYearId: o.fiscalYearId ?? undefined,
        updatedAt: o.updatedAt,
        _updatedAtMs: o.updatedAtMs,
      })),
      settings: settingsRows.map((s) => ({
        id: s.id,
        restaurantName: s.restaurantName,
        phone: s.phone,
        address: s.address,
        website: s.website,
        instagram: s.instagram,
        telegram: s.telegram,
        logoUrl: s.logoUrl,
        taxEnabled: s.taxEnabled,
        taxPercentage: s.taxPercentage,
        requireCustomerPhone: s.requireCustomerPhone,
        currencyUnit: s.currencyUnit as 'toman' | 'rial',
        selfServicePricePerPerson: s.selfServicePricePerPerson,
        selfServiceTitle: s.selfServiceTitle,
        defaultSodaPrice: s.defaultSodaPrice,
        defaultDoughPrice: s.defaultDoughPrice,
        defaultWaterPrice: s.defaultWaterPrice,
        defaultDelsterPrice: s.defaultDelsterPrice,
        quickBeverages: s.quickBeverages ?? [],
        defaultInvoiceMode: s.defaultInvoiceMode as 'self_service' | 'standard',
        lockSelfServiceMode: s.lockSelfServiceMode,
        autoPrintReceipt: s.autoPrintReceipt ?? false,
        printerName: s.printerName ?? undefined,
        printerPaperWidth: (s.printerPaperWidth as any) ?? undefined,
        terminalRole: (s.terminalRole as any) ?? undefined,
        centralServerAddress: s.centralServerAddress ?? undefined,
        autoBackupEnabled: s.autoBackupEnabled,
        autoBackupIntervalHours: s.autoBackupIntervalHours,
        telegramBotToken: s.telegramBotToken,
        telegramChatId: s.telegramChatId,
        baleBotToken: s.baleBotToken,
        baleChatId: s.baleChatId,
        lastAutoBackupAt: s.lastAutoBackupAt ?? undefined,
        lastAutoBackupStatus: s.lastAutoBackupStatus ?? undefined,
        isRawInitialized: s.isRawInitialized,
        requireLoginOnStart: s.requireLoginOnStart,
        autoBackupBeforeUpdate: s.autoBackupBeforeUpdate,
        hideCostPriceFromKitchen: s.hideCostPriceFromKitchen,
        centralLicenseInfo: s.centralLicenseInfo ?? undefined,
        _quickBeveragesCurrencySynced: s.quickBeveragesCurrencySynced ?? true,
        _isDefaultSeed: s.isDefaultSeed ?? false,
        updatedAt: s.updatedAt,
        _updatedAtMs: s.updatedAtMs,
      })),
      customers: customersRows.map((c) => ({
        id: c.id,
        phone: c.phone,
        name: c.name,
        subscriptionCode: c.subscriptionCode,
        address: c.address,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        _updatedAtMs: c.updatedAtMs,
      })),
      accounts: accountsRows.map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        type: a.type,
        isSystem: a.isSystem,
        description: a.description ?? undefined,
        _isDefaultSeed: a.isDefaultSeed ?? false,
        updatedAt: a.updatedAt,
        _updatedAtMs: a.updatedAtMs,
      })),
      bankAccounts: bankAccountsRows.map((b) => ({
        id: b.id,
        bankName: b.bankName,
        accountNumber: b.accountNumber,
        cardNumber: b.cardNumber,
        iban: b.iban ?? undefined,
        posTerminalId: b.posTerminalId ?? undefined,
        hasPos: b.hasPos ?? true,
        hasChequeBook: b.hasChequeBook ?? false,
        chequeBookSeries: b.chequeBookSeries ?? undefined,
        chequeBookPages: b.chequeBookPages ?? 50,
        initialBalance: b.initialBalance,
        currentBalance: b.currentBalance,
        isDefaultPos: b.isDefaultPos,
        isActive: b.isActive,
        updatedAt: b.updatedAt,
        _updatedAtMs: b.updatedAtMs,
      })),
      persons: personsRows.map((p) => ({
        id: p.id,
        name: p.name,
        role: p.role,
        phone: p.phone,
        code: p.code ?? undefined,
        address: p.address ?? undefined,
        description: p.description ?? undefined,
        initialBalance: p.initialBalance ?? 0,
        monthlySalary: p.monthlySalary ?? 0,
        employmentStartDate: p.employmentStartDate ?? undefined,
        accrueCurrentMonthImmediately: p.accrueCurrentMonthImmediately ?? true,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        _updatedAtMs: p.updatedAtMs,
      })),
      journalVouchers: vouchersRows.map((v) => ({
        id: v.id,
        voucherNumber: v.voucherNumber,
        date: v.date,
        description: v.description,
        type: v.type,
        referenceId: v.referenceId ?? undefined,
        salaryPeriodKey: v.salaryPeriodKey ?? undefined,
        bankId: v.bankId ?? undefined,
        bankName: v.bankName ?? undefined,
        lines: v.lines || [],
        totalAmount: v.totalAmount,
        fiscalYearId: v.fiscalYearId ?? undefined,
        updatedAt: v.updatedAt,
        _updatedAtMs: v.updatedAtMs,
      })),
      cheques: chequesRows.map((ch) => ({
        id: ch.id,
        chequeNumber: ch.chequeNumber,
        type: ch.type,
        amount: ch.amount,
        issueDate: ch.issueDate,
        dueDate: ch.dueDate,
        bankId: ch.bankId ?? undefined,
        bankName: ch.bankName,
        personId: ch.personId ?? undefined,
        personName: ch.personName,
        description: ch.description,
        status: ch.status,
        clearedAt: ch.clearedAt ?? undefined,
        fiscalYearId: ch.fiscalYearId ?? undefined,
        updatedAt: ch.updatedAt,
        _updatedAtMs: ch.updatedAtMs,
      })),
      rawMaterials: materialsRows.map((m) => ({
        id: m.id,
        name: m.name,
        unit: m.unit,
        unitsPerPackage: m.unitsPerPackage ?? undefined,
        currentQty: m.currentQty,
        minQty: m.minQty,
        avgCost: m.avgCost,
        lastPurchasePrice: m.lastPurchasePrice,
        updatedAt: m.updatedAt,
        _updatedAtMs: m.updatedAtMs,
      })),
      inventoryTransactions: invTxRows.map((tx) => ({
        id: tx.id,
        materialId: tx.materialId,
        materialName: tx.materialName,
        unit: tx.unit,
        date: tx.date,
        type: tx.type,
        quantity: tx.quantity,
        unitPrice: tx.unitPrice,
        totalPrice: tx.totalPrice,
        balanceQtyAfter: tx.balanceQtyAfter,
        balanceValueAfter: tx.balanceValueAfter,
        personId: tx.personId ?? undefined,
        personName: tx.personName ?? undefined,
        paymentMethod: tx.paymentMethod ?? undefined,
        bankName: tx.bankName ?? undefined,
        description: tx.description,
        fiscalYearId: tx.fiscalYearId ?? undefined,
        updatedAt: tx.updatedAt,
        _updatedAtMs: tx.updatedAtMs,
      })),
      productionRecipes: recipesRows.map((r) => ({
        id: r.id,
        menuItemId: r.menuItemId,
        menuItemName: r.menuItemName,
        ingredients: r.ingredients || [],
        laborCost: r.laborCost,
        overheadCost: r.overheadCost,
        packagingCost: r.packagingCost,
        notes: r.notes ?? undefined,
        updatedAt: r.updatedAt,
        _updatedAtMs: r.updatedAtMs,
      })),
      kitchenProductions: kitchenRows.map((kp) => ({
        id: kp.id,
        batchNumber: kp.batchNumber,
        createdAt: kp.createdAt,
        shiftLabel: kp.shiftLabel,
        chefName: kp.chefName,
        items: kp.items || [],
        materialConsumptions: kp.materialConsumptions || [],
        totalPortions: kp.totalPortions,
        totalMaterialsCost: kp.totalMaterialsCost,
        totalLaborAndOverheadCost: kp.totalLaborAndOverheadCost,
        totalBatchCost: kp.totalBatchCost,
        notes: kp.notes ?? undefined,
        fiscalYearId: kp.fiscalYearId ?? undefined,
        updatedAt: kp.updatedAt,
        _updatedAtMs: kp.updatedAtMs,
      })),
      cashClosures: closuresRows.map((cc) => ({
        id: cc.id,
        closedAt: cc.closedAt,
        dateLabel: cc.dateLabel,
        cashierName: cc.cashierName,
        totalSales: cc.totalSales,
        orderCount: cc.orderCount,
        selfServiceCount: cc.selfServiceCount,
        expectedCash: cc.expectedCash,
        actualCash: cc.actualCash,
        cashDiscrepancy: cc.cashDiscrepancy,
        totalCard: cc.totalCard,
        totalCredit: cc.totalCredit,
        bankBreakdown: cc.bankBreakdown || [],
        notes: cc.notes ?? undefined,
        fiscalYearId: cc.fiscalYearId ?? undefined,
        updatedAt: cc.updatedAt,
        _updatedAtMs: cc.updatedAtMs,
      })),
      fiscalYears: fiscalYearRows.map((fy) => ({
        id: fy.id,
        code: fy.code,
        title: fy.title,
        startDate: fy.startDate,
        endDate: fy.endDate,
        status: fy.status as 'open' | 'closed',
        isClosed: fy.isClosed,
        closedAt: fy.closedAt ?? undefined,
        closingCutoffDate: fy.closingCutoffDate ?? undefined,
        closedByName: fy.closedByName ?? undefined,
        closingTempVoucherId: fy.closingTempVoucherId ?? undefined,
        closingTempVoucherNumber: fy.closingTempVoucherNumber ?? undefined,
        closingFinalVoucherId: fy.closingFinalVoucherId ?? undefined,
        closingFinalVoucherNumber: fy.closingFinalVoucherNumber ?? undefined,
        openingVoucherId: fy.openingVoucherId ?? undefined,
        openingVoucherNumber: fy.openingVoucherNumber ?? undefined,
        nextFiscalYearId: fy.nextFiscalYearId ?? undefined,
        previousFiscalYearId: fy.previousFiscalYearId ?? undefined,
        closingSummary: fy.closingSummary ?? undefined,
        notes: fy.notes ?? undefined,
        createdAt: fy.createdAt,
        updatedAt: fy.updatedAt,
        _isDefaultSeed: !fy.isClosed && fy.status !== 'closed' && fy.updatedAtMs <= 1,
        _updatedAtMs: fy.updatedAtMs,
      })),
      appUsers: appUsersRows.map((u) => ({
        id: u.id,
        username: u.username,
        fullName: u.fullName,
        pin: u.pin,
        roleLabel: u.roleLabel,
        isAdmin: u.isAdmin,
        permissions: u.permissions || [],
        isActive: u.isActive,
        _isDefaultSeed: u.isDefaultSeed ?? false,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt,
        _updatedAtMs: u.updatedAtMs,
      })),
      deletedRecordsV3,
    };

    return { meta, data };
  } catch (error) {
    console.error('Database query failed in exportFullDatabaseFromPg:', error);
    throw new Error('Failed to export database from PostgreSQL.', { cause: error });
  }
}

export async function hasAnyBusinessDataInPg(): Promise<boolean> {
  try {
    const [orderRes, settingsRes, usersRes] = await Promise.all([
      db.select({ c: count() }).from(orders),
      db.select({ c: count() }).from(settings),
      db.select({ c: count() }).from(appUsers),
    ]);
    return (orderRes[0]?.c || 0) > 0 || (settingsRes[0]?.c || 0) > 0 || (usersRes[0]?.c || 0) > 0;
  } catch (error) {
    console.error('Database query failed in hasAnyBusinessDataInPg:', error);
    throw new Error('Failed to check database state.', { cause: error });
  }
}

async function applySnapshotUpsertInTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  rawData: any,
  options: { applyTombstones: boolean }
) {
  const data = JSON.parse(JSON.stringify(rawData || {}));
  repairExcessZeroInflationOnDataObject(data, undefined, Date.now());

  const existingFysBeforeTx = await tx.select().from(fiscalYears);
  const alreadyClosedFys = options.applyTombstones
    ? existingFysBeforeTx.filter((fy) => fy.isClosed || fy.status === 'closed')
    : [];

  const isTargetInClosedFy = (dateVal: any, fyId?: number | null): boolean => {
    if (alreadyClosedFys.length === 0) return false;
    if (fyId !== undefined && fyId !== null) {
      if (alreadyClosedFys.some((f) => f.id === Number(fyId))) return true;
    }
    const d = toDateOrNull(dateVal);
    if (!d) return false;
    const ms = d.getTime();
    return alreadyClosedFys.some((f) => {
      const startMs = new Date(f.startDate).getTime();
      const endMs = new Date(f.closingCutoffDate || f.endDate).getTime();
      return ms >= startMs && ms <= endMs;
    });
  };

  // 1. Sync tombstones & delete explicitly deleted records
  if (options.applyTombstones) {
    const delMap: Record<string, Record<string, number>> = {
      ...(data.deletedRecordsV3 && typeof data.deletedRecordsV3 === 'object' ? data.deletedRecordsV3 : {}),
    };
    for (const [tableName, keyMap] of Object.entries(delMap)) {
      if (!keyMap || typeof keyMap !== 'object') continue;
      for (const [recordKey, rawTs] of Object.entries(keyMap)) {
        const ts = toIntZero(rawTs);
        if (!recordKey || ts <= 0) continue;
        await tx
          .insert(syncTombstones)
          .values({ tableName, recordKey, deletedAtMs: ts })
          .onConflictDoUpdate({
            target: [syncTombstones.tableName, syncTombstones.recordKey],
            set: { deletedAtMs: ts },
          });
      }
    }

    // Apply deletions for all tombstoned tables (NEVER delete records in closed fiscal years or last active admin)
    const allTombstones = await tx.select().from(syncTombstones);
    const tbByTable = new Map<string, Map<string, number>>();
    for (const tb of allTombstones) {
      let tMap = tbByTable.get(tb.tableName);
      if (!tMap) {
        tMap = new Map<string, number>();
        tbByTable.set(tb.tableName, tMap);
      }
      const prev = tMap.get(tb.recordKey) || 0;
      if (tb.deletedAtMs > prev) {
        tMap.set(tb.recordKey, tb.deletedAtMs);
      }
    }

    const shouldDeleteByTombstone = (
      tableName: string,
      keys: (string | number | null | undefined)[],
      updatedAtMs: number
    ): boolean => {
      const tMap = tbByTable.get(tableName);
      if (!tMap || tMap.size === 0) return false;
      let maxDel = 0;
      for (const rawKey of keys) {
        if (rawKey === undefined || rawKey === null || rawKey === '') continue;
        const ts = tMap.get(String(rawKey)) || 0;
        if (ts > maxDel) maxDel = ts;
      }
      if (maxDel <= 0) return false;
      if (updatedAtMs <= 1) return maxDel > 1700000000000;
      return maxDel >= updatedAtMs;
    };

    if (tbByTable.has('orders')) {
      const existingOrders = await tx
        .select({
          id: orders.id,
          invoiceNumber: orders.invoiceNumber,
          createdAt: orders.createdAt,
          fiscalYearId: orders.fiscalYearId,
          updatedAtMs: orders.updatedAtMs,
        })
        .from(orders);
      for (const eo of existingOrders) {
        if (isTargetInClosedFy(eo.createdAt, eo.fiscalYearId)) continue;
        if (shouldDeleteByTombstone('orders', [String(eo.invoiceNumber), `id:${eo.id}`], eo.updatedAtMs)) {
          await tx.delete(orders).where(eq(orders.id, eo.id));
        }
      }
    }

    if (tbByTable.has('journalVouchers')) {
      const existingVouchers = await tx
        .select({
          id: journalVouchers.id,
          voucherNumber: journalVouchers.voucherNumber,
          date: journalVouchers.date,
          fiscalYearId: journalVouchers.fiscalYearId,
          updatedAtMs: journalVouchers.updatedAtMs,
        })
        .from(journalVouchers);
      for (const ev of existingVouchers) {
        if (isTargetInClosedFy(ev.date, ev.fiscalYearId)) continue;
        if (shouldDeleteByTombstone('journalVouchers', [String(ev.voucherNumber), `id:${ev.id}`], ev.updatedAtMs)) {
          await tx.delete(journalVouchers).where(eq(journalVouchers.id, ev.id));
        }
      }
    }

    if (tbByTable.has('inventoryTransactions')) {
      const exInv = await tx
        .select({
          id: inventoryTransactions.id,
          date: inventoryTransactions.date,
          fiscalYearId: inventoryTransactions.fiscalYearId,
          updatedAtMs: inventoryTransactions.updatedAtMs,
        })
        .from(inventoryTransactions);
      for (const r of exInv) {
        if (isTargetInClosedFy(r.date, r.fiscalYearId)) continue;
        if (shouldDeleteByTombstone('inventoryTransactions', [`id:${r.id}`, String(r.id)], r.updatedAtMs)) {
          await tx.delete(inventoryTransactions).where(eq(inventoryTransactions.id, r.id));
        }
      }
    }

    if (tbByTable.has('kitchenProductions')) {
      const exKpRows = await tx
        .select({
          id: kitchenProductions.id,
          batchNumber: kitchenProductions.batchNumber,
          createdAt: kitchenProductions.createdAt,
          fiscalYearId: kitchenProductions.fiscalYearId,
          updatedAtMs: kitchenProductions.updatedAtMs,
        })
        .from(kitchenProductions);
      for (const r of exKpRows) {
        if (isTargetInClosedFy(r.createdAt, r.fiscalYearId)) continue;
        if (shouldDeleteByTombstone('kitchenProductions', [`id:${r.id}`, String(r.id), String(r.batchNumber)], r.updatedAtMs)) {
          await tx.delete(kitchenProductions).where(eq(kitchenProductions.id, r.id));
        }
      }
    }

    if (tbByTable.has('cashClosures')) {
      const exCcRows = await tx
        .select({
          id: cashClosures.id,
          dateLabel: cashClosures.dateLabel,
          closedAt: cashClosures.closedAt,
          fiscalYearId: cashClosures.fiscalYearId,
          updatedAtMs: cashClosures.updatedAtMs,
        })
        .from(cashClosures);
      for (const r of exCcRows) {
        if (isTargetInClosedFy(r.closedAt, r.fiscalYearId)) continue;
        if (shouldDeleteByTombstone('cashClosures', [`id:${r.id}`, String(r.id), r.dateLabel], r.updatedAtMs)) {
          await tx.delete(cashClosures).where(eq(cashClosures.id, r.id));
        }
      }
    }

    if (tbByTable.has('cheques')) {
      const exChRows = await tx
        .select({
          id: cheques.id,
          chequeNumber: cheques.chequeNumber,
          issueDate: cheques.issueDate,
          fiscalYearId: cheques.fiscalYearId,
          updatedAtMs: cheques.updatedAtMs,
        })
        .from(cheques);
      for (const r of exChRows) {
        if (isTargetInClosedFy(r.issueDate, r.fiscalYearId)) continue;
        if (shouldDeleteByTombstone('cheques', [`id:${r.id}`, String(r.id), r.chequeNumber], r.updatedAtMs)) {
          await tx.delete(cheques).where(eq(cheques.id, r.id));
        }
      }
    }

    if (tbByTable.has('categories')) {
      const exCatRows = await tx.select({ id: categories.id, name: categories.name, updatedAtMs: categories.updatedAtMs }).from(categories);
      for (const r of exCatRows) {
        if (shouldDeleteByTombstone('categories', [`id:${r.id}`, String(r.id), `name:${r.name}`], r.updatedAtMs)) {
          await tx.delete(categories).where(eq(categories.id, r.id));
        }
      }
    }

    if (tbByTable.has('menuItems')) {
      const exMenuRows = await tx.select({ id: menuItems.id, name: menuItems.name, updatedAtMs: menuItems.updatedAtMs }).from(menuItems);
      for (const r of exMenuRows) {
        if (shouldDeleteByTombstone('menuItems', [`id:${r.id}`, String(r.id), `name:${r.name}`], r.updatedAtMs)) {
          await tx.delete(menuItems).where(eq(menuItems.id, r.id));
        }
      }
    }

    if (tbByTable.has('customers')) {
      const exCustRows = await tx.select({ id: customers.id, phone: customers.phone, name: customers.name, updatedAtMs: customers.updatedAtMs }).from(customers);
      for (const r of exCustRows) {
        if (shouldDeleteByTombstone('customers', [`id:${r.id}`, String(r.id), r.phone, `name:${r.name}`], r.updatedAtMs)) {
          await tx.delete(customers).where(eq(customers.id, r.id));
        }
      }
    }

    if (tbByTable.has('bankAccounts')) {
      const exBankRows = await tx.select({ id: bankAccounts.id, bankName: bankAccounts.bankName, updatedAtMs: bankAccounts.updatedAtMs }).from(bankAccounts);
      for (const r of exBankRows) {
        if (shouldDeleteByTombstone('bankAccounts', [`id:${r.id}`, String(r.id), `bank:${r.bankName}`], r.updatedAtMs)) {
          await tx.delete(bankAccounts).where(eq(bankAccounts.id, r.id));
        }
      }
    }

    if (tbByTable.has('persons')) {
      const exPersonRows = await tx.select({ id: persons.id, name: persons.name, role: persons.role, updatedAtMs: persons.updatedAtMs }).from(persons);
      for (const r of exPersonRows) {
        if (shouldDeleteByTombstone('persons', [`id:${r.id}`, String(r.id), `name:${r.name}`, `${r.name}_${r.role}`], r.updatedAtMs)) {
          await tx.delete(persons).where(eq(persons.id, r.id));
        }
      }
    }

    if (tbByTable.has('rawMaterials')) {
      const exMatRows = await tx.select({ id: rawMaterials.id, name: rawMaterials.name, updatedAtMs: rawMaterials.updatedAtMs }).from(rawMaterials);
      for (const r of exMatRows) {
        if (shouldDeleteByTombstone('rawMaterials', [`id:${r.id}`, String(r.id), `name:${r.name}`], r.updatedAtMs)) {
          await tx.delete(rawMaterials).where(eq(rawMaterials.id, r.id));
        }
      }
    }

    if (tbByTable.has('productionRecipes')) {
      const exRecRows = await tx.select({ id: productionRecipes.id, menuItemId: productionRecipes.menuItemId, menuItemName: productionRecipes.menuItemName, updatedAtMs: productionRecipes.updatedAtMs }).from(productionRecipes);
      for (const r of exRecRows) {
        if (shouldDeleteByTombstone('productionRecipes', [`id:${r.id}`, String(r.id), String(r.menuItemId), `name:${r.menuItemName}`], r.updatedAtMs)) {
          await tx.delete(productionRecipes).where(eq(productionRecipes.id, r.id));
        }
      }
    }

    if (tbByTable.has('appUsers')) {
      const exUserRows = await tx.select({ id: appUsers.id, username: appUsers.username, isAdmin: appUsers.isAdmin, isActive: appUsers.isActive, updatedAtMs: appUsers.updatedAtMs }).from(appUsers);
      let activeAdminCount = exUserRows.filter((u) => u.isAdmin && u.isActive !== false).length;
      for (const r of exUserRows) {
        if (shouldDeleteByTombstone('appUsers', [`id:${r.id}`, String(r.id), r.username], r.updatedAtMs)) {
          if (r.isAdmin && r.isActive !== false && activeAdminCount <= 1) {
            continue;
          }
          await tx.delete(appUsers).where(eq(appUsers.id, r.id));
          if (r.isAdmin && r.isActive !== false) activeAdminCount -= 1;
        }
      }
    }
  }

  // 1b. Fiscal Years
  if (Array.isArray(data.fiscalYears) && data.fiscalYears.length > 0) {
    const exFys = [...existingFysBeforeTx];
    for (const fy of data.fiscalYears) {
      if (!fy || !fy.title) continue;
      const code = String(fy.code || fy.id || '').trim();
      const title = sanitizePersianText(fy.title);
      const incMs = extractUpdatedAtMs(fy);
      const isIncSeed = Boolean(fy._isDefaultSeed) || incMs <= 1000;
      const match = exFys.find((x) => (fy.id && x.id === Number(fy.id)) || (code && x.code === code));

      // Server already has authoritative fiscal year(s) -> NEVER let a freshly booted client's
      // _isDefaultSeed fallback overwrite or inject an extra year.
      if (exFys.length > 0 && isIncSeed && options.applyTombstones) {
        continue;
      }
      if (match && isIncSeed) {
        continue;
      }
      if (match && options.applyTombstones && (match.isClosed || match.status === 'closed')) {
        // Never allow reopening an already-closed fiscal year via sync
        continue;
      }
      const isClosedVal = Boolean(fy.isClosed || fy.status === 'closed');
      const values = {
        code: code || String(Math.round(Date.now() / 1000)),
        title,
        startDate: toDateOrNow(fy.startDate),
        endDate: toDateOrNow(fy.endDate),
        status: isClosedVal ? 'closed' : 'open',
        isClosed: isClosedVal,
        closedAt: toDateOrNull(fy.closedAt),
        closingCutoffDate: toDateOrNull(fy.closingCutoffDate),
        closedByName: sanitizePersianText(fy.closedByName) || null,
        closingTempVoucherId: toIntOrNull(fy.closingTempVoucherId),
        closingTempVoucherNumber: toIntOrNull(fy.closingTempVoucherNumber),
        closingFinalVoucherId: toIntOrNull(fy.closingFinalVoucherId),
        closingFinalVoucherNumber: toIntOrNull(fy.closingFinalVoucherNumber),
        openingVoucherId: toIntOrNull(fy.openingVoucherId),
        openingVoucherNumber: toIntOrNull(fy.openingVoucherNumber),
        nextFiscalYearId: toIntOrNull(fy.nextFiscalYearId),
        previousFiscalYearId: toIntOrNull(fy.previousFiscalYearId),
        closingSummary: fy.closingSummary ?? null,
        notes: sanitizePersianText(fy.notes) || null,
        createdAt: toDateOrNow(fy.createdAt),
        updatedAt: toDateOrNow(fy.updatedAt),
        updatedAtMs: incMs,
      };
      if (match) {
        if (incMs >= match.updatedAtMs) {
          await tx.update(fiscalYears).set(values).where(eq(fiscalYears.id, match.id));
        }
      } else {
        const insertVals =
          fy.id && !exFys.some((x) => x.id === Number(fy.id)) ? { id: Number(fy.id), ...values } : values;
        const [ins] = await tx.insert(fiscalYears).values(insertVals).returning();
        if (ins) exFys.push(ins);
      }
    }
  }

  // 2. Settings (singleton id=1)
  if (Array.isArray(data.settings) && data.settings.length > 0) {
    const s = data.settings[0];
    const existingSettings = await tx.select().from(settings).where(eq(settings.id, 1));
    const incMs = extractUpdatedAtMs(s);
    const exMs = existingSettings[0]?.updatedAtMs || 0;
    const isIncSeed = Boolean(s._isDefaultSeed) || incMs <= 1000;
    const isExReal = existingSettings.length > 0 && !existingSettings[0].isDefaultSeed && exMs > 1000;

    if (!isIncSeed || !isExReal) {
      if (existingSettings.length === 0 || incMs >= exMs) {
        const ex = existingSettings[0];
        const values = {
          id: 1,
          restaurantName: sanitizePersianText(s.restaurantName) || ex?.restaurantName || '',
          phone: String(s.phone ?? ex?.phone ?? ''),
          address: sanitizePersianText(s.address) || ex?.address || '',
          website: String(s.website ?? ex?.website ?? ''),
          instagram: String(s.instagram ?? ex?.instagram ?? ''),
          telegram: String(s.telegram ?? ex?.telegram ?? ''),
          logoUrl: String(s.logoUrl || ex?.logoUrl || ''),
          taxEnabled: Boolean(s.taxEnabled ?? ex?.taxEnabled ?? false),
          taxPercentage: toFloatZero(s.taxPercentage ?? ex?.taxPercentage ?? 9),
          requireCustomerPhone: Boolean(s.requireCustomerPhone ?? ex?.requireCustomerPhone ?? false),
          currencyUnit:
            s.currencyUnit === 'toman' || s.currencyUnit === 'rial'
              ? s.currencyUnit
              : ex?.currencyUnit === 'toman'
              ? 'toman'
              : 'rial',
          selfServicePricePerPerson: toIntZero(s.selfServicePricePerPerson ?? ex?.selfServicePricePerPerson),
          selfServiceTitle: sanitizePersianText(s.selfServiceTitle) || ex?.selfServiceTitle || '',
          defaultSodaPrice: toIntZero(s.defaultSodaPrice ?? ex?.defaultSodaPrice),
          defaultDoughPrice: toIntZero(s.defaultDoughPrice ?? ex?.defaultDoughPrice),
          defaultWaterPrice: toIntZero(s.defaultWaterPrice ?? ex?.defaultWaterPrice),
          defaultDelsterPrice: toIntZero(s.defaultDelsterPrice ?? ex?.defaultDelsterPrice),
          quickBeverages: Array.isArray(s.quickBeverages) ? s.quickBeverages : ex?.quickBeverages ?? [],
          defaultInvoiceMode: String(s.defaultInvoiceMode || ex?.defaultInvoiceMode || 'self_service'),
          lockSelfServiceMode: Boolean(s.lockSelfServiceMode ?? ex?.lockSelfServiceMode ?? true),
          autoPrintReceipt: Boolean(s.autoPrintReceipt ?? ex?.autoPrintReceipt ?? false),
          printerName: s.printerName ?? ex?.printerName ?? null,
          printerPaperWidth: s.printerPaperWidth ?? ex?.printerPaperWidth ?? null,
          terminalRole: s.terminalRole ?? ex?.terminalRole ?? null,
          centralServerAddress: s.centralServerAddress ?? ex?.centralServerAddress ?? null,
          autoBackupEnabled: Boolean(s.autoBackupEnabled ?? ex?.autoBackupEnabled ?? false),
          autoBackupIntervalHours: Math.max(1, toIntZero(s.autoBackupIntervalHours ?? ex?.autoBackupIntervalHours ?? 1)),
          telegramBotToken: String(s.telegramBotToken || ex?.telegramBotToken || ''),
          telegramChatId: String(s.telegramChatId || ex?.telegramChatId || ''),
          baleBotToken: String(s.baleBotToken || ex?.baleBotToken || ''),
          baleChatId: String(s.baleChatId || ex?.baleChatId || ''),
          lastAutoBackupAt: sanitizePersianText(s.lastAutoBackupAt ?? ex?.lastAutoBackupAt) || null,
          lastAutoBackupStatus: sanitizePersianText(s.lastAutoBackupStatus ?? ex?.lastAutoBackupStatus) || null,
          isRawInitialized: Boolean(s.isRawInitialized ?? ex?.isRawInitialized ?? false),
          requireLoginOnStart: Boolean(s.requireLoginOnStart ?? ex?.requireLoginOnStart ?? true),
          autoBackupBeforeUpdate: Boolean(s.autoBackupBeforeUpdate ?? ex?.autoBackupBeforeUpdate ?? true),
          hideCostPriceFromKitchen: Boolean(s.hideCostPriceFromKitchen ?? ex?.hideCostPriceFromKitchen ?? false),
          centralLicenseInfo: s.centralLicenseInfo ?? ex?.centralLicenseInfo ?? null,
          quickBeveragesCurrencySynced: Boolean(s._quickBeveragesCurrencySynced ?? true),
          isDefaultSeed: Boolean(s._isDefaultSeed ?? false),
          updatedAt: toDateOrNow(s.updatedAt),
          updatedAtMs: Math.max(incMs, exMs),
        };
        await tx
          .insert(settings)
          .values(values)
          .onConflictDoUpdate({ target: settings.id, set: values });
      }
    }
  }

  // 3. Accounts (upsert by unique code, protecting existing accounts against _isDefaultSeed / stale client overwrites)
  if (Array.isArray(data.accounts)) {
    const existingAccounts = await tx.select().from(accounts);
    const existingAccByCode = new Map(existingAccounts.map((acc) => [String(acc.code).trim(), acc]));
    for (const a of data.accounts) {
      if (!a || !a.code) continue;
      const code = String(a.code).trim();
      const incMs = extractUpdatedAtMs(a);
      const isIncSeed = Boolean(a._isDefaultSeed) || incMs <= 1000;
      const exAcc = existingAccByCode.get(code);
      if (exAcc && options.applyTombstones && (isIncSeed || incMs < exAcc.updatedAtMs)) {
        continue;
      }
      await tx
        .insert(accounts)
        .values({
          code,
          name: sanitizePersianText(a.name),
          type: String(a.type || 'asset'),
          isSystem: Boolean(a.isSystem ?? true),
          description: sanitizePersianText(a.description) || null,
          isDefaultSeed: Boolean(a._isDefaultSeed ?? false),
          updatedAt: toDateOrNow(a.updatedAt),
          updatedAtMs: incMs,
        })
        .onConflictDoUpdate({
          target: accounts.code,
          set: {
            name: sanitizePersianText(a.name),
            type: String(a.type || 'asset'),
            description: sanitizePersianText(a.description) || null,
            isDefaultSeed: Boolean(a._isDefaultSeed ?? false),
            updatedAt: toDateOrNow(a.updatedAt),
            updatedAtMs: incMs,
          },
        });
    }
  }

  // 4. AppUsers (upsert by unique normalized username)
  if (Array.isArray(data.appUsers)) {
    for (const u of data.appUsers) {
      if (!u || !u.username) continue;
      const username = String(u.username).trim().toLowerCase();
      const existingU = await tx.select().from(appUsers).where(eq(appUsers.username, username));
      const incMs = extractUpdatedAtMs(u);
      const exMs = existingU[0]?.updatedAtMs || 0;
      if (existingU.length > 0 && (u._isDefaultSeed || incMs < exMs)) continue;
      const cleanName = sanitizePersianText(u.fullName) || username;
      const values = {
        username,
        fullName: cleanName,
        pin: normalizePinServer(u.pin) || '1234',
        roleLabel: sanitizePersianText(u.roleLabel) || 'کاربر',
        isAdmin: Boolean(u.isAdmin),
        permissions: Array.isArray(u.permissions) ? u.permissions.map(String) : [],
        isActive: u.isActive !== false,
        isDefaultSeed: Boolean(u._isDefaultSeed ?? false),
        createdAt: toDateOrNow(u.createdAt),
        updatedAt: toDateOrNow(u.updatedAt),
        updatedAtMs: Math.max(incMs, exMs),
      };
      await tx
        .insert(appUsers)
        .values(values)
        .onConflictDoUpdate({ target: appUsers.username, set: values });
    }
  }

  // 5. Categories
  if (Array.isArray(data.categories)) {
    const exCats = await tx.select().from(categories);
    for (const c of data.categories) {
      if (!c || !c.name) continue;
      const name = sanitizePersianText(c.name);
      const incMs = extractUpdatedAtMs(c);
      const match = exCats.find((x) => (c.id && x.id === Number(c.id)) || x.name === name);
      if (match) {
        if (incMs >= match.updatedAtMs) {
          await tx
            .update(categories)
            .set({ name, updatedAt: toDateOrNow(c.updatedAt), updatedAtMs: incMs })
            .where(eq(categories.id, match.id));
        }
      } else {
        const insertVals = c.id && !exCats.some((x) => x.id === Number(c.id))
          ? {
              id: Number(c.id),
              name,
              isDefaultSeed: Boolean(c._isDefaultSeed ?? false),
              updatedAt: toDateOrNow(c.updatedAt),
              updatedAtMs: incMs,
            }
          : {
              name,
              isDefaultSeed: Boolean(c._isDefaultSeed ?? false),
              updatedAt: toDateOrNow(c.updatedAt),
              updatedAtMs: incMs,
            };
        const [ins] = await tx.insert(categories).values(insertVals).returning();
        if (ins) exCats.push(ins);
      }
    }
  }

  // 6. Menu Items
  if (Array.isArray(data.menuItems)) {
    const exMenus = await tx.select().from(menuItems);
    for (const m of data.menuItems) {
      if (!m || !m.name) continue;
      const name = sanitizePersianText(m.name);
      const incMs = extractUpdatedAtMs(m);
      const match = exMenus.find((x) => (m.id && x.id === Number(m.id)) || x.name === name);
      const values = {
        categoryId: toIntZero(m.categoryId) || 1,
        name,
        price: toIntZero(m.price),
        isActive: m.isActive !== false,
        image: m.image ?? null,
        isQuickBeverage: Boolean(m.isQuickBeverage ?? false),
        isDefaultSeed: Boolean(m._isDefaultSeed ?? false),
        updatedAt: toDateOrNow(m.updatedAt),
        updatedAtMs: incMs,
      };
      if (match) {
        if (incMs >= match.updatedAtMs) {
          await tx.update(menuItems).set(values).where(eq(menuItems.id, match.id));
        }
      } else {
        const insertVals =
          m.id && !exMenus.some((x) => x.id === Number(m.id)) ? { id: Number(m.id), ...values } : values;
        const [ins] = await tx.insert(menuItems).values(insertVals).returning();
        if (ins) exMenus.push(ins);
      }
    }
  }

  // 7. Bank Accounts
  if (Array.isArray(data.bankAccounts)) {
    const exBanks = await tx.select().from(bankAccounts);
    for (const b of data.bankAccounts) {
      if (!b || !b.bankName) continue;
      const bankName = sanitizePersianText(b.bankName);
      const incMs = extractUpdatedAtMs(b);
      const match = exBanks.find(
        (x) =>
          (b.id && x.id === Number(b.id)) ||
          (x.bankName === bankName && (!b.cardNumber || x.cardNumber === b.cardNumber))
      );
      const values = {
        bankName,
        accountNumber: String(b.accountNumber || ''),
        cardNumber: String(b.cardNumber || ''),
        iban: b.iban ?? null,
        posTerminalId: b.posTerminalId ?? null,
        hasPos: b.hasPos !== false,
        hasChequeBook: Boolean(b.hasChequeBook ?? false),
        chequeBookSeries: b.chequeBookSeries ?? null,
        chequeBookPages: toIntZero(b.chequeBookPages ?? 50),
        initialBalance: toIntZero(b.initialBalance),
        currentBalance: toIntZero(b.currentBalance),
        isDefaultPos: Boolean(b.isDefaultPos ?? false),
        isActive: b.isActive !== false,
        updatedAt: toDateOrNow(b.updatedAt),
        updatedAtMs: incMs,
      };
      if (match) {
        if (incMs >= match.updatedAtMs) {
          await tx.update(bankAccounts).set(values).where(eq(bankAccounts.id, match.id));
        }
      } else {
        const [ins] = await tx
          .insert(bankAccounts)
          .values(b.id ? { id: Number(b.id), ...values } : values)
          .onConflictDoUpdate({ target: bankAccounts.id, set: values })
          .returning();
        if (ins) exBanks.push(ins);
      }
    }
  }

  // 8. Customers
  if (Array.isArray(data.customers)) {
    const exCust = await tx.select().from(customers);
    for (const c of data.customers) {
      if (!c) continue;
      const incMs = extractUpdatedAtMs(c);
      const match = exCust.find(
        (x) => (c.phone && x.phone === String(c.phone)) || (c.id && x.id === Number(c.id))
      );
      const values = {
        phone: String(c.phone || ''),
        name: sanitizePersianText(c.name) || 'مشتری',
        subscriptionCode: String(c.subscriptionCode || ''),
        address: sanitizePersianText(c.address),
        createdAt: toDateOrNow(c.createdAt),
        updatedAt: toDateOrNow(c.updatedAt),
        updatedAtMs: incMs,
      };
      if (match) {
        if (incMs >= match.updatedAtMs) {
          await tx.update(customers).set(values).where(eq(customers.id, match.id));
        }
      } else {
        const [ins] = await tx.insert(customers).values(values).returning();
        if (ins) exCust.push(ins);
      }
    }
  }

  // 9. Persons
  if (Array.isArray(data.persons)) {
    const exPersons = await tx.select().from(persons);
    for (const p of data.persons) {
      if (!p || !p.name) continue;
      const name = sanitizePersianText(p.name);
      const incMs = extractUpdatedAtMs(p);
      const match = exPersons.find((x) => (p.id && x.id === Number(p.id)) || x.name === name);
      const values = {
        name,
        role: String(p.role || 'supplier'),
        phone: String(p.phone || ''),
        code: p.code ?? null,
        address: sanitizePersianText(p.address) || null,
        description: sanitizePersianText(p.description) || null,
        initialBalance: toIntZero(p.initialBalance),
        monthlySalary: toIntZero(p.monthlySalary),
        employmentStartDate: toDateOrNull(p.employmentStartDate),
        accrueCurrentMonthImmediately: p.accrueCurrentMonthImmediately !== false,
        createdAt: toDateOrNow(p.createdAt),
        updatedAt: toDateOrNow(p.updatedAt),
        updatedAtMs: incMs,
      };
      if (match) {
        if (incMs >= match.updatedAtMs) {
          await tx.update(persons).set(values).where(eq(persons.id, match.id));
        }
      } else {
        const insertVals =
          p.id && !exPersons.some((x) => x.id === Number(p.id)) ? { id: Number(p.id), ...values } : values;
        const [ins] = await tx.insert(persons).values(insertVals).returning();
        if (ins) exPersons.push(ins);
      }
    }
  }

  // 10. Raw Materials
  if (Array.isArray(data.rawMaterials)) {
    const exMats = await tx.select().from(rawMaterials);
    for (const rm of data.rawMaterials) {
      if (!rm || !rm.name) continue;
      const name = sanitizePersianText(rm.name);
      const unit = sanitizePersianText(rm.unit) || 'عدد';
      const incMs = extractUpdatedAtMs(rm);
      const match = exMats.find((x) => (rm.id && x.id === Number(rm.id)) || (!rm.id && x.name === name));
      const values = {
        name,
        unit,
        unitsPerPackage: rm.unitsPerPackage !== undefined ? toFloatZero(rm.unitsPerPackage) : null,
        currentQty: toFloatZero(rm.currentQty),
        minQty: toFloatZero(rm.minQty),
        avgCost: toIntZero(rm.avgCost),
        lastPurchasePrice: toIntZero(rm.lastPurchasePrice),
        updatedAt: toDateOrNow(rm.updatedAt),
        updatedAtMs: incMs,
      };
      if (match) {
        if (incMs >= match.updatedAtMs) {
          await tx.update(rawMaterials).set(values).where(eq(rawMaterials.id, match.id));
        }
      } else {
        const insertVals =
          rm.id && !exMats.some((x) => x.id === Number(rm.id)) ? { id: Number(rm.id), ...values } : values;
        const [ins] = await tx.insert(rawMaterials).values(insertVals).returning();
        if (ins) exMats.push(ins);
      }
    }
  }

  // 11. Production Recipes
  if (Array.isArray(data.productionRecipes)) {
    for (const r of data.productionRecipes) {
      if (!r || !r.menuItemId) continue;
      const incMs = extractUpdatedAtMs(r);
      const values = {
        menuItemId: toIntZero(r.menuItemId),
        menuItemName: sanitizePersianText(r.menuItemName),
        ingredients: Array.isArray(r.ingredients) ? r.ingredients : [],
        laborCost: toIntZero(r.laborCost),
        overheadCost: toIntZero(r.overheadCost),
        packagingCost: toIntZero(r.packagingCost),
        notes: sanitizePersianText(r.notes) || null,
        updatedAt: toDateOrNow(r.updatedAt),
        updatedAtMs: incMs,
      };
      await tx
        .insert(productionRecipes)
        .values(values)
        .onConflictDoUpdate({ target: productionRecipes.menuItemId, set: values });
    }
  }

  // 12. Orders (BATCHED UPSERT BY invoiceNumber - NEVER DROPPING EXISTING ORDERS!)
  if (Array.isArray(data.orders) && data.orders.length > 0) {
    const incomingInvNums: number[] = Array.from(
      new Set<number>(
        data.orders
          .map((o: any) => toIntOrNull(o?.invoiceNumber))
          .filter((n: number | null): n is number => n !== null && n > 0)
      )
    );
    const existingOrderMap = new Map<number, { updatedAtMs: number; createdAt: Date; fiscalYearId: number | null }>();
    if (incomingInvNums.length > 0) {
      const existingRows = await tx
        .select({
          invoiceNumber: orders.invoiceNumber,
          createdAt: orders.createdAt,
          fiscalYearId: orders.fiscalYearId,
          updatedAtMs: orders.updatedAtMs,
        })
        .from(orders)
        .where(inArray(orders.invoiceNumber, incomingInvNums));
      for (const row of existingRows) {
        existingOrderMap.set(row.invoiceNumber, {
          updatedAtMs: row.updatedAtMs,
          createdAt: row.createdAt,
          fiscalYearId: row.fiscalYearId,
        });
      }
    }

    const toInsert: any[] = [];
    for (const o of data.orders) {
      const invNum = toIntOrNull(o?.invoiceNumber);
      if (!invNum || invNum <= 0) continue;
      const incMs = extractUpdatedAtMs(o);
      const exRow = existingOrderMap.get(invNum);
      const exMs = exRow?.updatedAtMs;
      const orderDate = toDateOrNow(o.createdAt);
      const orderFyId = toIntOrNull(o.fiscalYearId);

      if (
        exRow &&
        (isTargetInClosedFy(exRow.createdAt, exRow.fiscalYearId) || isTargetInClosedFy(orderDate, orderFyId))
      ) {
        continue;
      }
      if (!exRow && isTargetInClosedFy(orderDate, orderFyId)) {
        continue;
      }

      const cleanOrderRow = {
        invoiceNumber: invNum,
        createdAt: orderDate,
        customerPhone: String(o.customerPhone || ''),
        customerName: sanitizePersianText(o.customerName) || null,
        customerSubscriptionCode: o.customerSubscriptionCode ? String(o.customerSubscriptionCode) : null,
        customerAddress: sanitizePersianText(o.customerAddress) || null,
        items: Array.isArray(o.items) ? o.items : [],
        subtotal: toIntZero(o.subtotal),
        discountType: String(o.discountType || 'none'),
        discountValue: toIntZero(o.discountValue),
        taxEnabled: Boolean(o.taxEnabled),
        taxPercentage: toFloatZero(o.taxPercentage),
        taxAmount: toIntZero(o.taxAmount),
        total: toIntZero(o.total),
        status: String(o.status || 'paid'),
        invoiceMode: String(o.invoiceMode || 'self_service'),
        selfServiceGuests: toIntOrNull(o.selfServiceGuests),
        selfServiceHalfPriceGuests: toIntOrNull(o.selfServiceHalfPriceGuests),
        selfServiceUnitPrice: toIntOrNull(o.selfServiceUnitPrice),
        selfServiceHalfPriceUnitPrice: toIntOrNull(o.selfServiceHalfPriceUnitPrice),
        selfServiceDrinkNote: sanitizePersianText(o.selfServiceDrinkNote) || null,
        paymentMethod: o.paymentMethod ? String(o.paymentMethod) : null,
        bankId: toIntOrNull(o.bankId),
        bankName: sanitizePersianText(o.bankName) || null,
        cashAmount: toIntOrNull(o.cashAmount),
        cardAmount: toIntOrNull(o.cardAmount),
        personId: toIntOrNull(o.personId),
        cogsAmount: toIntOrNull(o.cogsAmount),
        fiscalYearId: orderFyId,
        updatedAt: toDateOrNow(o.updatedAt || o.createdAt),
        updatedAtMs: Math.max(incMs, exMs || 0),
      };

      if (exMs === undefined) {
        toInsert.push(cleanOrderRow);
      } else if (incMs >= exMs) {
        await tx
          .update(orders)
          .set(cleanOrderRow)
          .where(eq(orders.invoiceNumber, invNum));
      }
    }

    // Batch inserts in chunks of 250
    for (let i = 0; i < toInsert.length; i += 250) {
      const chunk = toInsert.slice(i, i + 250);
      await tx.insert(orders).values(chunk).onConflictDoNothing({ target: orders.invoiceNumber });
    }
  }

  // 13. Journal Vouchers (BATCHED UPSERT BY voucherNumber)
  if (Array.isArray(data.journalVouchers) && data.journalVouchers.length > 0) {
    const incomingVNums: number[] = Array.from(
      new Set<number>(
        data.journalVouchers
          .map((v: any) => toIntOrNull(v?.voucherNumber))
          .filter((n: number | null): n is number => n !== null && n > 0)
      )
    );
    const existingVMap = new Map<number, { updatedAtMs: number; date: Date; fiscalYearId: number | null }>();
    if (incomingVNums.length > 0) {
      const existingRows = await tx
        .select({
          voucherNumber: journalVouchers.voucherNumber,
          date: journalVouchers.date,
          fiscalYearId: journalVouchers.fiscalYearId,
          updatedAtMs: journalVouchers.updatedAtMs,
        })
        .from(journalVouchers)
        .where(inArray(journalVouchers.voucherNumber, incomingVNums));
      for (const row of existingRows) {
        existingVMap.set(row.voucherNumber, {
          updatedAtMs: row.updatedAtMs,
          date: row.date,
          fiscalYearId: row.fiscalYearId,
        });
      }
    }

    const toInsert: any[] = [];
    for (const v of data.journalVouchers) {
      const vNum = toIntOrNull(v?.voucherNumber);
      if (!vNum || vNum <= 0) continue;
      const incMs = extractUpdatedAtMs(v);
      const exRow = existingVMap.get(vNum);
      const exMs = exRow?.updatedAtMs;
      const vDate = toDateOrNow(v.date);
      const vFyId = toIntOrNull(v.fiscalYearId);

      if (
        exRow &&
        (isTargetInClosedFy(exRow.date, exRow.fiscalYearId) || isTargetInClosedFy(vDate, vFyId))
      ) {
        continue;
      }
      if (!exRow && isTargetInClosedFy(vDate, vFyId)) {
        continue;
      }

      const cleanVoucherRow = {
        voucherNumber: vNum,
        date: vDate,
        description: sanitizePersianText(v.description),
        type: String(v.type || 'auto_sale'),
        referenceId: toIntOrNull(v.referenceId),
        salaryPeriodKey: v.salaryPeriodKey ? String(v.salaryPeriodKey) : null,
        bankId: toIntOrNull(v.bankId),
        bankName: sanitizePersianText(v.bankName) || null,
        lines: Array.isArray(v.lines) ? v.lines : [],
        totalAmount: toIntZero(v.totalAmount),
        fiscalYearId: vFyId,
        updatedAt: toDateOrNow(v.updatedAt || v.date),
        updatedAtMs: Math.max(incMs, exMs || 0),
      };

      if (exMs === undefined) {
        toInsert.push(cleanVoucherRow);
      } else if (incMs >= exMs) {
        await tx
          .update(journalVouchers)
          .set(cleanVoucherRow)
          .where(eq(journalVouchers.voucherNumber, vNum));
      }
    }

    for (let i = 0; i < toInsert.length; i += 250) {
      const chunk = toInsert.slice(i, i + 250);
      await tx
        .insert(journalVouchers)
        .values(chunk)
        .onConflictDoNothing({ target: journalVouchers.voucherNumber });
    }
  }

  // 14. Inventory Transactions (upsert by existing id or composite signature)
  if (Array.isArray(data.inventoryTransactions) && data.inventoryTransactions.length > 0) {
    const exTxs = await tx
      .select({
        id: inventoryTransactions.id,
        materialId: inventoryTransactions.materialId,
        date: inventoryTransactions.date,
        type: inventoryTransactions.type,
        quantity: inventoryTransactions.quantity,
        description: inventoryTransactions.description,
        fiscalYearId: inventoryTransactions.fiscalYearId,
        updatedAtMs: inventoryTransactions.updatedAtMs,
      })
      .from(inventoryTransactions);

    const exById = new Map(exTxs.map((t) => [t.id, t]));
    const existingSig = new Set(
      exTxs.map(
        (t) => `${t.materialId}|${new Date(t.date).toISOString()}|${t.type}|${t.quantity}|${t.description}`
      )
    );

    const toInsert: any[] = [];
    for (const t of data.inventoryTransactions) {
      if (!t) continue;
      const d = toDateOrNow(t.date);
      const desc = sanitizePersianText(t.description);
      const matId = toIntZero(t.materialId);
      const qty = toFloatZero(t.quantity);
      const type = String(t.type || 'out_sale_bom');
      const sig = `${matId}|${d.toISOString()}|${type}|${qty}|${desc}`;
      const incMs = extractUpdatedAtMs(t);
      const txFyId = toIntOrNull(t.fiscalYearId);
      const matchById = t.id ? exById.get(Number(t.id)) : undefined;

      const values = {
        materialId: matId,
        materialName: sanitizePersianText(t.materialName) || 'کالا',
        unit: sanitizePersianText(t.unit) || 'عدد',
        date: d,
        type,
        quantity: qty,
        unitPrice: toIntZero(t.unitPrice),
        totalPrice: toIntZero(t.totalPrice),
        balanceQtyAfter: toFloatZero(t.balanceQtyAfter),
        balanceValueAfter: toIntZero(t.balanceValueAfter),
        personId: toIntOrNull(t.personId),
        personName: sanitizePersianText(t.personName) || null,
        paymentMethod: t.paymentMethod ? String(t.paymentMethod) : null,
        bankName: sanitizePersianText(t.bankName) || null,
        description: desc,
        fiscalYearId: txFyId,
        updatedAt: toDateOrNow(t.updatedAt || d),
        updatedAtMs: incMs,
      };

      if (matchById) {
        if (
          isTargetInClosedFy(matchById.date, matchById.fiscalYearId) ||
          isTargetInClosedFy(d, txFyId)
        ) {
          continue;
        }
        if (incMs >= matchById.updatedAtMs) {
          await tx.update(inventoryTransactions).set(values).where(eq(inventoryTransactions.id, matchById.id));
        }
        continue;
      }

      if (existingSig.has(sig)) continue;
      if (isTargetInClosedFy(d, txFyId)) continue;
      existingSig.add(sig);
      toInsert.push(values);
    }

    for (let i = 0; i < toInsert.length; i += 250) {
      await tx.insert(inventoryTransactions).values(toInsert.slice(i, i + 250));
    }
  }

  // 15. Cheques
  if (Array.isArray(data.cheques) && data.cheques.length > 0) {
    const exCh = await tx.select().from(cheques);
    for (const ch of data.cheques) {
      if (!ch || !ch.chequeNumber) continue;
      const num = String(ch.chequeNumber).trim();
      const incMs = extractUpdatedAtMs(ch);
      const match = exCh.find((x) => x.chequeNumber === num || (ch.id && x.id === Number(ch.id)));
      const values = {
        chequeNumber: num,
        type: String(ch.type || 'issued'),
        amount: toIntZero(ch.amount),
        issueDate: toDateOrNow(ch.issueDate),
        dueDate: toDateOrNow(ch.dueDate),
        bankId: toIntOrNull(ch.bankId),
        bankName: sanitizePersianText(ch.bankName),
        personId: toIntOrNull(ch.personId),
        personName: sanitizePersianText(ch.personName),
        description: sanitizePersianText(ch.description),
        status: String(ch.status || 'pending'),
        clearedAt: toDateOrNull(ch.clearedAt),
        fiscalYearId: toIntOrNull(ch.fiscalYearId),
        updatedAt: toDateOrNow(ch.updatedAt),
        updatedAtMs: incMs,
      };
      if (match) {
        if (incMs >= match.updatedAtMs) {
          await tx.update(cheques).set(values).where(eq(cheques.id, match.id));
        }
      } else {
        await tx.insert(cheques).values(values);
      }
    }
  }

  // 16. Kitchen Productions
  if (Array.isArray(data.kitchenProductions) && data.kitchenProductions.length > 0) {
    const exKp = await tx.select().from(kitchenProductions);
    for (const kp of data.kitchenProductions) {
      if (!kp) continue;
      const bNum = toIntZero(kp.batchNumber);
      const incMs = extractUpdatedAtMs(kp);
      const match = exKp.find((x) => (bNum > 0 && x.batchNumber === bNum) || (kp.id && x.id === Number(kp.id)));
      const kpDate = toDateOrNow(kp.createdAt);
      const kpFyId = toIntOrNull(kp.fiscalYearId);
      if (match && (isTargetInClosedFy(match.createdAt, match.fiscalYearId) || isTargetInClosedFy(kpDate, kpFyId))) {
        continue;
      }
      if (!match && isTargetInClosedFy(kpDate, kpFyId)) {
        continue;
      }
      const values = {
        batchNumber: bNum || 1,
        createdAt: kpDate,
        shiftLabel: sanitizePersianText(kp.shiftLabel),
        chefName: sanitizePersianText(kp.chefName),
        items: Array.isArray(kp.items) ? kp.items : [],
        materialConsumptions: Array.isArray(kp.materialConsumptions) ? kp.materialConsumptions : [],
        totalPortions: toIntZero(kp.totalPortions),
        totalMaterialsCost: toIntZero(kp.totalMaterialsCost),
        totalLaborAndOverheadCost: toIntZero(kp.totalLaborAndOverheadCost),
        totalBatchCost: toIntZero(kp.totalBatchCost),
        notes: sanitizePersianText(kp.notes) || null,
        fiscalYearId: kpFyId,
        updatedAt: toDateOrNow(kp.updatedAt),
        updatedAtMs: incMs,
      };
      if (match) {
        if (incMs >= match.updatedAtMs) {
          await tx.update(kitchenProductions).set(values).where(eq(kitchenProductions.id, match.id));
        }
      } else {
        await tx.insert(kitchenProductions).values(values);
      }
    }
  }

  // 17. Cash Closures (Z-Reports)
  if (Array.isArray(data.cashClosures) && data.cashClosures.length > 0) {
    const exCc = await tx.select().from(cashClosures);
    for (const cc of data.cashClosures) {
      if (!cc) continue;
      const closedAt = toDateOrNow(cc.closedAt);
      const dateLabel = sanitizePersianText(cc.dateLabel);
      const incMs = extractUpdatedAtMs(cc);
      const match = exCc.find(
        (x) =>
          (dateLabel && x.dateLabel === dateLabel && Math.abs(new Date(x.closedAt).getTime() - closedAt.getTime()) < 60000) ||
          (cc.id && x.id === Number(cc.id))
      );
      const ccFyId = toIntOrNull(cc.fiscalYearId);
      if (match && (isTargetInClosedFy(match.closedAt, match.fiscalYearId) || isTargetInClosedFy(closedAt, ccFyId))) {
        continue;
      }
      if (!match && isTargetInClosedFy(closedAt, ccFyId)) {
        continue;
      }
      const values = {
        closedAt,
        dateLabel,
        cashierName: sanitizePersianText(cc.cashierName),
        totalSales: toIntZero(cc.totalSales),
        orderCount: toIntZero(cc.orderCount),
        selfServiceCount: toIntZero(cc.selfServiceCount),
        expectedCash: toIntZero(cc.expectedCash),
        actualCash: toIntZero(cc.actualCash),
        cashDiscrepancy: toIntZero(cc.cashDiscrepancy),
        totalCard: toIntZero(cc.totalCard),
        totalCredit: toIntZero(cc.totalCredit),
        bankBreakdown: Array.isArray(cc.bankBreakdown) ? cc.bankBreakdown : [],
        notes: sanitizePersianText(cc.notes) || null,
        fiscalYearId: ccFyId,
        updatedAt: toDateOrNow(cc.updatedAt || closedAt),
        updatedAtMs: incMs,
      };
      if (match) {
        if (incMs >= match.updatedAtMs) {
          await tx.update(cashClosures).set(values).where(eq(cashClosures.id, match.id));
        }
      } else {
        await tx.insert(cashClosures).values(values);
      }
    }
  }
}

async function syncPgSequencesInTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0]
) {
  const serialTables = [
    'settings',
    'app_users',
    'categories',
    'menu_items',
    'customers',
    'orders',
    'fiscal_years',
    'accounts',
    'bank_accounts',
    'persons',
    'journal_vouchers',
    'cheques',
    'raw_materials',
    'inventory_transactions',
    'production_recipes',
    'kitchen_productions',
    'cash_closures',
  ];
  for (const tbl of serialTables) {
    await tx.execute(
      sql.raw(
        `SELECT setval(pg_get_serial_sequence('${tbl}', 'id'), COALESCE((SELECT MAX(id) FROM "${tbl}"), 1), true)`
      )
    );
  }
}

export async function syncDatabaseIntoPg(incomingData: any, clientRev: number = 0) {
  try {
    const meta = await getDbMeta();
    const serverHasData = await hasAnyBusinessDataInPg();

    const hasIncoming =
      incomingData &&
      typeof incomingData === 'object' &&
      ((Array.isArray(incomingData.orders) && incomingData.orders.length > 0) ||
        (Array.isArray(incomingData.settings) && incomingData.settings.length > 0) ||
        (Array.isArray(incomingData.journalVouchers) && incomingData.journalVouchers.length > 0) ||
        (Array.isArray(incomingData.menuItems) && incomingData.menuItems.length > 0) ||
        (Array.isArray(incomingData.categories) && incomingData.categories.length > 0) ||
        (Array.isArray(incomingData.bankAccounts) && incomingData.bankAccounts.length > 0) ||
        (Array.isArray(incomingData.cashClosures) && incomingData.cashClosures.length > 0) ||
        (Array.isArray(incomingData.appUsers) && incomingData.appUsers.length > 0) ||
        (Array.isArray(incomingData.customers) && incomingData.customers.length > 0) ||
        (Array.isArray(incomingData.persons) && incomingData.persons.length > 0) ||
        (Array.isArray(incomingData.rawMaterials) && incomingData.rawMaterials.length > 0) ||
        (Array.isArray(incomingData.inventoryTransactions) && incomingData.inventoryTransactions.length > 0) ||
        (Array.isArray(incomingData.productionRecipes) && incomingData.productionRecipes.length > 0) ||
        (Array.isArray(incomingData.kitchenProductions) && incomingData.kitchenProductions.length > 0) ||
        (Array.isArray(incomingData.cheques) && incomingData.cheques.length > 0) ||
        (Array.isArray(incomingData.fiscalYears) && incomingData.fiscalYears.length > 0) ||
        (Array.isArray(incomingData.accounts) && incomingData.accounts.length > 0) ||
        (incomingData.deletedRecordsV3 && Object.keys(incomingData.deletedRecordsV3).length > 0));

    if (serverHasData && !hasIncoming) {
      return { conflict: true, reason: 'EMPTY_CLIENT', rev: meta.rev };
    }

    if (meta.lastRawResetRev > 0 && clientRev > 0 && clientRev < meta.lastRawResetRev) {
      return { conflict: true, reason: 'OUTDATED_CLIENT', rev: meta.rev };
    }

    const nextRev = meta.rev + 1;
    await db.transaction(async (tx) => {
      await applySnapshotUpsertInTx(tx, incomingData, { applyTombstones: true });
      await syncPgSequencesInTx(tx);
      await tx
        .insert(dbMeta)
        .values({ key: META_KEY, rev: nextRev, lastRawResetRev: meta.lastRawResetRev, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: dbMeta.key,
          set: { rev: nextRev, updatedAt: new Date() },
        });
    });

    const exported = await exportFullDatabaseFromPg();
    return { conflict: false, rev: nextRev, data: exported.data };
  } catch (error) {
    console.error('Database query failed in syncDatabaseIntoPg:', error);
    throw new Error('Failed to synchronize database with PostgreSQL.', { cause: error });
  }
}

export async function rawResetDatabaseInPg(
  cleanData: any,
  options?: { explicitFactoryReset?: boolean }
) {
  try {
    const hasMeaningfulPayload =
      cleanData &&
      typeof cleanData === 'object' &&
      ((Array.isArray(cleanData.orders) && cleanData.orders.length > 0) ||
        (Array.isArray(cleanData.journalVouchers) && cleanData.journalVouchers.length > 0) ||
        (Array.isArray(cleanData.appUsers) && cleanData.appUsers.length > 0) ||
        (Array.isArray(cleanData.settings) && cleanData.settings.length > 0) ||
        (Array.isArray(cleanData.bankAccounts) && cleanData.bankAccounts.length > 0) ||
        (Array.isArray(cleanData.menuItems) && cleanData.menuItems.length > 0));

    if (!hasMeaningfulPayload && !options?.explicitFactoryReset) {
      throw new Error('از بازنشانی دیتابیس با فایل یا داده خالی جلوگیری شد.');
    }

    const meta = await getDbMeta();
    const nextRev = meta.rev + 1000;

    await db.transaction(async (tx) => {
      await tx.delete(syncTombstones);
      await tx.delete(orders);
      await tx.delete(fiscalYears);
      await tx.delete(journalVouchers);
      await tx.delete(inventoryTransactions);
      await tx.delete(kitchenProductions);
      await tx.delete(cashClosures);
      await tx.delete(cheques);
      await tx.delete(productionRecipes);
      await tx.delete(rawMaterials);
      await tx.delete(persons);
      await tx.delete(bankAccounts);
      await tx.delete(customers);
      await tx.delete(menuItems);
      await tx.delete(categories);
      await tx.delete(accounts);
      await tx.delete(appUsers);
      await tx.delete(settings);

      if (cleanData && typeof cleanData === 'object') {
        await applySnapshotUpsertInTx(tx, cleanData, { applyTombstones: false });
        await ensureDefaultFiscalYearAndAccountsInPg(tx);
        await syncPgSequencesInTx(tx);
      }

      await tx
        .insert(dbMeta)
        .values({ key: META_KEY, rev: nextRev, lastRawResetRev: nextRev, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: dbMeta.key,
          set: { rev: nextRev, lastRawResetRev: nextRev, updatedAt: new Date() },
        });
    });

    return { ok: true, rev: nextRev };
  } catch (error) {
    console.error('Database query failed in rawResetDatabaseInPg:', error);
    throw new Error('Failed to reset PostgreSQL database.', { cause: error });
  }
}

export async function seedMasterSnapshotIfEmpty(snapshot: any): Promise<{ seeded: boolean; orderCount: number }> {
  try {
    const alreadyHas = await hasAnyBusinessDataInPg();
    if (alreadyHas) {
      const [{ c }] = await db.select({ c: count() }).from(orders);
      return { seeded: false, orderCount: c };
    }

    await db.transaction(async (tx) => {
      await applySnapshotUpsertInTx(tx, snapshot, { applyTombstones: false });
      await syncPgSequencesInTx(tx);
      await tx
        .insert(dbMeta)
        .values({ key: META_KEY, rev: 100, lastRawResetRev: 0, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: dbMeta.key,
          set: { rev: 100, updatedAt: new Date() },
        });
    });

    const [{ c }] = await db.select({ c: count() }).from(orders);
    return { seeded: true, orderCount: c };
  } catch (error) {
    console.error('Database query failed in seedMasterSnapshotIfEmpty:', error);
    throw new Error('Failed to seed master database into PostgreSQL.', { cause: error });
  }
}

export async function updateServerLicenseInSettings(licenseRecord: Record<string, any>) {
  try {
    const meta = await getDbMeta();
    const existing = await db.select().from(settings).where(eq(settings.id, 1));
    if (existing.length > 0) {
      await db
        .update(settings)
        .set({
          centralLicenseInfo: licenseRecord,
          updatedAt: new Date(),
          updatedAtMs: Date.now(),
        })
        .where(eq(settings.id, 1));
      await db
        .update(dbMeta)
        .set({ rev: meta.rev + 1, updatedAt: new Date() })
        .where(eq(dbMeta.key, META_KEY));
    }
  } catch (error) {
    console.error('Database query failed in updateServerLicenseInSettings:', error);
  }
}

export async function updateAutoBackupStatusInPg(statusText: string, timestampLabel: string) {
  try {
    const existing = await db.select().from(settings).where(eq(settings.id, 1));
    if (existing.length > 0) {
      await db
        .update(settings)
        .set({
          lastAutoBackupAt: timestampLabel,
          lastAutoBackupStatus: statusText,
        })
        .where(eq(settings.id, 1));
    }
  } catch (error) {
    console.error('Failed to update auto-backup status in PostgreSQL:', error);
  }
}
