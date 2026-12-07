import {
  bigint,
  boolean,
  doublePrecision,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

// Firebase Auth linked users table (mandatory for Cloud SQL + Firebase Auth integration)
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at').defaultNow(),
});

// 1. System Settings (singleton row id: 1)
export const settings = pgTable('settings', {
  id: serial('id').primaryKey(),
  restaurantName: text('restaurant_name').notNull().default(''),
  phone: text('phone').notNull().default(''),
  address: text('address').notNull().default(''),
  website: text('website').notNull().default(''),
  instagram: text('instagram').notNull().default(''),
  telegram: text('telegram').notNull().default(''),
  logoUrl: text('logo_url').notNull().default(''),
  taxEnabled: boolean('tax_enabled').notNull().default(false),
  taxPercentage: doublePrecision('tax_percentage').notNull().default(9),
  requireCustomerPhone: boolean('require_customer_phone').notNull().default(false),
  currencyUnit: text('currency_unit').notNull().default('rial'),
  selfServicePricePerPerson: bigint('self_service_price_per_person', { mode: 'number' }).notNull().default(0),
  selfServiceTitle: text('self_service_title').notNull().default(''),
  defaultSodaPrice: bigint('default_soda_price', { mode: 'number' }).notNull().default(0),
  defaultDoughPrice: bigint('default_dough_price', { mode: 'number' }).notNull().default(0),
  defaultWaterPrice: bigint('default_water_price', { mode: 'number' }).notNull().default(0),
  defaultDelsterPrice: bigint('default_delster_price', { mode: 'number' }).notNull().default(0),
  quickBeverages: jsonb('quick_beverages').$type<any[]>(),
  defaultInvoiceMode: text('default_invoice_mode').notNull().default('self_service'),
  lockSelfServiceMode: boolean('lock_self_service_mode').notNull().default(true),
  autoPrintReceipt: boolean('auto_print_receipt').default(false),
  printerName: text('printer_name'),
  printerPaperWidth: text('printer_paper_width'),
  terminalRole: text('terminal_role'),
  centralServerAddress: text('central_server_address'),
  autoBackupEnabled: boolean('auto_backup_enabled').notNull().default(false),
  autoBackupIntervalHours: integer('auto_backup_interval_hours').notNull().default(1),
  telegramBotToken: text('telegram_bot_token').notNull().default(''),
  telegramChatId: text('telegram_chat_id').notNull().default(''),
  baleBotToken: text('bale_bot_token').notNull().default(''),
  baleChatId: text('bale_chat_id').notNull().default(''),
  lastAutoBackupAt: text('last_auto_backup_at'),
  lastAutoBackupStatus: text('last_auto_backup_status'),
  isRawInitialized: boolean('is_raw_initialized').notNull().default(false),
  requireLoginOnStart: boolean('require_login_on_start').notNull().default(false),
  autoBackupBeforeUpdate: boolean('auto_backup_before_update').notNull().default(true),
  hideCostPriceFromKitchen: boolean('hide_cost_price_from_kitchen').notNull().default(false),
  centralLicenseInfo: jsonb('central_license_info').$type<Record<string, any> | null>(),
  quickBeveragesCurrencySynced: boolean('quick_beverages_currency_synced').default(true),
  isDefaultSeed: boolean('is_default_seed').default(false),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 2. POS Staff Users
export const appUsers = pgTable('app_users', {
  id: serial('id').primaryKey(),
  username: text('username').notNull().unique(),
  fullName: text('full_name').notNull(),
  pin: text('pin').notNull(),
  roleLabel: text('role_label').notNull(),
  isAdmin: boolean('is_admin').notNull().default(false),
  permissions: jsonb('permissions').$type<string[]>().notNull().default([]),
  isActive: boolean('is_active').notNull().default(true),
  isDefaultSeed: boolean('is_default_seed').default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 3. Menu Categories
export const categories = pgTable('categories', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  isDefaultSeed: boolean('is_default_seed').default(false),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 4. Menu Items
export const menuItems = pgTable('menu_items', {
  id: serial('id').primaryKey(),
  categoryId: integer('category_id').notNull(),
  name: text('name').notNull(),
  price: bigint('price', { mode: 'number' }).notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  image: text('image'),
  isQuickBeverage: boolean('is_quick_beverage').default(false),
  isDefaultSeed: boolean('is_default_seed').default(false),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 5. Customers
export const customers = pgTable('customers', {
  id: serial('id').primaryKey(),
  phone: text('phone').notNull(),
  name: text('name').notNull(),
  subscriptionCode: text('subscription_code').notNull().default(''),
  address: text('address').notNull().default(''),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 6. POS & Self-Service Sales Orders
export const orders = pgTable('orders', {
  id: serial('id').primaryKey(),
  invoiceNumber: integer('invoice_number').notNull().unique(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  customerPhone: text('customer_phone').notNull().default(''),
  customerName: text('customer_name'),
  customerSubscriptionCode: text('customer_subscription_code'),
  customerAddress: text('customer_address'),
  items: jsonb('items').$type<any[]>().notNull().default([]),
  subtotal: bigint('subtotal', { mode: 'number' }).notNull().default(0),
  discountType: text('discount_type').notNull().default('none'),
  discountValue: bigint('discount_value', { mode: 'number' }).notNull().default(0),
  taxEnabled: boolean('tax_enabled').notNull().default(false),
  taxPercentage: doublePrecision('tax_percentage').notNull().default(0),
  taxAmount: bigint('tax_amount', { mode: 'number' }).notNull().default(0),
  total: bigint('total', { mode: 'number' }).notNull().default(0),
  status: text('status').notNull().default('paid'),
  invoiceMode: text('invoice_mode').default('self_service'),
  selfServiceGuests: integer('self_service_guests'),
  selfServiceHalfPriceGuests: integer('self_service_half_price_guests'),
  selfServiceUnitPrice: bigint('self_service_unit_price', { mode: 'number' }),
  selfServiceHalfPriceUnitPrice: bigint('self_service_half_price_unit_price', { mode: 'number' }),
  selfServiceDrinkNote: text('self_service_drink_note'),
  paymentMethod: text('payment_method'),
  bankId: integer('bank_id'),
  bankName: text('bank_name'),
  cashAmount: bigint('cash_amount', { mode: 'number' }),
  cardAmount: bigint('card_amount', { mode: 'number' }),
  personId: integer('person_id'),
  cogsAmount: bigint('cogs_amount', { mode: 'number' }),
  fiscalYearId: integer('fiscal_year_id'),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 6b. Fiscal Years
export const fiscalYears = pgTable('fiscal_years', {
  id: serial('id').primaryKey(),
  code: text('code').notNull(),
  title: text('title').notNull(),
  startDate: timestamp('start_date').notNull(),
  endDate: timestamp('end_date').notNull(),
  status: text('status').notNull().default('open'),
  isClosed: boolean('is_closed').notNull().default(false),
  closedAt: timestamp('closed_at'),
  closingCutoffDate: timestamp('closing_cutoff_date'),
  closedByName: text('closed_by_name'),
  closingTempVoucherId: integer('closing_temp_voucher_id'),
  closingTempVoucherNumber: integer('closing_temp_voucher_number'),
  closingFinalVoucherId: integer('closing_final_voucher_id'),
  closingFinalVoucherNumber: integer('closing_final_voucher_number'),
  openingVoucherId: integer('opening_voucher_id'),
  openingVoucherNumber: integer('opening_voucher_number'),
  nextFiscalYearId: integer('next_fiscal_year_id'),
  previousFiscalYearId: integer('previous_fiscal_year_id'),
  closingSummary: jsonb('closing_summary').$type<Record<string, any> | null>(),
  notes: text('notes'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 7. Chart of Accounts
export const accounts = pgTable('accounts', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  type: text('type').notNull(),
  isSystem: boolean('is_system').notNull().default(true),
  description: text('description'),
  isDefaultSeed: boolean('is_default_seed').default(false),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 8. Bank Accounts & POS Terminals
export const bankAccounts = pgTable('bank_accounts', {
  id: serial('id').primaryKey(),
  bankName: text('bank_name').notNull(),
  accountNumber: text('account_number').notNull().default(''),
  cardNumber: text('card_number').notNull().default(''),
  iban: text('iban'),
  posTerminalId: text('pos_terminal_id'),
  hasPos: boolean('has_pos').default(true),
  hasChequeBook: boolean('has_cheque_book').default(false),
  chequeBookSeries: text('cheque_book_series'),
  chequeBookPages: integer('cheque_book_pages').default(50),
  initialBalance: bigint('initial_balance', { mode: 'number' }).notNull().default(0),
  currentBalance: bigint('current_balance', { mode: 'number' }).notNull().default(0),
  isDefaultPos: boolean('is_default_pos').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 9. Persons (Customers, Suppliers, Staff)
export const persons = pgTable('persons', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  role: text('role').notNull(),
  phone: text('phone').notNull().default(''),
  code: text('code'),
  address: text('address'),
  description: text('description'),
  initialBalance: bigint('initial_balance', { mode: 'number' }).default(0),
  monthlySalary: bigint('monthly_salary', { mode: 'number' }).default(0),
  employmentStartDate: timestamp('employment_start_date'),
  accrueCurrentMonthImmediately: boolean('accrue_current_month_immediately').default(true),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 10. Double-Entry Journal Vouchers
export const journalVouchers = pgTable('journal_vouchers', {
  id: serial('id').primaryKey(),
  voucherNumber: integer('voucher_number').notNull().unique(),
  date: timestamp('date').notNull().defaultNow(),
  description: text('description').notNull().default(''),
  type: text('type').notNull(),
  referenceId: integer('reference_id'),
  salaryPeriodKey: text('salary_period_key'),
  bankId: integer('bank_id'),
  bankName: text('bank_name'),
  lines: jsonb('lines').$type<any[]>().notNull().default([]),
  totalAmount: bigint('total_amount', { mode: 'number' }).notNull().default(0),
  fiscalYearId: integer('fiscal_year_id'),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 11. Cheques
export const cheques = pgTable('cheques', {
  id: serial('id').primaryKey(),
  chequeNumber: text('cheque_number').notNull(),
  type: text('type').notNull(),
  amount: bigint('amount', { mode: 'number' }).notNull().default(0),
  issueDate: timestamp('issue_date').notNull(),
  dueDate: timestamp('due_date').notNull(),
  bankId: integer('bank_id'),
  bankName: text('bank_name').notNull().default(''),
  personId: integer('person_id'),
  personName: text('person_name').notNull().default(''),
  description: text('description').notNull().default(''),
  status: text('status').notNull().default('pending'),
  clearedAt: timestamp('cleared_at'),
  fiscalYearId: integer('fiscal_year_id'),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 12. Raw Materials (Warehouse)
export const rawMaterials = pgTable('raw_materials', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  unit: text('unit').notNull().default('عدد'),
  unitsPerPackage: doublePrecision('units_per_package'),
  currentQty: doublePrecision('current_qty').notNull().default(0),
  minQty: doublePrecision('min_qty').notNull().default(0),
  avgCost: bigint('avg_cost', { mode: 'number' }).notNull().default(0),
  lastPurchasePrice: bigint('last_purchase_price', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 13. Inventory Transactions (Kardex)
export const inventoryTransactions = pgTable('inventory_transactions', {
  id: serial('id').primaryKey(),
  materialId: integer('material_id').notNull(),
  materialName: text('material_name').notNull(),
  unit: text('unit').notNull().default('عدد'),
  date: timestamp('date').notNull().defaultNow(),
  type: text('type').notNull(),
  quantity: doublePrecision('quantity').notNull().default(0),
  unitPrice: bigint('unit_price', { mode: 'number' }).notNull().default(0),
  totalPrice: bigint('total_price', { mode: 'number' }).notNull().default(0),
  balanceQtyAfter: doublePrecision('balance_qty_after').notNull().default(0),
  balanceValueAfter: bigint('balance_value_after', { mode: 'number' }).notNull().default(0),
  personId: integer('person_id'),
  personName: text('person_name'),
  paymentMethod: text('payment_method'),
  bankName: text('bank_name'),
  description: text('description').notNull().default(''),
  fiscalYearId: integer('fiscal_year_id'),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 14. Production Recipes (BOM)
export const productionRecipes = pgTable('production_recipes', {
  id: serial('id').primaryKey(),
  menuItemId: integer('menu_item_id').notNull().unique(),
  menuItemName: text('menu_item_name').notNull(),
  ingredients: jsonb('ingredients').$type<any[]>().notNull().default([]),
  laborCost: bigint('labor_cost', { mode: 'number' }).notNull().default(0),
  overheadCost: bigint('overhead_cost', { mode: 'number' }).notNull().default(0),
  packagingCost: bigint('packaging_cost', { mode: 'number' }).notNull().default(0),
  notes: text('notes'),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 15. Kitchen Productions
export const kitchenProductions = pgTable('kitchen_productions', {
  id: serial('id').primaryKey(),
  batchNumber: integer('batch_number').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  shiftLabel: text('shift_label').notNull().default(''),
  chefName: text('chef_name').notNull().default(''),
  items: jsonb('items').$type<any[]>().notNull().default([]),
  materialConsumptions: jsonb('material_consumptions').$type<any[]>().notNull().default([]),
  totalPortions: integer('total_portions').notNull().default(0),
  totalMaterialsCost: bigint('total_materials_cost', { mode: 'number' }).notNull().default(0),
  totalLaborAndOverheadCost: bigint('total_labor_and_overhead_cost', { mode: 'number' }).notNull().default(0),
  totalBatchCost: bigint('total_batch_cost', { mode: 'number' }).notNull().default(0),
  notes: text('notes'),
  fiscalYearId: integer('fiscal_year_id'),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 16. Cash Closures (Z-Reports)
export const cashClosures = pgTable('cash_closures', {
  id: serial('id').primaryKey(),
  closedAt: timestamp('closed_at').notNull().defaultNow(),
  dateLabel: text('date_label').notNull(),
  cashierName: text('cashier_name').notNull().default(''),
  totalSales: bigint('total_sales', { mode: 'number' }).notNull().default(0),
  orderCount: integer('order_count').notNull().default(0),
  selfServiceCount: integer('self_service_count').notNull().default(0),
  expectedCash: bigint('expected_cash', { mode: 'number' }).notNull().default(0),
  actualCash: bigint('actual_cash', { mode: 'number' }).notNull().default(0),
  cashDiscrepancy: bigint('cash_discrepancy', { mode: 'number' }).notNull().default(0),
  totalCard: bigint('total_card', { mode: 'number' }).notNull().default(0),
  totalCredit: bigint('total_credit', { mode: 'number' }).notNull().default(0),
  bankBreakdown: jsonb('bank_breakdown').$type<any[]>().notNull().default([]),
  notes: text('notes'),
  fiscalYearId: integer('fiscal_year_id'),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull().default(1),
});

// 17. Sync Tombstones (replaces deletedRecordsV3 in JSON files)
export const syncTombstones = pgTable(
  'sync_tombstones',
  {
    tableName: text('table_name').notNull(),
    recordKey: text('record_key').notNull(),
    deletedAtMs: bigint('deleted_at_ms', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tableName, t.recordKey] })]
);

// 18. Database Revision & Sync Metadata
export const dbMeta = pgTable('db_meta', {
  key: text('key').primaryKey(),
  rev: integer('rev').notNull().default(1),
  lastRawResetRev: integer('last_raw_reset_rev').notNull().default(0),
  updatedAt: timestamp('updated_at').defaultNow(),
});
