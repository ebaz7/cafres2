const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');

const DIST_DIR = process.env.ARKA_DIST_DIR || path.join(__dirname, 'dist');
const DATA_DIR = process.env.ARKA_DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'central_db.json');
const LICENSE_FILE = path.join(DATA_DIR, 'server_license.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

const MASTER_SECRET_SALT = 'ARKA_POS_OFFLINE_SECRET_SALT_2026_x987654321_REST_SYS';
const MASTER_EMERGENCY_KEY = 'ARKA-9999-MASTER-OVERRIDE-KEY';

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
if (!fs.existsSync(BACKUP_DIR)) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

/**
 * Resolves the primary default Windows backup directory:
 * e.g. %USERPROFILE%\Documents\Arka_POS_Backups (or Desktop\Arka_POS_Backups)
 */
function getDefaultUserBackupDir() {
  const homeDir = os.homedir ? os.homedir() : process.env.USERPROFILE || process.env.HOME || '';
  if (!homeDir) return BACKUP_DIR;
  const docsDir = path.join(homeDir, 'Documents');
  if (fs.existsSync(docsDir)) {
    const arkaDocs = path.join(docsDir, 'Arka_POS_Backups');
    try {
      if (!fs.existsSync(arkaDocs)) fs.mkdirSync(arkaDocs, { recursive: true });
      return arkaDocs;
    } catch {
      return BACKUP_DIR;
    }
  }
  return BACKUP_DIR;
}

let hasTriggeredExitBackup = false;

function writePostgresSnapshotToLocalPg(parsedObj, revNum) {
  const dbUrl = process.env.DATABASE_URL || '';
  if (!dbUrl) return;
  try {
    const { Pool } = require('pg');
    if (!global.__arkaPgPool) {
      global.__arkaPgPool = new Pool({ connectionString: dbUrl, max: 3 });
    }
    const pool = global.__arkaPgPool;
    const schemaPath = path.join(__dirname, 'windows-installer', 'init-schema.sql');
    const bootstrapPromise = (async () => {
      if (!global.__arkaPgSchemaApplied && fs.existsSync(schemaPath)) {
        const ddl = fs.readFileSync(schemaPath, 'utf8');
        await pool.query(ddl);
        global.__arkaPgSchemaApplied = true;
      }
      await pool.query(
        'CREATE TABLE IF NOT EXISTS "arka_snapshot_store" ("id" integer PRIMARY KEY, "rev" bigint NOT NULL, "payload" jsonb NOT NULL, "updated_at" timestamptz DEFAULT now())'
      );
      await pool.query(
        'INSERT INTO "arka_snapshot_store" ("id", "rev", "payload", "updated_at") VALUES (1, $1, $2::jsonb, now()) ON CONFLICT ("id") DO UPDATE SET "rev" = EXCLUDED."rev", "payload" = EXCLUDED."payload", "updated_at" = now()',
        [Number(revNum) || 1, JSON.stringify(parsedObj)]
      );
    })();
    bootstrapPromise.catch(() => {});
  } catch {
    // pg driver optional in zero-dependency portable mode
  }
}

/**
 * Automatically creates timestamped PostgreSQL .sql backups in both default Windows Documents folder
 * and local data/backups directory, rotating older backups so disk never fills up.
 */
function pruneOldServerBackupsCjs() {
  const targets = [BACKUP_DIR, getDefaultUserBackupDir(), DATA_DIR];
  const nowMs = Date.now();
  const maxAgeMs = 7 * 24 * 3600 * 1000; // 7 days

  for (const dir of targets) {
    if (!fs.existsSync(dir)) continue;
    try {
      const files = fs.readdirSync(dir);
      for (const f of files) {
        if (
          !(f.startsWith('arka_') || f.startsWith('arka_backup_') || f.startsWith('arka_pg_autobackup_'))
        ) {
          continue;
        }
        const filePath = path.join(dir, f);
        try {
          const stat = fs.statSync(filePath);
          if (stat.isFile()) {
            const age = nowMs - stat.mtimeMs;
            if (age > maxAgeMs || (f.endsWith('.sql') && !f.includes('latest'))) {
              fs.unlinkSync(filePath);
            }
          }
        } catch {}
      }

      // Keep max 10 recent .arkabak backups per directory
      const arkabakFiles = fs
        .readdirSync(dir)
        .filter((f) => f.startsWith('arka_backup_') && f.endsWith('.arkabak'))
        .map((f) => ({ path: path.join(dir, f), time: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.time - a.time);

      if (arkabakFiles.length > 10) {
        for (let i = 10; i < arkabakFiles.length; i++) {
          try {
            fs.unlinkSync(arkabakFiles[i].path);
          } catch {}
        }
      }
    } catch {}
  }
}

/**
 * Automatically creates timestamped PostgreSQL backups in both default Windows Documents folder
 * and local data/backups directory, rotating older backups so disk never fills up.
 */
function triggerServerSideAutoBackup(reason = 'exit') {
  if (!fs.existsSync(DB_FILE)) return [];
  try {
    pruneOldServerBackupsCjs();
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    repairExcessZeroInflationOnDataObject(parsed, Date.now());

    const revNum = typeof currentRev === 'number' ? currentRev : 1;
    const archiveBuf = encodeArkaBackupArchiveCjs(parsed, revNum, typeof lastRawResetRev === 'number' ? lastRawResetRev : 0);
    const dateStr = new Date().toISOString().replace(/[:.]/g, '-');
    const safeReason = String(reason || 'auto').replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileName = `arka_backup_${dateStr}_${safeReason}.arkabak`;

    const savedPaths = [];
    const targets = [BACKUP_DIR, getDefaultUserBackupDir()];
    const uniqueTargets = Array.from(new Set(targets)).filter(Boolean);

    for (const targetDir of uniqueTargets) {
      try {
        if (!fs.existsSync(targetDir)) {
          fs.mkdirSync(targetDir, { recursive: true });
        }
        const filePath = path.join(targetDir, fileName);
        fs.writeFileSync(filePath, archiveBuf);
        savedPaths.push(filePath);

        fs.writeFileSync(path.join(targetDir, 'latest_pg_backup.arkabak'), archiveBuf);
        try {
          const oldSql = path.join(targetDir, 'latest_pg_backup.sql');
          if (fs.existsSync(oldSql)) fs.unlinkSync(oldSql);
        } catch {}

        // Rotate: keep the last 10 ultra-compressed backups in this folder
        const existingFiles = fs.readdirSync(targetDir)
          .filter((f) => f.startsWith('arka_backup_') && f.endsWith('.arkabak'))
          .map((f) => ({ name: f, path: path.join(targetDir, f), time: fs.statSync(path.join(targetDir, f)).mtimeMs }))
          .sort((a, b) => b.time - a.time);

        if (existingFiles.length > 10) {
          for (let i = 10; i < existingFiles.length; i++) {
            try { fs.unlinkSync(existingFiles[i].path); } catch {}
          }
        }
      } catch (e) {
        console.warn('[-] Compact backup write to directory error:', targetDir, e.message);
      }
    }
    console.log(`[✔] Compact Auto-backup (.arkabak, ${(archiveBuf.length / 1024).toFixed(1)} KB) on ${reason} completed: ${savedPaths.join(' , ')}`);
    return savedPaths;
  } catch (err) {
    console.warn('[-] Compact Auto-backup error:', err.message);
    return [];
  }
}

// Hook process exit events so server shutdown automatically saves backup to default folder
['SIGINT', 'SIGTERM', 'SIGHUP'].forEach((sig) => {
  process.on(sig, () => {
    if (!hasTriggeredExitBackup) {
      hasTriggeredExitBackup = true;
      triggerServerSideAutoBackup(sig);
    }
    process.exit(0);
  });
});

process.on('exit', () => {
  if (!hasTriggeredExitBackup) {
    hasTriggeredExitBackup = true;
    triggerServerSideAutoBackup('process_exit');
  }
});

function detectPort() {
  if (process.env.PORT && !isNaN(Number(process.env.PORT)) && Number(process.env.PORT) > 0) {
    return Number(process.env.PORT);
  }
  try {
    const confFile = path.join(DATA_DIR, 'server_port.conf');
    if (fs.existsSync(confFile)) {
      const p = parseInt(fs.readFileSync(confFile, 'utf8').trim(), 10);
      if (!isNaN(p) && p > 0) return p;
    }
  } catch (e) {
    // ignore
  }
  return os.platform() === 'linux' ? 3000 : 4040;
}

const PORT = detectPort();
try {
  const confFile = path.join(DATA_DIR, 'server_port.conf');
  if (process.env.PORT || !fs.existsSync(confFile)) {
    fs.writeFileSync(confFile, String(PORT), 'utf8');
  }
} catch (e) {}

function detectPublicPort(req) {
  if (PORT === 80 || PORT === 443) return PORT;
  try {
    const pubPortFile = path.join(DATA_DIR, 'public_port.conf');
    if (fs.existsSync(pubPortFile)) {
      const pp = parseInt(fs.readFileSync(pubPortFile, 'utf8').trim(), 10);
      if (!isNaN(pp) && pp > 0) return pp;
    }
  } catch (e) {}
  try {
    if (
      os.platform() === 'linux' &&
      (fs.existsSync('/etc/nginx/sites-enabled/arka-restaurant.conf') ||
        fs.existsSync('/etc/nginx/sites-available/arka-restaurant.conf'))
    ) {
      return 80;
    }
  } catch (e) {}
  if (req && req.headers) {
    if (req.headers['x-forwarded-proto'] || req.headers['x-real-ip']) {
      return 80;
    }
    if (req.headers.host) {
      const h = String(req.headers.host);
      if (!h.includes(':')) return 80;
    }
  }
  return PORT;
}

function getSavedDomain() {
  if (process.env.SERVER_DOMAIN && process.env.SERVER_DOMAIN.trim()) {
    return process.env.SERVER_DOMAIN.trim();
  }
  try {
    const domainFile = path.join(DATA_DIR, 'server_domain.conf');
    if (fs.existsSync(domainFile)) {
      return fs.readFileSync(domainFile, 'utf8').trim();
    }
  } catch (e) {}
  return '';
}

function getEffectiveHostname() {
  if (process.env.HOST_HOSTNAME && process.env.HOST_HOSTNAME.trim()) {
    return process.env.HOST_HOSTNAME.trim();
  }
  try {
    const hostFile = path.join(DATA_DIR, 'server_hostname.conf');
    if (fs.existsSync(hostFile)) {
      const h = fs.readFileSync(hostFile, 'utf8').trim();
      if (h) return h;
    }
  } catch (e) {}
  return os.hostname();
}

function escapeSqlStrCjs(str) {
  const normalized = String(str).replace(/\r\n/g, '\n');
  if (normalized.includes('\\') || normalized.includes('\n') || normalized.includes('\r')) {
    const escaped = normalized
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "''")
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r');
    return `E'${escaped}'`;
  }
  return `'${normalized.replace(/'/g, "''")}'`;
}

function formatSqlValCjs(value, type) {
  if (value === undefined || value === null) return 'NULL';
  if (type === 'int') {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? String(n) : 'NULL';
  }
  if (type === 'float') {
    const n = Number(value);
    return Number.isFinite(n) ? String(n) : 'NULL';
  }
  if (type === 'bool') return value ? 'TRUE' : 'FALSE';
  if (type === 'timestamp') {
    const d = value instanceof Date ? value : new Date(value);
    return isNaN(d.getTime()) ? 'NULL' : `${escapeSqlStrCjs(d.toISOString())}::timestamptz`;
  }
  if (type === 'jsonb') return `${escapeSqlStrCjs(JSON.stringify(value))}::jsonb`;
  return escapeSqlStrCjs(String(value));
}

function generatePostgresSqlDumpCjs(dataObj, revNum) {
  const data = dataObj && typeof dataObj === 'object' ? dataObj : {};
  const specs = [
    ['settings', 'settings', true, [['id','id','int'],['restaurant_name','restaurantName','text'],['phone','phone','text'],['address','address','text'],['website','website','text'],['instagram','instagram','text'],['telegram','telegram','text'],['logo_url','logoUrl','text'],['tax_enabled','taxEnabled','bool'],['tax_percentage','taxPercentage','float'],['require_customer_phone','requireCustomerPhone','bool'],['currency_unit','currencyUnit','text'],['self_service_price_per_person','selfServicePricePerPerson','int'],['self_service_title','selfServiceTitle','text'],['default_soda_price','defaultSodaPrice','int'],['default_dough_price','defaultDoughPrice','int'],['default_water_price','defaultWaterPrice','int'],['default_delster_price','defaultDelsterPrice','int'],['quick_beverages','quickBeverages','jsonb'],['default_invoice_mode','defaultInvoiceMode','text'],['lock_self_service_mode','lockSelfServiceMode','bool'],['auto_print_receipt','autoPrintReceipt','bool'],['printer_name','printerName','text'],['printer_paper_width','printerPaperWidth','text'],['terminal_role','terminalRole','text'],['central_server_address','centralServerAddress','text'],['auto_backup_enabled','autoBackupEnabled','bool'],['auto_backup_interval_hours','autoBackupIntervalHours','int'],['telegram_bot_token','telegramBotToken','text'],['telegram_chat_id','telegramChatId','text'],['bale_bot_token','baleBotToken','text'],['bale_chat_id','baleChatId','text'],['last_auto_backup_at','lastAutoBackupAt','text'],['last_auto_backup_status','lastAutoBackupStatus','text'],['is_raw_initialized','isRawInitialized','bool'],['require_login_on_start','requireLoginOnStart','bool'],['auto_backup_before_update','autoBackupBeforeUpdate','bool'],['hide_cost_price_from_kitchen','hideCostPriceFromKitchen','bool'],['central_license_info','centralLicenseInfo','jsonb'],['quick_beverages_currency_synced','_quickBeveragesCurrencySynced','bool'],['is_default_seed','_isDefaultSeed','bool'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['app_users', 'appUsers', true, [['id','id','int'],['username','username','text'],['full_name','fullName','text'],['pin','pin','text'],['role_label','roleLabel','text'],['is_admin','isAdmin','bool'],['permissions','permissions','jsonb'],['is_active','isActive','bool'],['is_default_seed','_isDefaultSeed','bool'],['created_at','createdAt','timestamp'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['categories', 'categories', true, [['id','id','int'],['name','name','text'],['is_default_seed','_isDefaultSeed','bool'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['menu_items', 'menuItems', true, [['id','id','int'],['category_id','categoryId','int'],['name','name','text'],['price','price','int'],['is_active','isActive','bool'],['image','image','text'],['is_quick_beverage','isQuickBeverage','bool'],['is_default_seed','_isDefaultSeed','bool'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['customers', 'customers', true, [['id','id','int'],['phone','phone','text'],['name','name','text'],['subscription_code','subscriptionCode','text'],['address','address','text'],['created_at','createdAt','timestamp'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['accounts', 'accounts', true, [['id','id','int'],['code','code','text'],['name','name','text'],['type','type','text'],['is_system','isSystem','bool'],['description','description','text'],['is_default_seed','_isDefaultSeed','bool'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['bank_accounts', 'bankAccounts', true, [['id','id','int'],['bank_name','bankName','text'],['account_number','accountNumber','text'],['card_number','cardNumber','text'],['iban','iban','text'],['pos_terminal_id','posTerminalId','text'],['has_pos','hasPos','bool'],['has_cheque_book','hasChequeBook','bool'],['cheque_book_series','chequeBookSeries','text'],['cheque_book_pages','chequeBookPages','int'],['initial_balance','initialBalance','int'],['current_balance','currentBalance','int'],['is_default_pos','isDefaultPos','bool'],['is_active','isActive','bool'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['persons', 'persons', true, [['id','id','int'],['name','name','text'],['role','role','text'],['phone','phone','text'],['code','code','text'],['address','address','text'],['description','description','text'],['initial_balance','initialBalance','int'],['monthly_salary','monthlySalary','int'],['employment_start_date','employmentStartDate','timestamp'],['accrue_current_month_immediately','accrueCurrentMonthImmediately','bool'],['created_at','createdAt','timestamp'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['raw_materials', 'rawMaterials', true, [['id','id','int'],['name','name','text'],['unit','unit','text'],['units_per_package','unitsPerPackage','float'],['current_qty','currentQty','float'],['min_qty','minQty','float'],['avg_cost','avgCost','int'],['last_purchase_price','lastPurchasePrice','int'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['production_recipes', 'productionRecipes', true, [['id','id','int'],['menu_item_id','menuItemId','int'],['menu_item_name','menuItemName','text'],['ingredients','ingredients','jsonb'],['labor_cost','laborCost','int'],['overhead_cost','overheadCost','int'],['packaging_cost','packagingCost','int'],['notes','notes','text'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['orders', 'orders', true, [['id','id','int'],['invoice_number','invoiceNumber','int'],['created_at','createdAt','timestamp'],['customer_phone','customerPhone','text'],['customer_name','customerName','text'],['customer_subscription_code','customerSubscriptionCode','text'],['customer_address','customerAddress','text'],['items','items','jsonb'],['subtotal','subtotal','int'],['discount_type','discountType','text'],['discount_value','discountValue','int'],['tax_enabled','taxEnabled','bool'],['tax_percentage','taxPercentage','float'],['tax_amount','taxAmount','int'],['total','total','int'],['status','status','text'],['invoice_mode','invoiceMode','text'],['self_service_guests','selfServiceGuests','int'],['self_service_half_price_guests','selfServiceHalfPriceGuests','int'],['self_service_unit_price','selfServiceUnitPrice','int'],['self_service_half_price_unit_price','selfServiceHalfPriceUnitPrice','int'],['self_service_drink_note','selfServiceDrinkNote','text'],['payment_method','paymentMethod','text'],['bank_id','bankId','int'],['bank_name','bankName','text'],['cash_amount','cashAmount','int'],['card_amount','cardAmount','int'],['person_id','personId','int'],['cogs_amount','cogsAmount','int'],['fiscal_year_id','fiscalYearId','int'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['fiscal_years', 'fiscalYears', true, [['id','id','int'],['code','code','text'],['title','title','text'],['start_date','startDate','timestamp'],['end_date','endDate','timestamp'],['status','status','text'],['is_closed','isClosed','bool'],['closed_at','closedAt','timestamp'],['closing_cutoff_date','closingCutoffDate','timestamp'],['closed_by_name','closedByName','text'],['closing_temp_voucher_id','closingTempVoucherId','int'],['closing_temp_voucher_number','closingTempVoucherNumber','int'],['closing_final_voucher_id','closingFinalVoucherId','int'],['closing_final_voucher_number','closingFinalVoucherNumber','int'],['opening_voucher_id','openingVoucherId','int'],['opening_voucher_number','openingVoucherNumber','int'],['next_fiscal_year_id','nextFiscalYearId','int'],['previous_fiscal_year_id','previousFiscalYearId','int'],['closing_summary','closingSummary','jsonb'],['notes','notes','text'],['created_at','createdAt','timestamp'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['journal_vouchers', 'journalVouchers', true, [['id','id','int'],['voucher_number','voucherNumber','int'],['date','date','timestamp'],['description','description','text'],['type','type','text'],['reference_id','referenceId','int'],['salary_period_key','salaryPeriodKey','text'],['bank_id','bankId','int'],['bank_name','bankName','text'],['lines','lines','jsonb'],['total_amount','totalAmount','int'],['fiscal_year_id','fiscalYearId','int'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['cheques', 'cheques', true, [['id','id','int'],['cheque_number','chequeNumber','text'],['type','type','text'],['amount','amount','int'],['issue_date','issueDate','timestamp'],['due_date','dueDate','timestamp'],['bank_id','bankId','int'],['bank_name','bankName','text'],['person_id','personId','int'],['person_name','personName','text'],['description','description','text'],['status','status','text'],['cleared_at','clearedAt','timestamp'],['fiscal_year_id','fiscalYearId','int'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['inventory_transactions', 'inventoryTransactions', true, [['id','id','int'],['material_id','materialId','int'],['material_name','materialName','text'],['unit','unit','text'],['date','date','timestamp'],['type','type','text'],['quantity','quantity','float'],['unit_price','unitPrice','int'],['total_price','totalPrice','int'],['balance_qty_after','balanceQtyAfter','float'],['balance_value_after','balanceValueAfter','int'],['person_id','personId','int'],['person_name','personName','text'],['payment_method','paymentMethod','text'],['bank_name','bankName','text'],['description','description','text'],['fiscal_year_id','fiscalYearId','int'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['kitchen_productions', 'kitchenProductions', true, [['id','id','int'],['batch_number','batchNumber','int'],['created_at','createdAt','timestamp'],['shift_label','shiftLabel','text'],['chef_name','chefName','text'],['items','items','jsonb'],['material_consumptions','materialConsumptions','jsonb'],['total_portions','totalPortions','int'],['total_materials_cost','totalMaterialsCost','int'],['total_labor_and_overhead_cost','totalLaborAndOverheadCost','int'],['total_batch_cost','totalBatchCost','int'],['notes','notes','text'],['fiscal_year_id','fiscalYearId','int'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
    ['cash_closures', 'cashClosures', true, [['id','id','int'],['closed_at','closedAt','timestamp'],['date_label','dateLabel','text'],['cashier_name','cashierName','text'],['total_sales','totalSales','int'],['order_count','orderCount','int'],['self_service_count','selfServiceCount','int'],['expected_cash','expectedCash','int'],['actual_cash','actualCash','int'],['cash_discrepancy','cashDiscrepancy','int'],['total_card','totalCard','int'],['total_credit','totalCredit','int'],['bank_breakdown','bankBreakdown','jsonb'],['notes','notes','text'],['fiscal_year_id','fiscalYearId','int'],['updated_at','updatedAt','timestamp'],['updated_at_ms','_updatedAtMs','int']]],
  ];
  const lines = [
    '-- ============================================================================',
    '-- Arka POS Enterprise — PostgreSQL Authoritative Full Backup (.sql)',
    `-- Exported At: ${new Date().toISOString()}`,
    `-- Revision: ${revNum || 1}`,
    '-- ============================================================================',
    'BEGIN;',
    "SET client_encoding = 'UTF8';",
    'SET standard_conforming_strings = on;',
    'TRUNCATE TABLE "settings", "app_users", "categories", "menu_items", "customers", "accounts", "bank_accounts", "persons", "raw_materials", "production_recipes", "fiscal_years", "orders", "journal_vouchers", "cheques", "inventory_transactions", "kitchen_productions", "cash_closures", "sync_tombstones" RESTART IDENTITY CASCADE;',
    '',
  ];
  for (const [sqlTable, dataKey, hasSerialId, cols] of specs) {
    const rows = Array.isArray(data[dataKey]) ? data[dataKey] : [];
    if (rows.length === 0) continue;
    const colList = cols.map((c) => `"${c[0]}"`).join(', ');
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      lines.push(`INSERT INTO "${sqlTable}" (${colList}) VALUES`);
      lines.push(
        chunk
          .map((row, idx) => {
            const vals = cols.map((c) => formatSqlValCjs(row ? row[c[1]] : null, c[2])).join(', ');
            return `  (${vals})${idx === chunk.length - 1 ? ';' : ','}`;
          })
          .join('\n')
      );
    }
    if (hasSerialId) {
      lines.push(`SELECT setval(pg_get_serial_sequence('${sqlTable}', 'id'), COALESCE((SELECT MAX("id") FROM "${sqlTable}"), 1), true);`);
    }
    lines.push('');
  }
  lines.push('COMMIT;');
  lines.push('');
  return lines.join('\n');
}

const ARCHIVE_ACCOUNT_NAME_BY_CODE = new Map([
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
const ARCHIVE_MAGIC_CJS = Buffer.from('ARKABAK2', 'ascii');
const ARCHIVE_DELTA_INT_COLS = new Set(['id', 'invoiceNumber', 'voucherNumber', 'batchNumber', 'referenceId', '_updatedAtMs', 'personId', 'categoryId', 'materialId', 'menuItemId', 'bankId', 'fiscalYearId', 'closingTempVoucherId', 'closingTempVoucherNumber', 'closingFinalVoucherId', 'closingFinalVoucherNumber', 'openingVoucherId', 'openingVoucherNumber', 'nextFiscalYearId', 'previousFiscalYearId']);
const ARCHIVE_DELTA_TS_COLS = new Set(['createdAt', 'updatedAt', 'date', 'closedAt', 'issueDate', 'dueDate', 'employmentStartDate', 'startDate', 'endDate', 'closingCutoffDate']);

function expectedAutoSaleLineDescCjs(code, refNum, bankName) {
  if (code === '101') return `دریافت نقدی فاکتور #${refNum}`;
  if (code === '102') return `دریافت کارتخوان (${bankName || ''}) فاکتور #${refNum}`;
  if (code === '401') return `آیتم‌های اضافی فاکتور #${refNum}`;
  if (code === '402') return `فیش سلف سرویس #${refNum}`;
  if (code === '501') return `بهای تمام شده اتوماتیک فاکتور #${refNum}`;
  if (code === '105') return `خروج مواد اولیه مصرفی فاکتور #${refNum}`;
  return '';
}

function isExactIsoStringCjs(val) {
  if (typeof val !== 'string' || val.length < 20 || val.length > 30) return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(val)) return false;
  const ms = Date.parse(val);
  return Number.isFinite(ms) && new Date(ms).toISOString() === val;
}

function compactRowLosslessCjs(table, row, matMap, menuMap) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  if (out._updatedAtMs && typeof out.updatedAt === 'string') {
    const ms = Date.parse(out.updatedAt);
    if (Number.isFinite(ms) && ms === Number(out._updatedAtMs)) delete out.updatedAt;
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
      const canTuple = out.items.every((it) => it && typeof it === 'object' && !Array.isArray(it) && Object.keys(it).every((k) => k === 'menuItemId' || k === 'name' || k === 'price' || k === 'quantity'));
      if (canTuple) {
        out.items = out.items.map((it) => {
          const m = menuMap.get(Number(it.menuItemId));
          return [it.menuItemId ?? -1, m && m.name === it.name ? null : (it.name ?? ''), Number(it.price) || 0, Number(it.quantity) || 0];
        });
        out._itT = 1;
      }
    }
  } else if (table === 'journalVouchers') {
    if (out.type === 'auto_sale' && out.referenceId && out.description === `سند اتوماتیک فیش سلف سرویس #${out.referenceId}`) delete out.description;
    if (Array.isArray(out.lines)) {
      const canTuple = out.lines.every((l) => l && typeof l === 'object' && !Array.isArray(l) && Object.keys(l).every((k) => k === 'accountCode' || k === 'accountName' || k === 'debit' || k === 'credit' || k === 'description'));
      if (canTuple) {
        out.lines = out.lines.map((l) => {
          const code = String(l.accountCode || '');
          const stdName = ARCHIVE_ACCOUNT_NAME_BY_CODE.get(code);
          const expDesc = out.type === 'auto_sale' && out.referenceId ? expectedAutoSaleLineDescCjs(code, out.referenceId, out.bankName) : '';
          return [code, Number(l.debit) || 0, Number(l.credit) || 0, expDesc && l.description === expDesc ? null : (l.description ?? ''), stdName && stdName === l.accountName ? null : (l.accountName ?? '')];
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

function expandRowLosslessCjs(table, row, matMap, menuMap) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  if (!out.updatedAt && out._updatedAtMs) out.updatedAt = new Date(Number(out._updatedAtMs)).toISOString();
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
      out.customerName = out.invoiceMode === 'self_service' && (Number(out.selfServiceGuests) || 0) > 0 ? 'مهمان سلف سرویس' : 'فروش نوشیدنی / متفرقه';
    }
    const total = Number(out.total) || 0;
    if (out.cashAmount === undefined) out.cashAmount = out.paymentMethod === 'cash' ? total : 0;
    if (out.cardAmount === undefined) out.cardAmount = out.paymentMethod === 'card' || !out.paymentMethod ? total : 0;
    if (out._itT && Array.isArray(out.items)) {
      out.items = out.items.map((t) => {
        if (!Array.isArray(t)) return t;
        const m = menuMap.get(Number(t[0]));
        return { menuItemId: t[0], name: t[1] === null ? (m && m.name) || '' : t[1], price: t[2], quantity: t[3] };
      });
      delete out._itT;
    }
  } else if (table === 'journalVouchers') {
    if (!out.description && out.type === 'auto_sale' && out.referenceId) out.description = `سند اتوماتیک فیش سلف سرویس #${out.referenceId}`;
    if (out._lnT && Array.isArray(out.lines)) {
      out.lines = out.lines.map((t) => {
        if (!Array.isArray(t)) return t;
        const code = String(t[0] || '');
        const resolvedName = t[4] === null ? (ARCHIVE_ACCOUNT_NAME_BY_CODE.get(code) || '') : t[4];
        const resolvedDesc = t[3] === null && out.type === 'auto_sale' && out.referenceId ? expectedAutoSaleLineDescCjs(code, out.referenceId, out.bankName) : (t[3] || '');
        return { accountCode: code, accountName: resolvedName, debit: Number(t[1]) || 0, credit: Number(t[2]) || 0, description: resolvedDesc };
      });
      delete out._lnT;
    }
  } else if (table === 'inventoryTransactions') {
    if (out.balanceQtyAfter === undefined) out.balanceQtyAfter = 0;
    if (out.balanceValueAfter === undefined) out.balanceValueAfter = 0;
    const mat = matMap.get(Number(out.materialId));
    if (out.materialName === undefined && mat && mat.name) out.materialName = mat.name;
    if (out.unit === undefined && mat && mat.unit) out.unit = mat.unit;
    if (out.description === undefined && out._ssRef) {
      out.description = `مصرف اتوماتیک فیش سلف سرویس #${out._ssRef} (${out.quantity || 1} نفر)`;
      delete out._ssRef;
    }
  }
  return out;
}

function encodeArkaBackupArchiveCjs(rawData, rev = 1, lastResetRev = 0) {
  const data = rawData && typeof rawData === 'object' ? rawData : {};
  const matMap = new Map(Array.isArray(data.rawMaterials) ? data.rawMaterials.map((m) => [Number(m.id), m]) : []);
  const menuMap = new Map(Array.isArray(data.menuItems) ? data.menuItems.map((m) => [Number(m.id), m]) : []);
  const dict = [];
  const dictMap = new Map();
  const intern = (s) => {
    const ex = dictMap.get(s);
    if (ex !== undefined) return ex;
    const idx = dict.length;
    dict.push(s);
    dictMap.set(s, idx);
    return idx;
  };
  const tablesPayload = {};
  for (const table of ALL_SYNC_TABLES) {
    const rawRows = Array.isArray(data[table]) ? data[table] : [];
    if (rawRows.length === 0) continue;
    const compactedRows = rawRows.map((r) => compactRowLosslessCjs(table, r, matMap, menuMap));
    const colSet = new Set();
    for (const r of compactedRows) {
      if (r && typeof r === 'object') for (const k of Object.keys(r)) colSet.add(k);
    }
    const cols = Array.from(colSet);
    const modes = [];
    const colArrays = [];
    for (const col of cols) {
      const vals = compactedRows.map((r) => (r && col in r ? r[col] : undefined));
      if (ARCHIVE_DELTA_INT_COLS.has(col) && vals.every((v) => v === undefined || v === null || (typeof v === 'number' && Number.isSafeInteger(v)))) {
        modes.push('d');
        let prev = 0;
        colArrays.push(vals.map((v) => {
          if (v === undefined) return null;
          if (v === null) return 'n';
          const delta = v - prev;
          prev = v;
          return delta;
        }));
        continue;
      }
      if (ARCHIVE_DELTA_TS_COLS.has(col) && vals.every((v) => v === undefined || v === null || isExactIsoStringCjs(v))) {
        modes.push('ts');
        let prevMs = 0;
        colArrays.push(vals.map((v) => {
          if (v === undefined) return null;
          if (v === null) return 'n';
          const ms = Date.parse(v);
          const delta = ms - prevMs;
          prevMs = ms;
          return delta;
        }));
        continue;
      }
      if (vals.every((v) => v === undefined || v === null || typeof v === 'string')) {
        modes.push('s');
        colArrays.push(vals.map((v) => (v === undefined ? -1 : v === null ? -2 : intern(v))));
        continue;
      }
      modes.push('r');
      colArrays.push(vals.map((v) => (v === undefined ? null : v)));
    }
    tablesPayload[table] = { cols, modes, data: colArrays };
  }
  const envelope = {
    v: 2,
    rev: Number(rev) || 1,
    lastRawResetRev: Number(lastResetRev) || 0,
    exportedAt: new Date().toISOString(),
    dict,
    tables: tablesPayload,
    deletedRecordsV3: data.deletedRecordsV3 && typeof data.deletedRecordsV3 === 'object' ? data.deletedRecordsV3 : {},
  };
  const jsonBuf = Buffer.from(JSON.stringify(envelope), 'utf8');
  if (typeof zlib.brotliCompressSync === 'function') {
    const compressed = zlib.brotliCompressSync(jsonBuf, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
        [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
      },
    });
    return Buffer.concat([ARCHIVE_MAGIC_CJS, Buffer.from('B', 'ascii'), compressed]);
  }
  const compressed = zlib.gzipSync(jsonBuf, { level: 9 });
  return Buffer.concat([ARCHIVE_MAGIC_CJS, Buffer.from('G', 'ascii'), compressed]);
}

function isArkaBackupArchiveBufferCjs(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 10 && (buf.subarray(0, 8).equals(ARCHIVE_MAGIC_CJS) || (buf[0] === 0x1f && buf[1] === 0x8b));
}

function decodeArkaBackupArchiveCjs(buf) {
  let jsonStr = '';
  if (buf.length >= 10 && buf.subarray(0, 8).equals(ARCHIVE_MAGIC_CJS)) {
    const method = String.fromCharCode(buf[8]);
    const body = buf.subarray(9);
    jsonStr = method === 'B' ? zlib.brotliDecompressSync(body).toString('utf8') : zlib.gunzipSync(body).toString('utf8');
  } else if (buf[0] === 0x1f && buf[1] === 0x8b) {
    jsonStr = zlib.gunzipSync(buf).toString('utf8');
  } else {
    jsonStr = buf.toString('utf8');
  }
  const parsed = JSON.parse(jsonStr);
  if (parsed.v !== 2 || !parsed.tables) {
    const legacy = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
    return { data: legacy, rev: Number(parsed.rev) || 1, lastRawResetRev: Number(parsed.lastRawResetRev) || 0 };
  }
  const dict = Array.isArray(parsed.dict) ? parsed.dict : [];
  const data = { version: 8, exportedAt: parsed.exportedAt || new Date().toISOString(), deletedRecordsV3: parsed.deletedRecordsV3 || {} };
  for (const t of ALL_SYNC_TABLES) data[t] = [];
  for (const table of ALL_SYNC_TABLES) {
    const tbl = parsed.tables[table];
    if (!tbl || !Array.isArray(tbl.cols) || !Array.isArray(tbl.data) || tbl.data.length === 0) continue;
    const cols = tbl.cols;
    const modes = tbl.modes || [];
    const colArrays = tbl.data;
    const rowCount = (colArrays[0] && colArrays[0].length) || 0;
    const rows = Array.from({ length: rowCount }, () => ({}));
    for (let c = 0; c < cols.length; c++) {
      const colName = cols[c];
      const mode = modes[c] || 'r';
      const arr = colArrays[c] || [];
      if (mode === 'd') {
        let prev = 0;
        for (let r = 0; r < rowCount; r++) {
          const val = arr[r];
          if (val === null || val === undefined) continue;
          if (val === 'n') rows[r][colName] = null;
          else { prev += Number(val); rows[r][colName] = prev; }
        }
      } else if (mode === 'ts') {
        let prevMs = 0;
        for (let r = 0; r < rowCount; r++) {
          const val = arr[r];
          if (val === null || val === undefined) continue;
          if (val === 'n') rows[r][colName] = null;
          else { prevMs += Number(val); rows[r][colName] = new Date(prevMs).toISOString(); }
        }
      } else if (mode === 's') {
        for (let r = 0; r < rowCount; r++) {
          const idx = arr[r];
          if (idx === -1 || idx === undefined) continue;
          if (idx === -2) rows[r][colName] = null;
          else if (typeof idx === 'number' && idx >= 0 && idx < dict.length) rows[r][colName] = dict[idx];
          else if (typeof idx === 'string') rows[r][colName] = idx;
        }
      } else {
        for (let r = 0; r < rowCount; r++) {
          const val = arr[r];
          if (val !== null && val !== undefined) rows[r][colName] = val;
        }
      }
    }
    data[table] = rows;
  }
  const matMap = new Map(Array.isArray(data.rawMaterials) ? data.rawMaterials.map((m) => [Number(m.id), m]) : []);
  const menuMap = new Map(Array.isArray(data.menuItems) ? data.menuItems.map((m) => [Number(m.id), m]) : []);
  for (const table of ALL_SYNC_TABLES) {
    if (Array.isArray(data[table]) && data[table].length > 0) {
      data[table] = data[table].map((row) => expandRowLosslessCjs(table, row, matMap, menuMap));
    }
  }
  return { data, rev: Number(parsed.rev) || 1, lastRawResetRev: Number(parsed.lastRawResetRev) || 0 };
}

function sendBotMessageNode(token, chatId, caption, fileName, fileContent, hostDomain, contentType = 'application/octet-stream') {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    const host = hostDomain.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const safeName = path.basename(String(fileName || 'arka_backup.arkabak'));

    let bodyHead = '';
    bodyHead += `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n`;
    bodyHead += `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption}\r\n`;
    bodyHead += `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${safeName}"\r\nContent-Type: ${contentType}\r\n\r\n`;

    const bodyTail = `\r\n--${boundary}--\r\n`;
    const fileBuf = Buffer.isBuffer(fileContent) ? fileContent : Buffer.from(fileContent, 'utf8');
    const contentLength = Buffer.byteLength(bodyHead) + fileBuf.length + Buffer.byteLength(bodyTail);

    const req = https.request(
      {
        hostname: host,
        port: 443,
        path: `/bot${encodeURIComponent(String(token).trim())}/sendDocument`,
        method: 'POST',
        timeout: 25000,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': contentLength,
        },
      },
      (res) => {
        let resData = '';
        res.on('data', (chunk) => { resData += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(resData || '{}');
            if (parsed.ok) {
              finish({ ok: true });
            } else {
              let errText = parsed.description || `کد ${res.statusCode}`;
              if (errText.includes('chat not found') || errText.includes('blocked') || errText.includes('deactivated')) {
                errText = `کاربر/ادمین با شناسه چت (${chatId}) هنوز ربات را استارت نکرده است. لطفاً در بله به ربات پیام دهید و دکمه /start را بزنید.`;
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

let isAutoBackupRunningCjs = false;
let lastAutoBackupFailCooldownMsCjs = 0;

function readAutoBackupLastSentMsCjs() {
  try {
    const file = path.join(DATA_DIR, 'auto_backup_state.json');
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const ms = Number(parsed && parsed.lastSentMs) || 0;
      return Number.isFinite(ms) ? ms : 0;
    }
  } catch {}
  return 0;
}

function writeAutoBackupLastSentMsCjs(ms) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'auto_backup_state.json'), JSON.stringify({ lastSentMs: ms }), 'utf8');
  } catch {}
}

function writeBotConfigEnvCjs(s) {
  if (!s || typeof s !== 'object') return;
  try {
    const envLines = [
      `RESTAURANT_NAME="${String(s.restaurantName || 'Arka').replace(/"/g, '')}"`,
      `BALE_BOT_TOKEN="${String(s.baleBotToken || '').trim()}"`,
      `BALE_CHAT_ID="${String(s.baleChatId || '').trim()}"`,
      `TELEGRAM_BOT_TOKEN="${String(s.telegramBotToken || '').trim()}"`,
      `TELEGRAM_CHAT_ID="${String(s.telegramChatId || '').trim()}"`,
    ];
    fs.writeFileSync(path.join(DATA_DIR, 'bot_config.env'), envLines.join('\n') + '\n', 'utf8');
  } catch {}
}

async function runScheduledPostgresAutoBackupCjs(forceIntervalBypass = false) {
  if (isAutoBackupRunningCjs) {
    return { executed: false, reason: 'already_running' };
  }
  isAutoBackupRunningCjs = true;
  try {
    const dataObj = readDbObjectSafeCjs();
    const s = dataObj && Array.isArray(dataObj.settings) ? dataObj.settings[0] : null;
    if (!dataObj || !s || !s.autoBackupEnabled) {
      return { executed: false, reason: 'disabled' };
    }

    const intervalHours = Math.max(1, Number(s.autoBackupIntervalHours) || 1);
    const intervalMs = intervalHours * 3600 * 1000;
    const nowMs = Date.now();
    const lastSentMs = readAutoBackupLastSentMsCjs();

    if (!forceIntervalBypass) {
      if (lastSentMs > 0 && nowMs - lastSentMs < intervalMs - 60000) {
        return { executed: false, reason: 'interval_not_elapsed' };
      }
      if (lastAutoBackupFailCooldownMsCjs > 0 && nowMs - lastAutoBackupFailCooldownMsCjs < 5 * 60 * 1000) {
        return { executed: false, reason: 'retry_cooldown' };
      }
    }

    const archiveBuf = encodeArkaBackupArchiveCjs(dataObj, currentRev, typeof lastRawResetRev === 'number' ? lastRawResetRev : 0);
    try { fs.writeFileSync(path.join(DATA_DIR, 'latest_pg_backup.arkabak'), archiveBuf); } catch {}
    triggerServerSideAutoBackup(`auto_${intervalHours}h`);

    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}`;
    const fileName = `arka_backup_${stamp}.arkabak`;
    const sizeText = archiveBuf.length >= 1024 * 1024 ? `${(archiveBuf.length / (1024 * 1024)).toFixed(2)} MB` : `${Math.max(1, Math.round(archiveBuf.length / 1024))} KB`;
    const counts = getBackupCountsCjs(dataObj);
    const nowStr = now.toLocaleString('fa-IR');
    const caption =
      `🐘 فایل پشتیبان جامع فوق‌فشرده آرکا سیستم\n` +
      `🏢 نام مجموعه: ${(s && s.restaurantName) || 'آرکا'}\n` +
      `⏰ زمان بکاپ: ${nowStr}\n` +
      `🔔 نوع ارسال: ارسال خودکار (${intervalHours} ساعته)\n` +
      `🧾 فاکتورها: ${counts.orders} | 📒 اسناد حسابداری: ${counts.journalVouchers}\n` +
      `📦 تراکنش انبار: ${counts.inventoryTransactions} | 🧮 بستن صندوق: ${counts.cashClosures}\n` +
      `🍽️ اقلام منو: ${counts.menuItems} | 🏦 بانک‌ها: ${counts.bankAccounts} | 👤 کاربران: ${counts.appUsers}\n` +
      `📦 حجم فایل فشرده: ${sizeText} | 🔖 نسخه: v${currentRev}`;

    const hasBale = Boolean(s.baleBotToken && String(s.baleBotToken).trim() && s.baleChatId && String(s.baleChatId).trim());
    const hasTelegram = Boolean(s.telegramBotToken && String(s.telegramBotToken).trim() && s.telegramChatId && String(s.telegramChatId).trim());

    const results = [];
    let anyBotSuccess = false;
    const tasks = [];

    if (hasBale) {
      tasks.push(
        sendBotMessageNode(
          String(s.baleBotToken).trim(),
          String(s.baleChatId).trim(),
          caption,
          fileName,
          archiveBuf,
          'https://tapi.bale.ai',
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
          String(s.telegramBotToken).trim(),
          String(s.telegramChatId).trim(),
          caption,
          fileName,
          archiveBuf,
          'https://api.telegram.org',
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
      writeAutoBackupLastSentMsCjs(nowMs);
      lastAutoBackupFailCooldownMsCjs = 0;
    } else if (anyBotSuccess) {
      writeAutoBackupLastSentMsCjs(nowMs);
      lastAutoBackupFailCooldownMsCjs = 0;
    } else {
      lastAutoBackupFailCooldownMsCjs = nowMs;
    }

    try {
      const latestData = readDbObjectSafeCjs();
      if (latestData && Array.isArray(latestData.settings) && latestData.settings[0]) {
        latestData.settings[0].lastAutoBackupAt = nowStr;
        latestData.settings[0].lastAutoBackupStatus = results.join(' | ');
        latestData.settings[0]._updatedAtMs = Math.max(nowMs, (Number(latestData.settings[0]._updatedAtMs) || 0) + 1);
        const tmpFile = DB_FILE + '.tmp';
        fs.writeFileSync(tmpFile, JSON.stringify(latestData), 'utf8');
        fs.renameSync(tmpFile, DB_FILE);
        currentRev += 1;
      }
    } catch {}

    console.log(`[✔] Auto-backup check (${intervalHours}h): ${results.join(' | ')}`);
    return { executed: true, anyBotSuccess, messages: results };
  } catch (err) {
    console.warn('Scheduled CJS auto-backup error:', err && err.message);
    return { executed: false, reason: (err && err.message) || 'error' };
  } finally {
    isAutoBackupRunningCjs = false;
  }
}

function fnvFallbackHex(str) {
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

function isKeyValidForCode(userKey, sysCode) {
  if (!userKey || !sysCode) return { valid: false, isEmergency: false };
  const cleanKey = String(userKey).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const cleanEmergency = MASTER_EMERGENCY_KEY.replace(/[^A-Z0-9]/g, '');
  if (cleanKey === cleanEmergency) {
    return { valid: true, isEmergency: true };
  }
  const cleanCode = String(sysCode).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const combined = `${cleanCode}_${MASTER_SECRET_SALT}`;
  const shaHash = crypto.createHash('sha256').update(combined, 'utf8').digest('hex').substring(0, 16).toUpperCase();
  const fnvHash = fnvFallbackHex(combined).substring(0, 16).toUpperCase();
  if (cleanKey === shaHash || cleanKey === fnvHash) {
    return { valid: true, isEmergency: false };
  }
  return { valid: false, isEmergency: false };
}

function getOrCreateServerLicenseRecord() {
  let record = null;
  if (fs.existsSync(LICENSE_FILE)) {
    try {
      record = JSON.parse(fs.readFileSync(LICENSE_FILE, 'utf8'));
    } catch (e) {}
  }

  if ((!record || !record.isActivated) && fs.existsSync(DB_FILE)) {
    try {
      const dbData = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      const firstSetting = Array.isArray(dbData?.settings) ? dbData.settings[0] : null;
      if (firstSetting?.centralLicenseInfo?.isActivated && firstSetting.centralLicenseInfo.licenseKey) {
        const cli = firstSetting.centralLicenseInfo;
        const check = isKeyValidForCode(cli.licenseKey, cli.systemCode);
        if (check.valid) {
          record = {
            systemCode: cli.systemCode,
            licenseKey: cli.licenseKey,
            activatedAt: cli.activatedAt || new Date().toISOString(),
            isActivated: true,
            isEmergencyOverride: check.isEmergency,
          };
          try {
            fs.writeFileSync(LICENSE_FILE, JSON.stringify(record, null, 2), 'utf8');
          } catch (e) {}
        }
      }
    } catch (e) {}
  }

  if (record && record.systemCode) {
    if (record.licenseKey) {
      const check = isKeyValidForCode(record.licenseKey, record.systemCode);
      record.isActivated = check.valid;
      record.isEmergencyOverride = check.isEmergency;
    } else {
      record.isActivated = false;
    }
    return record;
  }

  const cpuModel = (os.cpus() && os.cpus()[0] && os.cpus()[0].model) || 'CPU';
  const rawHw = `ARKA_CENTRAL_SRV_${getEffectiveHostname()}_${os.platform()}_${os.arch()}_${cpuModel}`;
  const hash = crypto.createHash('sha256').update(rawHw, 'utf8').digest('hex').toUpperCase();
  const systemCode = `ARKA-${hash.substring(0, 4)}-${hash.substring(4, 8)}-${hash.substring(8, 12)}`;

  const initialRecord = {
    systemCode,
    isActivated: false,
    licenseKey: '',
    activatedAt: null,
  };
  try {
    fs.writeFileSync(LICENSE_FILE, JSON.stringify(initialRecord, null, 2), 'utf8');
  } catch (e) {}
  return initialRecord;
}

const ALL_SYNC_TABLES = [
  'settings',
  'categories',
  'menuItems',
  'customers',
  'orders',
  'accounts',
  'bankAccounts',
  'persons',
  'journalVouchers',
  'cheques',
  'rawMaterials',
  'inventoryTransactions',
  'productionRecipes',
  'kitchenProductions',
  'cashClosures',
  'fiscalYears',
  'appUsers',
];

if (!fs.existsSync(DB_FILE)) {
  const seedBackup = path.join(DATA_DIR, 'latest_db_backup.json');
  if (fs.existsSync(seedBackup)) {
    try {
      fs.copyFileSync(seedBackup, DB_FILE);
      console.log('[+] Initialized central_db.json from latest_db_backup.json');
    } catch (e) {
      console.warn('[-] Could not seed database:', e.message);
    }
  }
}

const LEGACY_DEMO_BANK_CARDS = new Set([
  '6104-3378-9012-3456',
  '6219-8610-4455-6677',
  '6037-9975-1122-3344',
]);
const LEGACY_DEMO_BANK_IBANS = new Set([
  'IR450120000000004589123456',
  'IR820560082180008210987654',
  'IR110170000000109988776001',
]);
const LEGACY_DEMO_BANK_NAMES = new Set([
  'بانک ملت (کارتخوان ۱)',
  'بانک سامان (کارتخوان ۲)',
  'بانک ملی (حساب چک و جاری)',
]);

function isLegacyDemoBank(item) {
  if (!item || typeof item !== 'object') return false;
  const card = item.cardNumber ? String(item.cardNumber).trim() : '';
  const iban = item.iban ? String(item.iban).trim() : '';
  const name = item.bankName ? String(item.bankName).trim() : '';
  return (
    (card && LEGACY_DEMO_BANK_CARDS.has(card)) ||
    (iban && LEGACY_DEMO_BANK_IBANS.has(iban)) ||
    (name && LEGACY_DEMO_BANK_NAMES.has(name))
  );
}

function deinflateMonetaryValue(rawVal, maxAllowed) {
  const num = Number(rawVal);
  if (rawVal === undefined || rawVal === null || !Number.isFinite(num) || num === 0) {
    return { value: 0, factor: 1 };
  }
  const sign = num < 0 ? -1 : 1;
  let absVal = Math.abs(num);
  if (maxAllowed <= 0 || absVal <= maxAllowed) {
    return { value: Math.round(num), factor: 1 };
  }
  let factor = 1;
  while (absVal > maxAllowed && factor < 1e27) {
    absVal = absVal / 10;
    factor *= 10;
  }
  let cleaned = Math.round(absVal);
  if (factor >= 1e9 && cleaned >= 10000) {
    cleaned = Math.round(absVal / 500) * 500;
  } else if (factor >= 10 && cleaned >= 1000 && cleaned % 100 !== 0) {
    cleaned = Math.round(absVal / 100) * 100;
  }
  return { value: sign * cleaned, factor };
}

function repairExcessZeroInflationOnDataObject(data, nowTimestampMs) {
  if (!data || typeof data !== 'object') return false;
  const firstSetting = Array.isArray(data.settings) && data.settings.length > 0 ? data.settings[0] : null;
  const unit = firstSetting && firstSetting.currencyUnit === 'rial' ? 'rial' : 'toman';
  const mult = unit === 'rial' ? 10 : 1;
  const nowTs = nowTimestampMs || Date.now();

  const MAX_SELF_SERVICE_UNIT = 3500000 * mult;
  const MAX_HALF_SERVICE_UNIT = 2000000 * mult;
  const MAX_BEVERAGE_UNIT = 450000 * mult;
  const MAX_MENU_FOOD_UNIT = 3000000 * mult;
  const MAX_RAW_MATERIAL_UNIT = 50000000 * mult;
  const isBeverageLabel = (name) =>
    Boolean(name && /(نوشابه|دوغ|آب|دلستر|ماءالشعیر|شربت|آبمیوه|کوکا|فانتا|اسپرایت|پپسی|سودا)/.test(String(name)));

  let modified = false;

  if (Array.isArray(data.settings)) {
    for (const s of data.settings) {
      if (!s || typeof s !== 'object') continue;
      let sChanged = false;
      if (typeof s.selfServicePricePerPerson === 'number' && s.selfServicePricePerPerson > MAX_SELF_SERVICE_UNIT) {
        const res = deinflateMonetaryValue(s.selfServicePricePerPerson, MAX_SELF_SERVICE_UNIT);
        if (res.factor > 1) { s.selfServicePricePerPerson = res.value; sChanged = true; }
      }
      for (const f of ['defaultSodaPrice', 'defaultDoughPrice', 'defaultWaterPrice', 'defaultDelsterPrice']) {
        if (typeof s[f] === 'number' && s[f] > MAX_BEVERAGE_UNIT) {
          const res = deinflateMonetaryValue(s[f], MAX_BEVERAGE_UNIT);
          if (res.factor > 1) { s[f] = res.value; sChanged = true; }
        }
      }
      if (Array.isArray(s.quickBeverages)) {
        for (const bev of s.quickBeverages) {
          if (bev && typeof bev.price === 'number' && bev.price > MAX_BEVERAGE_UNIT) {
            const res = deinflateMonetaryValue(bev.price, MAX_BEVERAGE_UNIT);
            if (res.factor > 1) { bev.price = res.value; sChanged = true; }
          }
        }
      }
      if (sChanged) {
        s._updatedAtMs = Math.max(nowTs, (Number(s._updatedAtMs) || 0) + 1000);
        modified = true;
      }
    }
  }

  if (Array.isArray(data.menuItems)) {
    for (const m of data.menuItems) {
      if (!m || typeof m !== 'object') continue;
      const ceiling = m.isQuickBeverage || isBeverageLabel(m.name) ? MAX_BEVERAGE_UNIT : MAX_MENU_FOOD_UNIT;
      if (typeof m.price === 'number' && m.price > ceiling) {
        const res = deinflateMonetaryValue(m.price, ceiling);
        if (res.factor > 1) {
          m.price = res.value;
          m._updatedAtMs = Math.max(nowTs, (Number(m._updatedAtMs) || 0) + 1000);
          modified = true;
        }
      }
    }
  }

  const orderFactorByInvoiceNum = new Map();
  const orderFactorById = new Map();

  if (Array.isArray(data.orders)) {
    for (const o of data.orders) {
      if (!o || typeof o !== 'object') continue;
      let orderFactor = 1;
      let orderItemChanged = false;

      let cleanSSUnitPrice = o.selfServiceUnitPrice !== undefined ? Number(o.selfServiceUnitPrice) || 0 : undefined;
      if (cleanSSUnitPrice !== undefined && cleanSSUnitPrice > MAX_SELF_SERVICE_UNIT) {
        const ssRes = deinflateMonetaryValue(cleanSSUnitPrice, MAX_SELF_SERVICE_UNIT);
        if (ssRes.factor > 1) {
          cleanSSUnitPrice = ssRes.value;
          orderFactor = Math.max(orderFactor, ssRes.factor);
          orderItemChanged = true;
        }
      }

      let itemsSubtotal = 0;
      let hasSelfServiceTicketInItems = false;

      if (Array.isArray(o.items)) {
        o.items = o.items.map((it) => {
          if (!it || typeof it !== 'object') return it;
          const rawPrice = Number(it.price) || 0;
          const qty = Math.max(0, Number(it.quantity) || 0);
          const isFullSS =
            it.menuItemId === -1 ||
            String(it.name || '').includes('تمام‌بها') ||
            (String(it.name || '').includes('ورودی') && !String(it.name || '').includes('نیم‌بها'));
          const isHalfSS = it.menuItemId === -2 || String(it.name || '').includes('نیم‌بها');

          const itemCeiling = isFullSS
            ? MAX_SELF_SERVICE_UNIT
            : isHalfSS
            ? MAX_HALF_SERVICE_UNIT
            : isBeverageLabel(it.name)
            ? MAX_BEVERAGE_UNIT
            : MAX_MENU_FOOD_UNIT;

          let cleanPrice = Math.round(rawPrice);
          if (cleanPrice > itemCeiling) {
            const itRes = deinflateMonetaryValue(cleanPrice, itemCeiling);
            if (itRes.factor > 1) {
              cleanPrice = itRes.value;
              orderFactor = Math.max(orderFactor, itRes.factor);
              orderItemChanged = true;
            }
          }

          if (isFullSS) {
            hasSelfServiceTicketInItems = true;
            if (cleanSSUnitPrice && cleanSSUnitPrice > 0 && cleanPrice > MAX_SELF_SERVICE_UNIT) {
              cleanPrice = cleanSSUnitPrice;
              orderItemChanged = true;
            }
          } else if (isHalfSS) {
            hasSelfServiceTicketInItems = true;
            if (cleanSSUnitPrice && cleanSSUnitPrice > 0 && cleanPrice > MAX_HALF_SERVICE_UNIT) {
              cleanPrice = Math.round(cleanSSUnitPrice / 2);
              orderItemChanged = true;
            }
          }

          itemsSubtotal += Math.round(cleanPrice * qty);
          return {
            ...it,
            price: cleanPrice,
            quantity: qty,
          };
        });
      }

      if (
        o.invoiceMode === 'self_service' &&
        !hasSelfServiceTicketInItems &&
        (Number(o.selfServiceGuests) || 0) > 0 &&
        (cleanSSUnitPrice || 0) > 0
      ) {
        const fullG = Math.max(0, Number(o.selfServiceGuests) || 0);
        const halfG = Math.max(0, Number(o.selfServiceHalfPriceGuests) || 0);
        const uPrice = cleanSSUnitPrice || 0;
        itemsSubtotal += Math.round(fullG * uPrice) + Math.round(halfG * Math.round(uPrice / 2));
      }

      const totalGuests = Math.max(1, (Number(o.selfServiceGuests) || 0) + (Number(o.selfServiceHalfPriceGuests) || 0));
      const maxReasonableOrderTotal = Math.max(250000000 * mult, totalGuests * MAX_SELF_SERVICE_UNIT * 3);
      const rawTotal = Number(o.total) || 0;
      const rawCard = Number(o.cardAmount) || 0;
      const rawCash = Number(o.cashAmount) || 0;

      const isTotalInflated =
        rawTotal > maxReasonableOrderTotal ||
        rawCard > maxReasonableOrderTotal ||
        rawCash > maxReasonableOrderTotal ||
        (itemsSubtotal > 0 && rawTotal > itemsSubtotal * 1.5) ||
        (rawTotal > 0 && rawCash + rawCard > rawTotal * 1.5);

      if (isTotalInflated || orderItemChanged || orderFactor > 1) {
        if (orderFactor === 1) {
          const totRes = deinflateMonetaryValue(Math.max(rawTotal, rawCard, rawCash), maxReasonableOrderTotal);
          orderFactor = Math.max(2, totRes.factor);
        }
        if (cleanSSUnitPrice !== undefined) o.selfServiceUnitPrice = cleanSSUnitPrice;
        const repairedSubtotal = itemsSubtotal > 0 ? itemsSubtotal : Math.round((Number(o.subtotal) || rawTotal) / orderFactor);
        o.subtotal = repairedSubtotal;

        let discountAmt = 0;
        if (o.discountType === 'percent' && (Number(o.discountValue) || 0) > 0) {
          const pct = Math.min(100, Math.max(0, Number(o.discountValue) || 0));
          discountAmt = Math.round((repairedSubtotal * pct) / 100);
        } else if (o.discountType === 'amount' && (Number(o.discountValue) || 0) > 0) {
          o.discountValue = Math.min(repairedSubtotal, Math.round((Number(o.discountValue) || 0) / orderFactor));
          discountAmt = o.discountValue;
        }

        const taxable = Math.max(0, repairedSubtotal - discountAmt);
        const repairedTax =
          o.taxEnabled && (Number(o.taxPercentage) || 0) > 0
            ? Math.round((taxable * Number(o.taxPercentage)) / 100)
            : 0;
        o.taxAmount = repairedTax;
        const repairedTotal = Math.max(0, taxable + repairedTax);
        o.total = repairedTotal;

        if (o.paymentMethod === 'cash') {
          o.cashAmount = repairedTotal;
          o.cardAmount = 0;
        } else if (o.paymentMethod === 'card') {
          o.cashAmount = 0;
          o.cardAmount = repairedTotal;
        } else if (o.paymentMethod === 'credit') {
          o.cashAmount = 0;
          o.cardAmount = 0;
        } else if (o.paymentMethod === 'split') {
          const scaledCash = Math.min(repairedTotal, Math.max(0, Math.round((Number(o.cashAmount) || 0) / orderFactor)));
          o.cashAmount = scaledCash;
          o.cardAmount = Math.max(0, repairedTotal - scaledCash);
        }

        // COGS repair
        let cleanCogs = Number(o.cogsAmount) || 0;
        if (cleanCogs > repairedTotal * 1.5 && repairedTotal > 0) {
          cleanCogs = deinflateMonetaryValue(cleanCogs, Math.round(repairedTotal * 0.9)).value;
          o.cogsAmount = cleanCogs > 0 && cleanCogs <= repairedTotal ? cleanCogs : Math.round(repairedTotal * 0.45);
        }

        o._updatedAtMs = Math.max(nowTs, (Number(o._updatedAtMs) || 0) + 1000);
        modified = true;
      }

      if (o.invoiceNumber !== undefined && o.invoiceNumber !== null) {
        orderFactorByInvoiceNum.set(Number(o.invoiceNumber), { factor: orderFactor, order: o });
      }
      if (o.id !== undefined && o.id !== null) {
        orderFactorById.set(Number(o.id), { factor: orderFactor, order: o });
      }
    }
  }

  const repairedBankIds = new Set();
  if (Array.isArray(data.journalVouchers)) {
    for (const v of data.journalVouchers) {
      if (!v || typeof v !== 'object' || !Array.isArray(v.lines)) continue;
      let matchedOrder = null;
      let orderFactor = 1;
      if (v.type === 'auto_sale' && !String(v.description || '').includes('تولید آشپزخانه')) {
        if (v.referenceId !== undefined && orderFactorByInvoiceNum.has(Number(v.referenceId))) {
          const entry = orderFactorByInvoiceNum.get(Number(v.referenceId));
          matchedOrder = entry.order;
          orderFactor = entry.factor;
        } else if (v.referenceId !== undefined && orderFactorById.has(Number(v.referenceId))) {
          const entry = orderFactorById.get(Number(v.referenceId));
          matchedOrder = entry.order;
          orderFactor = entry.factor;
        } else if (v.description) {
          const match = String(v.description).match(/#(\d+)/);
          if (match && orderFactorByInvoiceNum.has(Number(match[1]))) {
            const entry = orderFactorByInvoiceNum.get(Number(match[1]));
            matchedOrder = entry.order;
            orderFactor = entry.factor;
          }
        }
      }

      if (matchedOrder && matchedOrder.total > 0) {
        const settlementDebit = v.lines
          .filter((l) => ['101', '102', '103'].includes(String(l && l.accountCode)))
          .reduce((s, l) => s + (Number(l.debit) || 0), 0);

        if (orderFactor > 1 || settlementDebit > matchedOrder.total * 5) {
          const rebuiltLines = [];
          const invNum = matchedOrder.invoiceNumber || v.referenceId || '';
          const payMethod = matchedOrder.paymentMethod || 'card';

          if (payMethod === 'cash') {
            rebuiltLines.push({ accountCode: '101', accountName: 'صندوق نقدی رستوران', debit: matchedOrder.total, credit: 0, description: `دریافت نقدی فاکتور #${invNum}` });
          } else if (payMethod === 'credit') {
            rebuiltLines.push({ accountCode: '103', accountName: 'حساب‌های دریافتنی (مشتریان و نسیه)', personName: matchedOrder.customerName || matchedOrder.customerPhone || 'مشتری نسیه', debit: matchedOrder.total, credit: 0, description: `فروش نسیه فاکتور #${invNum}` });
          } else if (payMethod === 'split') {
            const csh = Number(matchedOrder.cashAmount) || 0;
            const crd = Number(matchedOrder.cardAmount) || Math.max(0, matchedOrder.total - csh);
            if (csh > 0) rebuiltLines.push({ accountCode: '101', accountName: 'صندوق نقدی رستوران', debit: csh, credit: 0, description: `بخش نقدی فاکتور #${invNum}` });
            if (crd > 0) rebuiltLines.push({ accountCode: '102', accountName: 'موجودی بانک‌ها و کارتخوان‌ها', debit: crd, credit: 0, description: `بخش کارتخوان (${matchedOrder.bankName || v.bankName || ''}) فاکتور #${invNum}` });
          } else {
            rebuiltLines.push({ accountCode: '102', accountName: 'موجودی بانک‌ها و کارتخوان‌ها', debit: matchedOrder.total, credit: 0, description: `دریافت کارتخوان (${matchedOrder.bankName || v.bankName || ''}) فاکتور #${invNum}` });
          }

          const subtotal = Number(matchedOrder.subtotal) || matchedOrder.total;
          const taxAmt = Number(matchedOrder.taxAmount) || 0;
          const discountAmt = Math.max(0, subtotal + taxAmt - matchedOrder.total);

          if (discountAmt > 0) {
            rebuiltLines.push({ accountCode: '403', accountName: 'تخفیفات نقدی فروش', debit: discountAmt, credit: 0, description: `تخفیف فاکتور #${invNum}` });
          }

          if (matchedOrder.invoiceMode === 'self_service') {
            const fullG = Math.max(0, Number(matchedOrder.selfServiceGuests) || 0);
            const halfG = Math.max(0, Number(matchedOrder.selfServiceHalfPriceGuests) || 0);
            const uPrice = Number(matchedOrder.selfServiceUnitPrice) || 0;
            const ssPortion = Math.min(subtotal, Math.round(fullG * uPrice) + Math.round(halfG * Math.round(uPrice / 2)));
            const extraPortion = Math.max(0, subtotal - ssPortion);
            if (ssPortion > 0) rebuiltLines.push({ accountCode: '402', accountName: 'درآمد فیش سلف سرویس و نوشابه', debit: 0, credit: ssPortion, description: `فیش سلف سرویس (${fullG + halfG} نفر) #${invNum}` });
            if (extraPortion > 0) rebuiltLines.push({ accountCode: '401', accountName: 'درآمد فروش غذا و منو', debit: 0, credit: extraPortion, description: `آیتم‌های اضافی فاکتور #${invNum}` });
            if (ssPortion === 0 && extraPortion === 0) rebuiltLines.push({ accountCode: '402', accountName: 'درآمد فیش سلف سرویس و نوشابه', debit: 0, credit: subtotal, description: `فیش سلف سرویس #${invNum}` });
          } else {
            rebuiltLines.push({ accountCode: '401', accountName: 'درآمد فروش غذا و منو', debit: 0, credit: subtotal, description: `فروش منو فاکتور #${invNum}` });
          }

          if (taxAmt > 0) {
            rebuiltLines.push({ accountCode: '203', accountName: 'مالیات بر ارزش افزوده پرداختنی', debit: 0, credit: taxAmt, description: `مالیات فاکتور #${invNum}` });
          }

          const cogs = Number(matchedOrder.cogsAmount) || 0;
          if (cogs > 0) {
            rebuiltLines.push({ accountCode: '501', accountName: 'بهای تمام شده غذای فروش رفته (مصرف مواد و تولید)', debit: cogs, credit: 0, description: `بهای تمام شده اتوماتیک فاکتور #${invNum}` });
            rebuiltLines.push({ accountCode: '105', accountName: 'موجودی مواد اولیه انبار', debit: 0, credit: cogs, description: `خروج مواد اولیه مصرفی فاکتور #${invNum}` });
          }

          v.lines = rebuiltLines;
          v.totalAmount = rebuiltLines.reduce((sum, l) => sum + (Number(l.debit) || 0), 0);
          v._updatedAtMs = Math.max(nowTs, (Number(v._updatedAtMs) || 0) + 1000);
          if (v.bankId) repairedBankIds.add(Number(v.bankId));
          modified = true;
          continue;
        }
      }

      const MAX_VOUCHER_LINE = 500000000 * mult;
      let vFactor = 1;
      for (const l of v.lines) {
        const m = Math.max(Number(l && l.debit) || 0, Number(l && l.credit) || 0);
        if (m > MAX_VOUCHER_LINE) {
          vFactor = Math.max(vFactor, deinflateMonetaryValue(m, MAX_VOUCHER_LINE).factor);
        }
      }
      if (vFactor > 1) {
        v.lines = v.lines.map((l) => ({
          ...l,
          debit: Math.round((Number(l.debit) || 0) / vFactor),
          credit: Math.round((Number(l.credit) || 0) / vFactor),
        }));
        v.totalAmount = v.lines.reduce((sum, l) => sum + (Number(l.debit) || 0), 0);
        v._updatedAtMs = Math.max(nowTs, (Number(v._updatedAtMs) || 0) + 1000);
        if (v.bankId) repairedBankIds.add(Number(v.bankId));
        modified = true;
      }
    }
  }

  if (Array.isArray(data.bankAccounts)) {
    const MAX_BANK_BALANCE = 20000000000 * mult;
    for (const b of data.bankAccounts) {
      if (!b || typeof b !== 'object') continue;
      let bChanged = false;
      if (typeof b.initialBalance === 'number' && Math.abs(b.initialBalance) > MAX_BANK_BALANCE) {
        const res = deinflateMonetaryValue(b.initialBalance, MAX_BANK_BALANCE);
        if (res.factor > 1) { b.initialBalance = res.value; bChanged = true; }
      }
      const bId = b.id !== undefined ? Number(b.id) : undefined;
      const isBankAffected = bId !== undefined && repairedBankIds.has(bId);
      const isCurInflated = typeof b.currentBalance === 'number' && Math.abs(b.currentBalance) > MAX_BANK_BALANCE;
      if (isBankAffected || isCurInflated) {
        if (bId !== undefined && Array.isArray(data.journalVouchers)) {
          const matchingVouchers = data.journalVouchers.filter((v) => v && Number(v.bankId) === bId && Array.isArray(v.lines));
          if (matchingVouchers.length > 0) {
            let delta = 0;
            for (const v of matchingVouchers) {
              for (const line of v.lines) {
                if (String(line && line.accountCode) === '102') {
                  delta += (Number(line.debit) || 0) - (Number(line.credit) || 0);
                }
              }
            }
            const recomputed = (Number(b.initialBalance) || 0) + delta;
            if (b.currentBalance !== recomputed) { b.currentBalance = recomputed; bChanged = true; }
          } else if (isCurInflated) {
            const res = deinflateMonetaryValue(b.currentBalance, MAX_BANK_BALANCE);
            if (res.factor > 1) { b.currentBalance = res.value; bChanged = true; }
          }
        } else if (isCurInflated) {
          const res = deinflateMonetaryValue(b.currentBalance, MAX_BANK_BALANCE);
          if (res.factor > 1) { b.currentBalance = res.value; bChanged = true; }
        }
      }
      if (bChanged) {
        b._updatedAtMs = Math.max(nowTs, (Number(b._updatedAtMs) || 0) + 1000);
        modified = true;
      }
    }
  }

  if (Array.isArray(data.rawMaterials)) {
    for (const rm of data.rawMaterials) {
      if (!rm || typeof rm !== 'object') continue;
      let rmChanged = false;
      const ceiling = rm.unit === 'عدد' && isBeverageLabel(rm.name) ? MAX_BEVERAGE_UNIT : MAX_RAW_MATERIAL_UNIT;
      if (typeof rm.avgCost === 'number' && rm.avgCost > ceiling) {
        const res = deinflateMonetaryValue(rm.avgCost, ceiling);
        if (res.factor > 1) { rm.avgCost = res.value; rmChanged = true; }
      }
      if (typeof rm.lastPurchasePrice === 'number' && rm.lastPurchasePrice > ceiling) {
        const res = deinflateMonetaryValue(rm.lastPurchasePrice, ceiling);
        if (res.factor > 1) { rm.lastPurchasePrice = res.value; rmChanged = true; }
      }
      if (rmChanged) {
        rm._updatedAtMs = Math.max(nowTs, (Number(rm._updatedAtMs) || 0) + 1000);
        modified = true;
      }
    }
  }

  if (Array.isArray(data.inventoryTransactions)) {
    for (const tx of data.inventoryTransactions) {
      if (!tx || typeof tx !== 'object') continue;
      const ceiling = tx.unit === 'عدد' && isBeverageLabel(tx.materialName) ? MAX_BEVERAGE_UNIT : MAX_RAW_MATERIAL_UNIT;
      const uRes = deinflateMonetaryValue(tx.unitPrice, ceiling);
      const qty = Math.max(0, Number(tx.quantity) || 0);
      const balQty = Math.max(0, Number(tx.balanceQtyAfter) || 0);
      const expectedTotal = Math.round(qty * uRes.value);
      const expectedBalVal = Math.round(balQty * uRes.value);
      if (
        uRes.factor > 1 ||
        (typeof tx.totalPrice === 'number' && tx.totalPrice > Math.max(expectedTotal * 5, ceiling)) ||
        (typeof tx.balanceValueAfter === 'number' && tx.balanceValueAfter > Math.max(expectedBalVal * 5, ceiling * 10))
      ) {
        tx.unitPrice = uRes.value;
        tx.totalPrice = expectedTotal;
        tx.balanceValueAfter = expectedBalVal;
        tx._updatedAtMs = Math.max(nowTs, (Number(tx._updatedAtMs) || 0) + 1000);
        modified = true;
      }
    }
  }

  if (Array.isArray(data.cashClosures)) {
    const MAX_CLOSURE_SALES = 2000000000 * mult;
    for (const cc of data.cashClosures) {
      if (!cc || typeof cc !== 'object') continue;
      const avgOrderCeiling = 35000000 * mult;
      const oCount = Math.max(1, Number(cc.orderCount) || 1);
      const maxAllowedTotal = Math.min(MAX_CLOSURE_SALES, oCount * avgOrderCeiling);
      if (typeof cc.totalSales === 'number' && cc.totalSales > maxAllowedTotal) {
        const res = deinflateMonetaryValue(cc.totalSales, maxAllowedTotal);
        if (res.factor > 1) {
          const f = res.factor;
          cc.totalSales = Math.round((Number(cc.totalSales) || 0) / f);
          cc.expectedCash = Math.round((Number(cc.expectedCash) || 0) / f);
          cc.actualCash = Math.round((Number(cc.actualCash) || 0) / f);
          cc.cashDiscrepancy = cc.actualCash - cc.expectedCash;
          cc.totalCard = Math.round((Number(cc.totalCard) || 0) / f);
          cc.totalCredit = Math.round((Number(cc.totalCredit) || 0) / f);
          if (Array.isArray(cc.bankBreakdown)) {
            cc.bankBreakdown = cc.bankBreakdown.map((bb) => ({
              ...bb,
              amount: Math.round((Number(bb.amount) || 0) / f),
            }));
          }
          cc._updatedAtMs = Math.max(nowTs, (Number(cc._updatedAtMs) || 0) + 1000);
          modified = true;
        }
      }
    }
  }

  // 13. Normalize appUsers PINs (Persian/Arabic digits -> ASCII) and repair corrupted UTF-8 replacement characters
  if (Array.isArray(data.appUsers)) {
    const persianDigits = '۰۱۲۳۴۵۶۷۸۹';
    const arabicDigits = '٠١٢٣٤٥٦٧٨٩';
    const normalizePin = (raw) => {
      if (raw === undefined || raw === null) return '';
      let str = String(raw);
      for (let i = 0; i < 10; i++) {
        str = str.replace(new RegExp(persianDigits[i], 'g'), String(i));
        str = str.replace(new RegExp(arabicDigits[i], 'g'), String(i));
      }
      return str.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').trim();
    };
    for (const u of data.appUsers) {
      if (!u || typeof u !== 'object') continue;
      let userChanged = false;
      if (typeof u.pin === 'string' || typeof u.pin === 'number') {
        const cleanPin = normalizePin(u.pin);
        if (cleanPin && cleanPin !== u.pin) {
          u.pin = cleanPin;
          userChanged = true;
        }
      }
      if (typeof u.fullName === 'string' && u.fullName.includes('\uFFFD')) {
        const cleanName = u.fullName
          .replace(/امیر\s*حسی\uFFFD+/g, 'امیر حسین')
          .replace(/\uFFFD+/g, '')
          .trim();
        if (cleanName && cleanName !== u.fullName) {
          u.fullName = cleanName;
          userChanged = true;
        }
      }
      if (userChanged) {
        u._updatedAtMs = Math.max(nowTs, (Number(u._updatedAtMs) || 0) + 1000);
        modified = true;
      }
    }
  }

  return modified;
}

function ensureFiscal1405AndSystemAccountsCjs(dbObj) {
  if (!dbObj || typeof dbObj !== 'object') return false;
  let changed = false;

  if (Array.isArray(dbObj.fiscalYears) && dbObj.fiscalYears.length > 1) {
    const byCode = new Map();
    const deduped = [];
    for (const fy of dbObj.fiscalYears) {
      if (!fy || !fy.code) continue;
      const code = String(fy.code).trim();
      const prev = byCode.get(code);
      if (!prev) {
        byCode.set(code, fy);
        deduped.push(fy);
      } else {
        const prevClosed = Boolean(prev.isClosed || prev.status === 'closed');
        const curClosed = Boolean(fy.isClosed || fy.status === 'closed');
        if (!prevClosed && curClosed) {
          const idx = deduped.indexOf(prev);
          if (idx !== -1) deduped[idx] = fy;
          byCode.set(code, fy);
        }
        changed = true;
      }
    }
    if (changed) dbObj.fiscalYears = deduped;
  }

  if (hasDbData(dbObj) && (!Array.isArray(dbObj.fiscalYears) || dbObj.fiscalYears.length === 0)) {
    dbObj.fiscalYears = [
      {
        id: 1,
        code: '1405',
        title: 'سال مالی ۱۴۰۵',
        startDate: '2026-03-20T20:30:00.000Z',
        endDate: '2027-03-20T20:29:59.999Z',
        status: 'open',
        isClosed: false,
        notes: 'سال مالی جاری سیستم (شناسایی خودکار پایگاه داده)',
        createdAt: new Date(1).toISOString(),
        updatedAt: new Date(1).toISOString(),
        _isDefaultSeed: true,
        _updatedAtMs: 1,
      },
    ];
    changed = true;
  }

  if (hasDbData(dbObj)) {
    if (!Array.isArray(dbObj.accounts)) dbObj.accounts = [];
    const existingCodes = new Set(dbObj.accounts.map((a) => String((a && a.code) || '').trim()));
    const criticalClosingAccounts = [
      { code: '302', name: 'سود و زیان انباشته', type: 'equity', description: 'مانده سود و زیان سنواتی انتقال یافته از دوره‌های مالی گذشته' },
      { code: '303', name: 'خلاصه سود و زیان (بستن موقت)', type: 'equity', description: 'حساب واسط جهت بستن حساب‌های موقت در پایان سال مالی' },
      { code: '399', name: 'تراز افتتاحیه و اختتامیه', type: 'equity', description: 'حساب کنترلی جهت انتقال مانده ترازنامه بین سال‌های مالی' },
    ];
    let nextAccId = dbObj.accounts.reduce((m, a) => Math.max(m, Number(a && a.id) || 0), 0) + 1;
    for (const acc of criticalClosingAccounts) {
      if (!existingCodes.has(acc.code)) {
        dbObj.accounts.push({
          id: nextAccId++,
          code: acc.code,
          name: acc.name,
          type: acc.type,
          isSystem: true,
          description: acc.description,
          _isDefaultSeed: true,
          _updatedAtMs: 1,
        });
        existingCodes.add(acc.code);
        changed = true;
      }
    }
  }

  return changed;
}

// Sanitize central_db.json on startup: purge legacy deletedRecords, strip the 3 unauthorized demo banks, repair excess zero inflation, and ensure Fiscal Year 1405
(function sanitizeCentralDbOnStartup() {
  if (!fs.existsSync(DB_FILE)) return;
  try {
    const currentDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!currentDb || typeof currentDb !== 'object') return;
    let modified = false;
    const nowTs = Date.now();

    if (currentDb.deletedRecords) {
      delete currentDb.deletedRecords;
      modified = true;
    }

    if (Array.isArray(currentDb.bankAccounts)) {
      const filteredBanks = [];
      if (!currentDb.deletedRecordsV3 || typeof currentDb.deletedRecordsV3 !== 'object') {
        currentDb.deletedRecordsV3 = {};
      }
      if (!currentDb.deletedRecordsV3.bankAccounts) {
        currentDb.deletedRecordsV3.bankAccounts = {};
      }
      for (const b of currentDb.bankAccounts) {
        if (isLegacyDemoBank(b)) {
          modified = true;
          if (b.id !== undefined && b.id !== null) {
            currentDb.deletedRecordsV3.bankAccounts[String(b.id)] = nowTs;
            currentDb.deletedRecordsV3.bankAccounts['id:' + b.id] = nowTs;
          }
          if (b.bankName) {
            currentDb.deletedRecordsV3.bankAccounts['bank:' + b.bankName] = nowTs;
          }
        } else {
          filteredBanks.push(b);
        }
      }
      if (filteredBanks.length !== currentDb.bankAccounts.length) {
        currentDb.bankAccounts = filteredBanks;
      }
    }

    if (repairExcessZeroInflationOnDataObject(currentDb, nowTs)) {
      modified = true;
    }

    if (ensureFiscal1405AndSystemAccountsCjs(currentDb)) {
      modified = true;
    }

    // Ensure every record has a valid _updatedAtMs
    for (const table of ALL_SYNC_TABLES) {
      if (Array.isArray(currentDb[table])) {
        for (const rec of currentDb[table]) {
          if (rec && typeof rec === 'object' && !rec._updatedAtMs) {
            rec._updatedAtMs = nowTs;
            modified = true;
          }
        }
      }
    }

    if (modified) {
      const cleanJson = JSON.stringify(currentDb, null, 2);
      fs.writeFileSync(DB_FILE, cleanJson, 'utf8');
      try {
        fs.writeFileSync(path.join(DATA_DIR, 'latest_db_backup.json'), cleanJson, 'utf8');
      } catch (e) {}
    }
  } catch (e) {
    console.warn('[-] Startup sanitize check error:', e.message);
  }
})();

let currentRev = 1;
let lastRawResetRev = 0;

try {
  if (fs.existsSync(DB_FILE)) {
    const stat = fs.statSync(DB_FILE);
    currentRev = Math.max(1, Math.floor(stat.mtimeMs / 1000));
  }
} catch (e) {}

function getLocalIpAddresses() {
  const hostConfiguredIps = [];
  if (process.env.HOST_IP && process.env.HOST_IP.trim()) {
    process.env.HOST_IP.trim().split(/[\s,]+/).forEach((ip) => {
      if (ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) hostConfiguredIps.push(ip);
    });
  }
  try {
    const hostIpFile = path.join(DATA_DIR, 'server_host_ip.conf');
    if (fs.existsSync(hostIpFile)) {
      const content = fs.readFileSync(hostIpFile, 'utf8').trim();
      content.split(/[\s,]+/).forEach((ip) => {
        if (ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) && !hostConfiguredIps.includes(ip)) {
          hostConfiguredIps.push(ip);
        }
      });
    }
  } catch (e) {}

  const interfaces = os.networkInterfaces();
  const physicalIps = [];
  const virtualIps = [];

  for (const name of Object.keys(interfaces)) {
    const isVirtual = /virtual|vmware|vbox|docker|br-|veth|loopback|tap|hyper-v|vethernet|tailscale|zerotier|wsl/i.test(name);
    const ifaceList = interfaces[name];
    if (!ifaceList) continue;
    for (const iface of ifaceList) {
      if (iface.family === 'IPv4' && !iface.internal) {
        // Skip internal Docker bridge subnets 172.17.x.x - 172.31.x.x if host IPs exist
        const isDockerBridge = /^172\.(1[7-9]|2\d|3[0-1])\./.test(iface.address);
        if (isVirtual || isDockerBridge) {
          virtualIps.push(iface.address);
        } else {
          physicalIps.push(iface.address);
        }
      }
    }
  }

  const sortFn = (a, b) => {
    if (a.startsWith('192.168.') && !b.startsWith('192.168.')) return -1;
    if (!a.startsWith('192.168.') && b.startsWith('192.168.')) return 1;
    if (a.startsWith('10.') && !b.startsWith('10.')) return -1;
    if (!a.startsWith('10.') && b.startsWith('10.')) return 1;
    return a.localeCompare(b);
  };

  physicalIps.sort(sortFn);
  virtualIps.sort(sortFn);

  const combined = [...hostConfiguredIps, ...physicalIps];
  if (combined.length === 0) {
    combined.push(...virtualIps);
  }
  return Array.from(new Set(combined));
}

function hasDbData(obj) {
  if (!obj || typeof obj !== 'object') return false;
  let totalCount = 0;
  for (const t of ALL_SYNC_TABLES) {
    if (Array.isArray(obj[t])) {
      totalCount += obj[t].length;
    }
  }
  const hasDel =
    obj.deletedRecordsV3 &&
    typeof obj.deletedRecordsV3 === 'object' &&
    Object.keys(obj.deletedRecordsV3).length > 0;
  return totalCount > 0 || Boolean(hasDel);
}

function getItemTimestampMs(item) {
  if (!item || typeof item !== 'object') return 1;
  if (item._updatedAtMs && Number.isFinite(Number(item._updatedAtMs)) && Number(item._updatedAtMs) > 0) {
    return Number(item._updatedAtMs);
  }
  const fields = ['updatedAt', 'createdAt', 'closedAt', 'date', 'issueDate', 'employmentStartDate', 'startDate', 'endDate', 'closingCutoffDate'];
  for (const f of fields) {
    if (item[f]) {
      const t = new Date(item[f]).getTime();
      if (Number.isFinite(t) && t > 0) return t;
    }
  }
  return 1;
}

function getCanonicalKey(tableName, item) {
  if (!item || typeof item !== 'object') return '';
  const effId = item.id !== undefined && item.id !== null ? item.id : '';
  switch (tableName) {
    case 'settings':
      return 'settings_singleton';
    case 'orders':
      return String(item.invoiceNumber !== undefined && item.invoiceNumber !== null ? item.invoiceNumber : effId || '');
    case 'journalVouchers':
      return String(item.voucherNumber !== undefined && item.voucherNumber !== null ? item.voucherNumber : effId || '');
    case 'customers':
      return String(item.phone || effId || '');
    case 'cashClosures':
      return String(item.dateLabel || item.closedAt || effId || '');
    case 'kitchenProductions':
      return String(item.batchNumber || effId || '');
    case 'categories':
    case 'menuItems':
      return String(effId || item.name || '');
    case 'bankAccounts':
      return String(effId || (item.bankName ? `${item.bankName}_${item.cardNumber || ''}` : ''));
    case 'persons':
      return String(effId || (item.name ? `${item.name}_${item.role || ''}` : ''));
    case 'cheques':
      return String(item.chequeNumber || effId || '');
    case 'rawMaterials':
      return String(effId || item.name || '');
    case 'productionRecipes':
      return String(item.menuItemId || effId || '');
    case 'inventoryTransactions':
      return String(effId || `${item.materialId || ''}_${item.date || ''}_${item.type || ''}`);
    case 'appUsers':
      return String(item.username || effId || '').trim().toLowerCase();
    case 'accounts':
      return String(item.code || effId || '');
    case 'fiscalYears':
      return String(item.code || effId || '');
    default:
      return String(effId || item.code || item.name || '');
  }
}

function isRecordDeletedInMap(tableName, item, canonicalKey, deletedMap) {
  if (tableName === 'bankAccounts' && isLegacyDemoBank(item)) {
    return true;
  }
  const tableDel = deletedMap && deletedMap[tableName];
  if (!tableDel || typeof tableDel !== 'object') return false;

  let maxDelTs = 0;
  if (canonicalKey && tableDel[canonicalKey]) {
    maxDelTs = Math.max(maxDelTs, Number(tableDel[canonicalKey]) || 0);
  }
  if (item && typeof item === 'object') {
    if (item.id !== undefined && item.id !== null) {
      maxDelTs = Math.max(
        maxDelTs,
        Number(tableDel['id:' + item.id]) || 0,
        tableName !== 'orders' && tableName !== 'journalVouchers' ? (Number(tableDel[String(item.id)]) || 0) : 0
      );
    }
    if (item.invoiceNumber !== undefined && item.invoiceNumber !== null) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel[String(item.invoiceNumber)]) || 0);
    }
    if (item.voucherNumber !== undefined && item.voucherNumber !== null) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel[String(item.voucherNumber)]) || 0);
    }
    if (item.phone) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel[String(item.phone)]) || 0);
    }
    if (item.name) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel['name:' + item.name]) || 0);
    }
    if (item.bankName) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel['bank:' + item.bankName]) || 0);
    }
    if (item.username) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel[String(item.username)]) || 0);
    }
  }

  if (maxDelTs <= 0) return false;
  const itemTs = getItemTimestampMs(item);
  return maxDelTs >= itemTs;
}

function mergeDatabaseObjects(existing, incoming, preferIncoming) {
  if (!existing || typeof existing !== 'object') return incoming || {};
  if (!incoming || typeof incoming !== 'object') return existing || {};

  const result = { ...existing };
  delete result.deletedRecords;
  const nowTs = Date.now();

  // Merge deletedRecordsV3 tombstones from both existing and incoming
  const mergedDeleted = {};
  const sourceDelMaps = [existing.deletedRecordsV3, incoming.deletedRecordsV3];
  for (const src of sourceDelMaps) {
    if (!src || typeof src !== 'object') continue;
    for (const [table, keyMap] of Object.entries(src)) {
      if (!keyMap || typeof keyMap !== 'object') continue;
      if (!mergedDeleted[table]) mergedDeleted[table] = {};
      for (const [k, ts] of Object.entries(keyMap)) {
        const numTs = Number(ts) || 0;
        if (numTs > (mergedDeleted[table][k] || 0)) {
          mergedDeleted[table][k] = numTs;
        }
      }
    }
  }
  result.deletedRecordsV3 = mergedDeleted;

  const alreadyClosedFys = !preferIncoming && Array.isArray(existing.fiscalYears)
    ? existing.fiscalYears.filter((fy) => fy && (fy.isClosed || fy.status === 'closed'))
    : [];
  const CLOSED_GUARD_TABLES = new Set(['orders', 'journalVouchers', 'inventoryTransactions', 'kitchenProductions', 'cashClosures']);
  const isItemInClosedFyCjs = (item) => {
    if (!item || alreadyClosedFys.length === 0) return false;
    if (item.fiscalYearId !== undefined && item.fiscalYearId !== null) {
      if (alreadyClosedFys.some((f) => Number(f.id) === Number(item.fiscalYearId))) return true;
    }
    const rawD = item.date || item.createdAt || item.closedAt;
    if (!rawD) return false;
    const ms = new Date(rawD).getTime();
    if (!Number.isFinite(ms)) return false;
    return alreadyClosedFys.some((f) => {
      const sMs = new Date(f.startDate).getTime();
      const eMs = new Date(f.closingCutoffDate || f.endDate).getTime();
      return ms >= sMs && ms <= eMs;
    });
  };

  const mergeTableChronologically = (tableName, sortComparator) => {
    const map = new Map();
    const guardClosed = CLOSED_GUARD_TABLES.has(tableName) && alreadyClosedFys.length > 0;
    if (Array.isArray(existing[tableName])) {
      for (const item of existing[tableName]) {
        if (!item) continue;
        const k = getCanonicalKey(tableName, item);
        if (!k) continue;
        const lockedItem = guardClosed && isItemInClosedFyCjs(item);
        if (tableName === 'fiscalYears' || lockedItem || !isRecordDeletedInMap(tableName, item, k, mergedDeleted)) {
          map.set(k, item._updatedAtMs ? item : { ...item, _updatedAtMs: getItemTimestampMs(item) || nowTs });
        }
      }
    }
    if (Array.isArray(incoming[tableName])) {
      for (const item of incoming[tableName]) {
        if (!item) continue;
        const k = getCanonicalKey(tableName, item);
        if (!k) continue;
        const prev = map.get(k);
        if (tableName === 'fiscalYears' && !preferIncoming) {
          const incIsSeed = Boolean(item._isDefaultSeed) || getItemTimestampMs(item) <= 1000;
          if (map.size > 0 && incIsSeed) {
            continue;
          }
        }
        if (tableName === 'fiscalYears' && !preferIncoming && prev && (prev.isClosed || prev.status === 'closed')) {
          continue;
        }
        if (guardClosed && ((prev && isItemInClosedFyCjs(prev)) || isItemInClosedFyCjs(item))) {
          continue;
        }
        if (tableName !== 'fiscalYears' && isRecordDeletedInMap(tableName, item, k, mergedDeleted)) {
          map.delete(k);
          continue;
        }
        if (prev) {
          const prevIsDefaultSeed = Boolean(prev._isDefaultSeed);
          const incIsDefaultSeed = Boolean(item._isDefaultSeed) || getItemTimestampMs(item) <= 1000;
          if (incIsDefaultSeed && !prevIsDefaultSeed && !preferIncoming) {
            continue;
          }
          if (incIsDefaultSeed && prevIsDefaultSeed && !preferIncoming && (tableName === 'fiscalYears' || tableName === 'accounts')) {
            continue;
          }
          const prevTs = getItemTimestampMs(prev);
          const incTs = getItemTimestampMs(item);
          if (preferIncoming || (prevIsDefaultSeed && !incIsDefaultSeed) || incTs >= prevTs) {
            map.set(k, {
              ...prev,
              ...item,
              id: prev.id !== undefined ? prev.id : item.id,
              _updatedAtMs: preferIncoming ? Math.max(incTs, prevTs + 1000, nowTs) : Math.max(incTs, prevTs, 1),
            });
          }
        } else {
          map.set(
            k,
            preferIncoming
              ? { ...item, _updatedAtMs: Math.max(getItemTimestampMs(item), nowTs) }
              : item._updatedAtMs
              ? item
              : { ...item, _updatedAtMs: getItemTimestampMs(item) || nowTs }
          );
        }
      }
    }
    const arr = Array.from(map.values());
    if (sortComparator) {
      arr.sort(sortComparator);
    }
    result[tableName] = arr;
  };

  mergeTableChronologically('fiscalYears', (a, b) => new Date(a.startDate || 0).getTime() - new Date(b.startDate || 0).getTime());
  mergeTableChronologically('orders', (a, b) => (Number(a.invoiceNumber) || 0) - (Number(b.invoiceNumber) || 0));
  mergeTableChronologically('customers');
  mergeTableChronologically('journalVouchers', (a, b) => (Number(a.voucherNumber) || 0) - (Number(b.voucherNumber) || 0));
  mergeTableChronologically('inventoryTransactions');
  mergeTableChronologically('kitchenProductions');
  mergeTableChronologically('cashClosures');
  mergeTableChronologically('categories');
  mergeTableChronologically('menuItems');
  mergeTableChronologically('bankAccounts');
  mergeTableChronologically('persons');
  mergeTableChronologically('cheques');
  mergeTableChronologically('rawMaterials');
  mergeTableChronologically('productionRecipes');
  mergeTableChronologically('accounts');
  mergeTableChronologically('appUsers');

  // Settings: compare timestamps, deduplicate, and NEVER overwrite real bot tokens with empty strings
  if (Array.isArray(incoming.settings) && incoming.settings.length > 0) {
    if (Array.isArray(existing.settings) && existing.settings.length > 0) {
      const prevS = existing.settings[0];
      const incS = incoming.settings[0];
      const prevTs = getItemTimestampMs(prevS);
      const incTs = getItemTimestampMs(incS);
      const isIncDefault = Boolean(incS._isDefaultSeed) || incTs <= 1000;

      const mergedS = { ...prevS, ...incS };
      // Protect bot tokens & central license info
      for (const bf of ['baleBotToken', 'baleChatId', 'telegramBotToken', 'telegramChatId', 'logoUrl']) {
        if ((!incS[bf] || String(incS[bf]).trim() === '') && prevS[bf] && String(prevS[bf]).trim() !== '') {
          mergedS[bf] = prevS[bf];
        }
      }
      if (!incS.centralLicenseInfo && prevS.centralLicenseInfo) {
        mergedS.centralLicenseInfo = prevS.centralLicenseInfo;
      }
      if (isIncDefault && prevS.currencyUnit) {
        mergedS.currencyUnit = prevS.currencyUnit;
        mergedS.selfServicePricePerPerson = prevS.selfServicePricePerPerson;
      }
      mergedS.id = 1;
      mergedS._updatedAtMs = Math.max(incTs, prevTs, nowTs);
      mergedS._isDefaultSeed = false;
      result.settings = [mergedS];
    } else {
      result.settings = [{ ...incoming.settings[0], id: 1 }];
    }
  } else if (Array.isArray(existing.settings) && existing.settings.length > 0) {
    result.settings = [{ ...existing.settings[0], id: 1 }];
  }

  repairExcessZeroInflationOnDataObject(result, nowTs);
  ensureFiscal1405AndSystemAccountsCjs(result);

  result.version = incoming.version || existing.version || 8;
  result.exportedAt = new Date().toISOString();
  return result;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.sql': 'application/sql; charset=utf-8',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.msi': 'application/x-msi',
  '.zip': 'application/zip',
  '.bat': 'application/x-msdos-program',
};

const CJS_SESSION_SECRET = process.env.ARKA_SESSION_SECRET || crypto.randomBytes(32).toString('hex');

function signCjsToken(user) {
  const payloadObj = {
    id: user.id || 1,
    username: user.username || 'admin',
    fullName: user.fullName || 'مدیر کل سیستم',
    roleLabel: user.roleLabel || 'مدیر کل',
    isAdmin: Boolean(user.isAdmin),
    permissions: Array.isArray(user.permissions) ? user.permissions : [],
    iat: Date.now(),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', CJS_SESSION_SECRET).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifyCjsToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', CJS_SESSION_SECRET).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.iat && Date.now() - Number(parsed.iat) > 14 * 24 * 60 * 60 * 1000) return null;
    return parsed;
  } catch {
    return null;
  }
}

function requireCjsAuth(req, res) {
  const authHeader = String(req.headers && req.headers.authorization ? req.headers.authorization : '');
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match ? match[1].trim() : '';
  const user = verifyCjsToken(token);
  if (!user) {
    res.writeHead(401, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
    });
    res.end(JSON.stringify({ ok: false, error: 'احراز هویت الزامی است. لطفاً وارد سیستم شوید.' }));
    return null;
  }
  return user;
}

function readDbObjectSafeCjs() {
  if (!fs.existsSync(DB_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function getBackupCountsCjs(dataObj) {
  const d = dataObj && typeof dataObj === 'object' ? dataObj : {};
  return {
    orders: Array.isArray(d.orders) ? d.orders.length : 0,
    journalVouchers: Array.isArray(d.journalVouchers) ? d.journalVouchers.length : 0,
    inventoryTransactions: Array.isArray(d.inventoryTransactions) ? d.inventoryTransactions.length : 0,
    cashClosures: Array.isArray(d.cashClosures) ? d.cashClosures.length : 0,
    menuItems: Array.isArray(d.menuItems) ? d.menuItems.length : 0,
    bankAccounts: Array.isArray(d.bankAccounts) ? d.bankAccounts.length : 0,
    rawMaterials: Array.isArray(d.rawMaterials) ? d.rawMaterials.length : 0,
    appUsers: Array.isArray(d.appUsers) ? d.appUsers.length : 0,
    persons: Array.isArray(d.persons) ? d.persons.length : 0,
    customers: Array.isArray(d.customers) ? d.customers.length : 0,
  };
}

let cachedDistBuildId = '';
let cachedDistBuildIdCheckedAt = 0;
function getDistBuildIdCjs() {
  const now = Date.now();
  if (cachedDistBuildId && now - cachedDistBuildIdCheckedAt < 3000) {
    return cachedDistBuildId;
  }
  cachedDistBuildIdCheckedAt = now;
  try {
    const idxPath = path.join(DIST_DIR, 'index.html');
    if (fs.existsSync(idxPath)) {
      const stat = fs.statSync(idxPath);
      const html = fs.readFileSync(idxPath, 'utf8');
      const m = html.match(/index-[A-Za-z0-9_-]+\.js/);
      cachedDistBuildId = m ? `${m[0]}_${Math.round(stat.mtimeMs)}` : `dist_${Math.round(stat.mtimeMs)}`;
      return cachedDistBuildId;
    }
  } catch {}
  return cachedDistBuildId || '1';
}

let lastAutobackupWriteMs = 0;
let pendingSqlSnapshotTimer = null;
function scheduleAsyncSqlSnapshotCjs(dataObj, rev) {
  if (pendingSqlSnapshotTimer) clearTimeout(pendingSqlSnapshotTimer);
  pendingSqlSnapshotTimer = setTimeout(() => {
    pendingSqlSnapshotTimer = null;
    try {
      const archiveBuf = encodeArkaBackupArchiveCjs(dataObj, rev, typeof lastRawResetRev === 'number' ? lastRawResetRev : 0);
      fs.writeFileSync(path.join(DATA_DIR, 'latest_pg_backup.arkabak'), archiveBuf);
    } catch {}
  }, 4000);
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, DELETE');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, X-Requested-With, Access-Control-Request-Private-Network');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (parsedUrl.pathname.startsWith('/api/db/') || parsedUrl.pathname === '/api/backup/run-auto') {
      if (!requireCjsAuth(req, res)) {
        return;
      }
    }

    if (parsedUrl.pathname === '/api/license/status' && req.method === 'GET') {
      const record = getOrCreateServerLicenseRecord();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(JSON.stringify({
        ok: true,
        isActivated: Boolean(record.isActivated),
        systemCode: record.systemCode,
        licenseKey: record.isActivated ? record.licenseKey : undefined,
        activatedAt: record.activatedAt || undefined,
        isEmergencyOverride: Boolean(record.isEmergencyOverride),
        serverHostname: getEffectiveHostname(),
      }));
      return;
    }

    if (parsedUrl.pathname === '/api/license/activate' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const userKey = String(payload.licenseKey || '').trim().toUpperCase();
          const clientSystemCode = String(payload.clientSystemCode || '').trim().toUpperCase();
          const record = getOrCreateServerLicenseRecord();

          let targetCode = record.systemCode;
          let check = isKeyValidForCode(userKey, record.systemCode);

          if (!check.valid && clientSystemCode) {
            const clientCheck = isKeyValidForCode(userKey, clientSystemCode);
            if (clientCheck.valid) {
              check = clientCheck;
              targetCode = clientSystemCode;
            }
          }

          if (!check.valid) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
              ok: false,
              message: 'کد فعال‌سازی وارد شده معتبر نمی‌باشد.',
            }));
            return;
          }

          const updatedRecord = {
            systemCode: targetCode,
            licenseKey: userKey,
            activatedAt: new Date().toISOString(),
            isActivated: true,
            isEmergencyOverride: check.isEmergency,
          };

          fs.writeFileSync(LICENSE_FILE, JSON.stringify(updatedRecord, null, 2), 'utf8');

          if (fs.existsSync(DB_FILE)) {
            try {
              const dbData = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
              if (Array.isArray(dbData?.settings) && dbData.settings.length > 0) {
                dbData.settings[0].centralLicenseInfo = updatedRecord;
                fs.writeFileSync(DB_FILE, JSON.stringify(dbData, null, 2), 'utf8');
                currentRev += 1;
              }
            } catch (e) {}
          }

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true,
            ...updatedRecord,
            message: 'لایسنس روی سرور مرکزی فعال شد و تمامی کلاینت‌های شبکه به صورت خودکار فعال گردیدند.',
          }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, message: err.message }));
        }
      });
      return;
    }

    if (parsedUrl.pathname === '/api/db/version' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(JSON.stringify({
        ok: true,
        rev: currentRev,
        lastRawResetRev,
        appBuildId: getDistBuildIdCjs(),
        serverTimeMs: Date.now(),
        lastModified: new Date().toISOString(),
      }));
      return;
    }

    if (parsedUrl.pathname === '/api/db/state' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      if (fs.existsSync(DB_FILE)) {
        try {
          const content = fs.readFileSync(DB_FILE, 'utf8');
          res.end(JSON.stringify({
            ok: true,
            rev: currentRev,
            serverTimeMs: Date.now(),
            data: JSON.parse(content),
          }));
          return;
        } catch (e) {}
      }
      res.end(JSON.stringify({ ok: false, rev: currentRev, serverTimeMs: Date.now(), data: null }));
      return;
    }

    if (parsedUrl.pathname === '/api/network/info' && req.method === 'GET') {
      const localIps = getLocalIpAddresses();
      const customDomain = getSavedDomain();
      const activePort = detectPort();
      const publicPort = detectPublicPort(req);
      let domainUrl = '';
      if (customDomain) {
        if (customDomain.startsWith('http://') || customDomain.startsWith('https://')) {
          domainUrl = customDomain;
        } else if (customDomain.includes(':')) {
          domainUrl = `http://${customDomain}`;
        } else {
          domainUrl = os.platform() === 'linux' ? `https://${customDomain}` : `http://${customDomain}:${publicPort}`;
        }
      }
      const portSuffix = publicPort === 80 || publicPort === 443 ? '' : `:${publicPort}`;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
      });
      res.end(JSON.stringify({
        ok: true,
        hostname: getEffectiveHostname(),
        platform: os.platform(),
        isLinuxServer: os.platform() === 'linux',
        port: publicPort,
        internalPort: activePort,
        publicPort,
        localIps,
        customDomain,
        domainUrl,
        primaryUrl: localIps.length > 0 ? `http://${localIps[0]}${portSuffix}` : `http://localhost${portSuffix}`,
        serverTime: new Date().toISOString(),
        serverTimeMs: Date.now(),
        rev: currentRev,
      }));
      return;
    }

    if (parsedUrl.pathname === '/api/network/set-domain' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const cleanDomain = String(payload.domain || '').trim();
          fs.writeFileSync(path.join(DATA_DIR, 'server_domain.conf'), cleanDomain, 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, domain: cleanDomain, message: 'دامنه اختصاصی سرور ذخیره گردید.' }));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'خطا در ثبت دامنه سرور.' }));
        }
      });
      return;
    }

    if (parsedUrl.pathname === '/api/network/set-port' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const newPort = Number(payload.port);
          if (newPort && newPort >= 80 && newPort < 65535) {
            fs.writeFileSync(path.join(DATA_DIR, 'server_port.conf'), String(newPort), 'utf8');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, port: newPort, message: 'پورت سرور ذخیره گردید.' }));
          } else {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'شماره پورت نامعتبر است.' }));
          }
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'خطا در ثبت پورت.' }));
        }
      });
      return;
    }

    if (parsedUrl.pathname === '/api/printers/list' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
      });
      const { exec } = require('child_process');
      if (os.platform() === 'win32') {
        exec('powershell -NoProfile -Command "Get-CimInstance Win32_Printer | Select-Object -ExpandProperty Name"', { timeout: 4000 }, (err, stdout) => {
          if (!err && stdout) {
            const printers = stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            res.end(JSON.stringify({ ok: true, printers }));
          } else {
            exec('wmic printer get name', { timeout: 3000 }, (err2, stdout2) => {
              if (!err2 && stdout2) {
                const printers = stdout2.split(/\r?\n/).map(s => s.trim()).filter(s => s && s !== 'Name');
                res.end(JSON.stringify({ ok: true, printers }));
              } else {
                res.end(JSON.stringify({ ok: false, printers: [] }));
              }
            });
          }
        });
      } else {
        exec('lpstat -e', { timeout: 3000 }, (err, stdout) => {
          if (!err && stdout) {
            const printers = stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            res.end(JSON.stringify({ ok: true, printers }));
          } else {
            res.end(JSON.stringify({ ok: false, printers: [] }));
          }
        });
      }
      return;
    }

    if (parsedUrl.pathname === '/api/db/settings' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const incomingSettings = payload.settings && typeof payload.settings === 'object' ? payload.settings : payload;
          if (!incomingSettings || typeof incomingSettings !== 'object') {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'ساختار تنظیمات معتبر نیست.' }));
            return;
          }

          let existingData = readDbObjectSafeCjs() || {};
          if (!existingData || typeof existingData !== 'object') existingData = {};
          const prevSetting = Array.isArray(existingData.settings) && existingData.settings[0] ? existingData.settings[0] : {};
          const nowMs = Date.now();
          const mergedSetting = {
            ...prevSetting,
            ...incomingSettings,
            id: prevSetting.id || incomingSettings.id || 1,
            _isDefaultSeed: false,
            _updatedAtMs: Math.max(nowMs, Number(incomingSettings._updatedAtMs) || 0, (Number(prevSetting._updatedAtMs) || 0) + 1),
          };
          for (const bf of ['baleBotToken', 'baleChatId', 'telegramBotToken', 'telegramChatId', 'logoUrl']) {
            if (incomingSettings[bf] === undefined && prevSetting[bf] !== undefined) {
              mergedSetting[bf] = prevSetting[bf];
            }
          }
          if (!mergedSetting.centralLicenseInfo && prevSetting.centralLicenseInfo) {
            mergedSetting.centralLicenseInfo = prevSetting.centralLicenseInfo;
          }

          existingData.settings = [mergedSetting];
          const tmpFile = DB_FILE + '.tmp';
          fs.writeFileSync(tmpFile, JSON.stringify(existingData), 'utf8');
          fs.renameSync(tmpFile, DB_FILE);

          currentRev += 1;
          writeBotConfigEnvCjs(mergedSetting);
          scheduleAsyncSqlSnapshotCjs(existingData, currentRev);
          writePostgresSnapshotToLocalPg(existingData, currentRev);

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true,
            rev: currentRev,
            serverTimeMs: nowMs,
            settings: mergedSetting,
          }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (parsedUrl.pathname === '/api/db/sync' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const clientRev = Number(payload.clientRevision) || 0;
          const preSyncRev = currentRev;

          let existingData = null;
          if (fs.existsSync(DB_FILE)) {
            try {
              existingData = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
            } catch (e) {}
          }

          const serverHasData = hasDbData(existingData);
          const clientHasData = hasDbData(payload.data);
          const forceOverwrite = Boolean(payload.forceOverwrite);

          if (serverHasData && !clientHasData && !forceOverwrite) {
            res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
              ok: false,
              isOutdated: true,
              rev: currentRev,
              serverTimeMs: Date.now(),
              error: 'دیتابیس سرور دارای اطلاعات موجود است و کلاینت خالی مجاز به پاک کردن آن نیست.'
            }));
            return;
          }

          let finalDataToSave = payload.data;
          let shouldReturnMerged = false;
          if (payload.data && (clientHasData || forceOverwrite)) {
            if (serverHasData && existingData) {
              const nowMs = Date.now();
              if (forceOverwrite || nowMs - lastAutobackupWriteMs > 180000) {
                lastAutobackupWriteMs = nowMs;
                try {
                  fs.writeFileSync(
                    path.join(BACKUP_DIR, 'central_db_autobackup.json'),
                    JSON.stringify(existingData),
                    'utf8'
                  );
                } catch (e) {}
              }

              if (!forceOverwrite) {
                finalDataToSave = mergeDatabaseObjects(existingData, payload.data, false);
                shouldReturnMerged = clientRev > 0 && clientRev < preSyncRev;
              } else {
                finalDataToSave = mergeDatabaseObjects(existingData, payload.data, true);
                shouldReturnMerged = false;
              }
            }

            const finalJson = JSON.stringify(finalDataToSave);
            const tmpFile = DB_FILE + '.tmp';
            fs.writeFileSync(tmpFile, finalJson, 'utf8');
            fs.renameSync(tmpFile, DB_FILE);
            currentRev += forceOverwrite ? 100 : 1;
            scheduleAsyncSqlSnapshotCjs(finalDataToSave, currentRev);
            writePostgresSnapshotToLocalPg(finalDataToSave, currentRev);
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true,
            rev: currentRev,
            serverTimeMs: Date.now(),
            merged: shouldReturnMerged,
            data: shouldReturnMerged ? finalDataToSave : undefined,
          }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (parsedUrl.pathname === '/api/db/raw-reset' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          if (payload.data) {
            const cleanData = { ...payload.data, deletedRecords: {}, deletedRecordsV3: {} };
            delete cleanData.deletedRecords;
            const jsonContent = JSON.stringify(cleanData);
            fs.writeFileSync(DB_FILE, jsonContent, 'utf8');
          }
          currentRev += 1000;
          lastRawResetRev = currentRev;
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, rev: currentRev, serverTimeMs: Date.now() }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/send-bot-backup') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const { token, chatId, caption, fileName, backupJson, platform, triggerLabel } = payload;
          const hostDomain = platform === 'bale' ? 'https://tapi.bale.ai' : 'https://api.telegram.org';

          if (!token || !chatId) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'توکن یا شناسه چت ارسال نشده است.' }));
            return;
          }

          let dataObj = null;
          if (backupJson) {
            try { dataObj = JSON.parse(backupJson); } catch {}
          }
          if (!dataObj && fs.existsSync(DB_FILE)) {
            try { dataObj = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
          }
          if (!dataObj) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'اطلاعات دیتابیس برای تهیه خروجی فشرده یافت نشد.' }));
            return;
          }

          const archiveBuf = encodeArkaBackupArchiveCjs(dataObj, currentRev, typeof lastRawResetRev === 'number' ? lastRawResetRev : 0);
          const pad = (n) => String(n).padStart(2, '0');
          const now = new Date();
          const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}`;
          const archiveFileName = fileName ? String(fileName).replace(/\.(json|sql)$/i, '.arkabak') : `arka_backup_${stamp}.arkabak`;
          const s = Array.isArray(dataObj.settings) ? dataObj.settings[0] : {};
          const ordersCount = Array.isArray(dataObj.orders) ? dataObj.orders.length : 0;
          const vouchersCount = Array.isArray(dataObj.journalVouchers) ? dataObj.journalVouchers.length : 0;
          const sizeText = archiveBuf.length >= 1024 * 1024 ? `${(archiveBuf.length / (1024 * 1024)).toFixed(2)} MB` : `${Math.max(1, Math.round(archiveBuf.length / 1024))} KB`;
          const finalCaption = caption || (
            `🐘 فایل پشتیبان جامع فوق‌فشرده آرکا سیستم\n` +
            `🏢 نام مجموعه: ${(s && s.restaurantName) || 'آرکا'}\n` +
            `🔔 نوع ارسال: ${triggerLabel || 'ارسال بکاپ فوق‌فشرده'}\n` +
            `🧾 فاکتورها: ${ordersCount} | 📒 اسناد حسابداری: ${vouchersCount}\n` +
            `📦 حجم فایل فشرده: ${sizeText}`
          );

          try { fs.writeFileSync(path.join(DATA_DIR, 'latest_pg_backup.arkabak'), archiveBuf); } catch {}

          const result = await sendBotMessageNode(token, chatId, finalCaption, archiveFileName, archiveBuf, hostDomain, 'application/octet-stream');
          if (result && result.ok) {
            writeAutoBackupLastSentMsCjs(Date.now());
            lastAutoBackupFailCooldownMsCjs = 0;
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ...result,
            engine: 'postgresql',
            sizeBytes: archiveBuf.length,
            counts: { orders: ordersCount, journalVouchers: vouchersCount },
          }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/sync-backup') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          if (payload.backupJson) {
            fs.writeFileSync(path.join(DATA_DIR, 'latest_db_backup.json'), payload.backupJson, 'utf8');
            if (payload.overwriteCentral || !fs.existsSync(DB_FILE)) {
              try {
                const parsedBackup = JSON.parse(payload.backupJson);
                const nowTs = Date.now();
                delete parsedBackup.deletedRecords;
                parsedBackup.deletedRecordsV3 = {};
                for (const t of ALL_SYNC_TABLES) {
                  if (Array.isArray(parsedBackup[t])) {
                    parsedBackup[t] = parsedBackup[t].map((r) =>
                      r && typeof r === 'object' ? { ...r, _updatedAtMs: nowTs } : r
                    );
                  }
                }
                ensureFiscal1405AndSystemAccountsCjs(parsedBackup);
                const cleanJson = JSON.stringify(parsedBackup);
                fs.writeFileSync(DB_FILE, cleanJson, 'utf8');
                currentRev += 1000;
              } catch (e) {
                fs.writeFileSync(DB_FILE, payload.backupJson, 'utf8');
                currentRev += 1000;
              }
            }
          }
          if (payload.settings) {
            const s = payload.settings;
            const envLines = [
              `RESTAURANT_NAME="${String(s.restaurantName || 'Arka').replace(/"/g, '')}"`,
              `BALE_BOT_TOKEN="${String(s.baleBotToken || '').trim()}"`,
              `BALE_CHAT_ID="${String(s.baleChatId || '').trim()}"`,
              `TELEGRAM_BOT_TOKEN="${String(s.telegramBotToken || '').trim()}"`,
              `TELEGRAM_CHAT_ID="${String(s.telegramChatId || '').trim()}"`,
            ];
            fs.writeFileSync(path.join(DATA_DIR, 'bot_config.env'), envLines.join('\n') + '\n', 'utf8');
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, rev: currentRev }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false }));
        }
      });
      return;
    }

    // Auth Bootstrap & PIN Authentication Endpoints
    if (req.method === 'GET' && parsedUrl.pathname === '/api/auth/bootstrap') {
      const dataObj = readDbObjectSafeCjs() || {};
      const firstSetting = Array.isArray(dataObj.settings) ? dataObj.settings[0] : {};
      const activeUsers = (Array.isArray(dataObj.appUsers) ? dataObj.appUsers : [])
        .filter((u) => u && u.isActive !== false)
        .map((u) => ({
          id: u.id || 1,
          username: u.username || '',
          fullName: u.fullName || '',
          roleLabel: u.roleLabel || '',
          isAdmin: Boolean(u.isAdmin),
        }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache, no-store' });
      res.end(JSON.stringify({
        ok: true,
        restaurantName: (firstSetting && firstSetting.restaurantName) || 'رستوران و سلف سرویس آرکا',
        requireLoginOnStart: activeUsers.length > 0 || Boolean(firstSetting && firstSetting.requireLoginOnStart !== false),
        users: activeUsers,
      }));
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/auth/terminal-session') {
      const dataObj = readDbObjectSafeCjs() || {};
      const activeUsers = (Array.isArray(dataObj.appUsers) ? dataObj.appUsers : []).filter((u) => u && u.isActive !== false);
      if (activeUsers.length > 0) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache, no-store' });
        res.end(JSON.stringify({ ok: false, requirePin: true, error: 'ورود با نام کاربری و رمز عبور الزامی است.' }));
        return;
      }
      const bootstrapUser = {
        id: 0,
        username: 'admin',
        fullName: 'مدیر کل سیستم',
        roleLabel: 'مدیر کل',
        isAdmin: true,
        permissions: [],
      };
      const token = signCjsToken(bootstrapUser);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache, no-store' });
      res.end(JSON.stringify({ ok: true, token, user: bootstrapUser }));
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/auth/pin-login') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          const normPin = (val) =>
            String(val == null ? '' : val)
              .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
              .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
              .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
              .replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10))
              .trim();
          const payload = JSON.parse(body || '{}');
          const enteredPin = normPin(payload.pin);
          const uname = String(payload.username || '').trim().toLowerCase();
          const targetId = payload.userId !== undefined && payload.userId !== null ? Number(payload.userId) : null;
          const dataObj = readDbObjectSafeCjs() || {};
          const users = (Array.isArray(dataObj.appUsers) ? dataObj.appUsers : []).filter((u) => u && u.isActive !== false);
          let target = uname
            ? users.find((u) => String(u.username || '').trim().toLowerCase() === uname)
            : null;
          if (!uname && targetId !== null) {
            target = users.find((u) => Number(u.id) === targetId);
          }
          const matched = target && enteredPin && (() => {
            const expectedPin = normPin(target.pin);
            if (expectedPin) return expectedPin === enteredPin;
            if (target.isAdmin && String(target.username || '').trim().toLowerCase() === 'admin') {
              return enteredPin === '1234';
            }
            return false;
          })() ? target : null;
          if (!matched) {
            res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache, no-store' });
            res.end(JSON.stringify({ ok: false, error: 'نام کاربری یا رمز عبور / کد پین وارد شده صحیح نیست.' }));
            return;
          }
          const safeUser = {
            id: matched.id,
            username: matched.username,
            fullName: matched.fullName,
            roleLabel: matched.roleLabel,
            isAdmin: Boolean(matched.isAdmin),
            permissions: Array.isArray(matched.permissions) ? matched.permissions : [],
          };
          const token = signCjsToken(safeUser);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache, no-store' });
          res.end(JSON.stringify({ ok: true, token, user: safeUser }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/api/db/export') {
      const dataObj = readDbObjectSafeCjs() || {};
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache, no-store' });
      res.end(JSON.stringify({ ok: true, engine: 'postgresql', rev: currentRev, data: dataObj, serverTimeMs: Date.now() }));
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/api/db/export-archive') {
      const dataObj = readDbObjectSafeCjs() || {};
      const archiveBuf = encodeArkaBackupArchiveCjs(dataObj, currentRev, typeof lastRawResetRev === 'number' ? lastRawResetRev : 0);
      const counts = getBackupCountsCjs(dataObj);
      triggerServerSideAutoBackup('manual_export');

      if (parsedUrl.searchParams.get('download') === '1') {
        const stamp = new Date().toISOString().split('T')[0];
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="arka_backup_${stamp}.arkabak"`,
          'Cache-Control': 'no-cache, no-store',
        });
        res.end(archiveBuf);
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache, no-store' });
      res.end(JSON.stringify({
        ok: true,
        engine: 'postgresql',
        format: 'arkabak2',
        rev: currentRev,
        counts,
        sizeBytes: archiveBuf.length,
        archiveBase64: archiveBuf.toString('base64'),
        serverTimeMs: Date.now(),
      }));
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/db/restore-archive') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const archiveBase64 = String(payload.archiveBase64 || '');
          if (!archiveBase64.trim()) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'فایل پشتیبان فشرده ارسال نشده است.' }));
            return;
          }
          const rawBuf = Buffer.from(archiveBase64, 'base64');
          let parsedObj;
          if (isArkaBackupArchiveBufferCjs(rawBuf)) {
            parsedObj = decodeArkaBackupArchiveCjs(rawBuf).data;
          } else {
            const txt = rawBuf.toString('utf8').trim();
            const parsed = JSON.parse(txt);
            parsedObj = parsed && parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
          }
          if (!parsedObj || typeof parsedObj !== 'object') {
            throw new Error('ساختار فایل پشتیبان نامعتبر است.');
          }
          triggerServerSideAutoBackup('pre_restore');
          const nowTs = Date.now();
          const cleanData = { ...parsedObj, deletedRecordsV3: parsedObj.deletedRecordsV3 || {} };
          delete cleanData.deletedRecords;
          for (const t of ALL_SYNC_TABLES) {
            if (Array.isArray(cleanData[t])) {
              cleanData[t] = cleanData[t].map((r) => (r && typeof r === 'object' ? { ...r, _updatedAtMs: nowTs } : r));
            }
          }
          ensureFiscal1405AndSystemAccountsCjs(cleanData);
          const tmpFile = DB_FILE + '.tmp';
          fs.writeFileSync(tmpFile, JSON.stringify(cleanData), 'utf8');
          fs.renameSync(tmpFile, DB_FILE);
          currentRev += 1000;
          lastRawResetRev = currentRev;
          writePostgresSnapshotToLocalPg(cleanData, currentRev);
          scheduleAsyncSqlSnapshotCjs(cleanData, currentRev);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, rev: currentRev, counts: getBackupCountsCjs(cleanData), serverTimeMs: Date.now() }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: (err && err.message) || 'خطا در بازیابی بکاپ فشرده.' }));
        }
      });
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/api/db/export-sql') {
      const dataObj = readDbObjectSafeCjs() || {};
      const sql = generatePostgresSqlDumpCjs(dataObj, currentRev);
      const counts = getBackupCountsCjs(dataObj);
      triggerServerSideAutoBackup('manual_export');

      if (parsedUrl.searchParams.get('download') === '1') {
        const stamp = new Date().toISOString().split('T')[0];
        res.writeHead(200, {
          'Content-Type': 'application/sql; charset=utf-8',
          'Content-Disposition': `attachment; filename="arka_postgres_backup_${stamp}.sql"`,
          'Cache-Control': 'no-cache, no-store',
        });
        res.end(sql);
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache, no-store' });
      res.end(JSON.stringify({
        ok: true,
        engine: 'postgresql',
        rev: currentRev,
        counts,
        sql,
        serverTimeMs: Date.now(),
      }));
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/db/restore-sql') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const sqlContent = String(payload.sql || '');
          if (!sqlContent.trim()) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'فایل SQL ارسال نشده است.' }));
            return;
          }
          triggerServerSideAutoBackup('pre_restore');
          // If connected to PostgreSQL and psql/pg Pool is available, execute inside a transaction
          const dbUrl = process.env.DATABASE_URL || '';
          if (dbUrl) {
            try {
              const { Pool } = require('pg');
              const pool = global.__arkaPgPool || new Pool({ connectionString: dbUrl, max: 3 });
              global.__arkaPgPool = pool;
              await pool.query(sqlContent);
            } catch (pgErr) {
              console.warn('Restore SQL PG warning:', pgErr.message);
            }
          }
          currentRev += 1000;
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, rev: currentRev }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/backup/run-auto') {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const out = await runScheduledPostgresAutoBackupCjs(Boolean(payload && payload.force));
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, ...out }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: (err && err.message) || 'خطا در اجرای بکاپ خودکار' }));
        }
      });
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/db/auto-backup-run') {
      const savedPaths = triggerServerSideAutoBackup('scheduled_run');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, engine: 'postgresql', rev: currentRev, savedPaths }));
      return;
    }

    // Windows & Linux Automatic PostgreSQL (.sql) Backup on Close endpoint
    if (req.method === 'POST' && parsedUrl.pathname === '/api/db/backup-on-close') {
      try {
        const savedPaths = triggerServerSideAutoBackup('app_close_api');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, engine: 'postgresql', savedPaths }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    // Static file serving with anti-cache headers for HTML & Service Workers
    let safePath = path.normalize(decodeURIComponent(parsedUrl.pathname)).replace(/^(\.\.[/\\])+/, '');
    if (safePath === '/' || safePath === '\\') {
      safePath = '/index.html';
    }

    let filePath = path.join(DIST_DIR, safePath);
    const requestedExt = path.extname(safePath).toLowerCase();
    const isStaticAssetPath =
      safePath.startsWith('/assets/') ||
      safePath.startsWith('\\assets\\') ||
      (requestedExt && requestedExt !== '.html');

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      if (isStaticAssetPath) {
        res.writeHead(404, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
          'CDN-Cache-Control': 'no-store',
          'Cloudflare-CDN-Cache-Control': 'no-store',
          'Surrogate-Control': 'no-store',
        });
        res.end('Asset Not Found');
        return;
      }
      filePath = path.join(DIST_DIR, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    fs.readFile(filePath, (err, content) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Internal Server Error');
        return;
      }
      const isNoStoreAsset =
        ext === '.html' ||
        ext === '.webmanifest' ||
        safePath.includes('sw.js') ||
        safePath.includes('registerSW');
      const isCompressible =
        ext === '.html' ||
        ext === '.js' ||
        ext === '.mjs' ||
        ext === '.css' ||
        ext === '.json' ||
        ext === '.webmanifest' ||
        ext === '.svg';

      let bodyToSend = content;
      const headers = {
        'Content-Type': contentType,
      };

      if (isNoStoreAsset) {
        headers['Cache-Control'] = 'no-cache, no-store, must-revalidate, max-age=0';
        headers['CDN-Cache-Control'] = 'no-store';
        headers['Cloudflare-CDN-Cache-Control'] = 'no-store';
        headers['Surrogate-Control'] = 'no-store';
        headers['Pragma'] = 'no-cache';
        headers['Expires'] = '0';
      } else {
        headers['Cache-Control'] = 'public, max-age=31536000, immutable';
      }

      const acceptEnc = String(req.headers['accept-encoding'] || '');
      if (isCompressible && content.length > 1024 && /\bgzip\b/i.test(acceptEnc)) {
        try {
          bodyToSend = zlib.gzipSync(content, { level: 6 });
          headers['Content-Encoding'] = 'gzip';
          headers['Vary'] = 'Accept-Encoding';
        } catch {
          bodyToSend = content;
        }
      }

      headers['Content-Length'] = String(bodyToSend.length);
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(bodyToSend);
      }
    });
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Server Error');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const localIps = getLocalIpAddresses();
  console.log('\n' + '═'.repeat(66));
  console.log('       سامانه جامع رستوران و کترینگ آرکا - سرور مرکزی');
  console.log('         ARKA RESTAURANT CENTRAL PRODUCTION SERVER');
  console.log('═'.repeat(66));
  console.log(`[✔] سرور مرکزی با موفقیت روی پورت ${PORT} آماده به کار شد.`);
  console.log(`[★] دسترسی روی همین رایانه:   http://localhost:${PORT}`);
  if (localIps.length > 0) {
    console.log('[★] آدرس‌های دسترسی شبکه محلی (LAN / Wi-Fi):');
    localIps.forEach((ip) => {
      console.log(`    👉 http://${ip}:${PORT}`);
    });
  }
  console.log('═'.repeat(66) + '\n');

  // Autonomous Server-Side Scheduled Bot Auto-Backup Loop (checks every 2 minutes)
  setTimeout(() => {
    runScheduledPostgresAutoBackupCjs(false).catch(() => {});
  }, 30000);
  setInterval(() => {
    runScheduledPostgresAutoBackupCjs(false).catch(() => {});
  }, 2 * 60 * 1000);
});
