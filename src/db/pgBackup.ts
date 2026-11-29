import { exportFullDatabaseFromPg } from './repository.ts';

type PgColType = 'int' | 'float' | 'bool' | 'text' | 'jsonb' | 'timestamp';

interface ColumnSpec {
  sqlCol: string;
  jsKey: string;
  type: PgColType;
}

interface TableSpec {
  sqlTable: string;
  dataKey: string;
  hasSerialId: boolean;
  columns: ColumnSpec[];
}

const TABLE_SPECS: TableSpec[] = [
  {
    sqlTable: 'settings',
    dataKey: 'settings',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'restaurant_name', jsKey: 'restaurantName', type: 'text' },
      { sqlCol: 'phone', jsKey: 'phone', type: 'text' },
      { sqlCol: 'address', jsKey: 'address', type: 'text' },
      { sqlCol: 'website', jsKey: 'website', type: 'text' },
      { sqlCol: 'instagram', jsKey: 'instagram', type: 'text' },
      { sqlCol: 'telegram', jsKey: 'telegram', type: 'text' },
      { sqlCol: 'logo_url', jsKey: 'logoUrl', type: 'text' },
      { sqlCol: 'tax_enabled', jsKey: 'taxEnabled', type: 'bool' },
      { sqlCol: 'tax_percentage', jsKey: 'taxPercentage', type: 'float' },
      { sqlCol: 'require_customer_phone', jsKey: 'requireCustomerPhone', type: 'bool' },
      { sqlCol: 'currency_unit', jsKey: 'currencyUnit', type: 'text' },
      { sqlCol: 'self_service_price_per_person', jsKey: 'selfServicePricePerPerson', type: 'int' },
      { sqlCol: 'self_service_title', jsKey: 'selfServiceTitle', type: 'text' },
      { sqlCol: 'default_soda_price', jsKey: 'defaultSodaPrice', type: 'int' },
      { sqlCol: 'default_dough_price', jsKey: 'defaultDoughPrice', type: 'int' },
      { sqlCol: 'default_water_price', jsKey: 'defaultWaterPrice', type: 'int' },
      { sqlCol: 'default_delster_price', jsKey: 'defaultDelsterPrice', type: 'int' },
      { sqlCol: 'quick_beverages', jsKey: 'quickBeverages', type: 'jsonb' },
      { sqlCol: 'default_invoice_mode', jsKey: 'defaultInvoiceMode', type: 'text' },
      { sqlCol: 'lock_self_service_mode', jsKey: 'lockSelfServiceMode', type: 'bool' },
      { sqlCol: 'auto_print_receipt', jsKey: 'autoPrintReceipt', type: 'bool' },
      { sqlCol: 'printer_name', jsKey: 'printerName', type: 'text' },
      { sqlCol: 'printer_paper_width', jsKey: 'printerPaperWidth', type: 'text' },
      { sqlCol: 'terminal_role', jsKey: 'terminalRole', type: 'text' },
      { sqlCol: 'central_server_address', jsKey: 'centralServerAddress', type: 'text' },
      { sqlCol: 'auto_backup_enabled', jsKey: 'autoBackupEnabled', type: 'bool' },
      { sqlCol: 'auto_backup_interval_hours', jsKey: 'autoBackupIntervalHours', type: 'int' },
      { sqlCol: 'telegram_bot_token', jsKey: 'telegramBotToken', type: 'text' },
      { sqlCol: 'telegram_chat_id', jsKey: 'telegramChatId', type: 'text' },
      { sqlCol: 'bale_bot_token', jsKey: 'baleBotToken', type: 'text' },
      { sqlCol: 'bale_chat_id', jsKey: 'baleChatId', type: 'text' },
      { sqlCol: 'last_auto_backup_at', jsKey: 'lastAutoBackupAt', type: 'text' },
      { sqlCol: 'last_auto_backup_status', jsKey: 'lastAutoBackupStatus', type: 'text' },
      { sqlCol: 'is_raw_initialized', jsKey: 'isRawInitialized', type: 'bool' },
      { sqlCol: 'require_login_on_start', jsKey: 'requireLoginOnStart', type: 'bool' },
      { sqlCol: 'auto_backup_before_update', jsKey: 'autoBackupBeforeUpdate', type: 'bool' },
      { sqlCol: 'hide_cost_price_from_kitchen', jsKey: 'hideCostPriceFromKitchen', type: 'bool' },
      { sqlCol: 'central_license_info', jsKey: 'centralLicenseInfo', type: 'jsonb' },
      { sqlCol: 'quick_beverages_currency_synced', jsKey: '_quickBeveragesCurrencySynced', type: 'bool' },
      { sqlCol: 'is_default_seed', jsKey: '_isDefaultSeed', type: 'bool' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'app_users',
    dataKey: 'appUsers',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'username', jsKey: 'username', type: 'text' },
      { sqlCol: 'full_name', jsKey: 'fullName', type: 'text' },
      { sqlCol: 'pin', jsKey: 'pin', type: 'text' },
      { sqlCol: 'role_label', jsKey: 'roleLabel', type: 'text' },
      { sqlCol: 'is_admin', jsKey: 'isAdmin', type: 'bool' },
      { sqlCol: 'permissions', jsKey: 'permissions', type: 'jsonb' },
      { sqlCol: 'is_active', jsKey: 'isActive', type: 'bool' },
      { sqlCol: 'is_default_seed', jsKey: '_isDefaultSeed', type: 'bool' },
      { sqlCol: 'created_at', jsKey: 'createdAt', type: 'timestamp' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'categories',
    dataKey: 'categories',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'name', jsKey: 'name', type: 'text' },
      { sqlCol: 'is_default_seed', jsKey: '_isDefaultSeed', type: 'bool' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'menu_items',
    dataKey: 'menuItems',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'category_id', jsKey: 'categoryId', type: 'int' },
      { sqlCol: 'name', jsKey: 'name', type: 'text' },
      { sqlCol: 'price', jsKey: 'price', type: 'int' },
      { sqlCol: 'is_active', jsKey: 'isActive', type: 'bool' },
      { sqlCol: 'image', jsKey: 'image', type: 'text' },
      { sqlCol: 'is_quick_beverage', jsKey: 'isQuickBeverage', type: 'bool' },
      { sqlCol: 'is_default_seed', jsKey: '_isDefaultSeed', type: 'bool' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'customers',
    dataKey: 'customers',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'phone', jsKey: 'phone', type: 'text' },
      { sqlCol: 'name', jsKey: 'name', type: 'text' },
      { sqlCol: 'subscription_code', jsKey: 'subscriptionCode', type: 'text' },
      { sqlCol: 'address', jsKey: 'address', type: 'text' },
      { sqlCol: 'created_at', jsKey: 'createdAt', type: 'timestamp' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'accounts',
    dataKey: 'accounts',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'code', jsKey: 'code', type: 'text' },
      { sqlCol: 'name', jsKey: 'name', type: 'text' },
      { sqlCol: 'type', jsKey: 'type', type: 'text' },
      { sqlCol: 'is_system', jsKey: 'isSystem', type: 'bool' },
      { sqlCol: 'description', jsKey: 'description', type: 'text' },
      { sqlCol: 'is_default_seed', jsKey: '_isDefaultSeed', type: 'bool' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'bank_accounts',
    dataKey: 'bankAccounts',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'bank_name', jsKey: 'bankName', type: 'text' },
      { sqlCol: 'account_number', jsKey: 'accountNumber', type: 'text' },
      { sqlCol: 'card_number', jsKey: 'cardNumber', type: 'text' },
      { sqlCol: 'iban', jsKey: 'iban', type: 'text' },
      { sqlCol: 'pos_terminal_id', jsKey: 'posTerminalId', type: 'text' },
      { sqlCol: 'has_pos', jsKey: 'hasPos', type: 'bool' },
      { sqlCol: 'has_cheque_book', jsKey: 'hasChequeBook', type: 'bool' },
      { sqlCol: 'cheque_book_series', jsKey: 'chequeBookSeries', type: 'text' },
      { sqlCol: 'cheque_book_pages', jsKey: 'chequeBookPages', type: 'int' },
      { sqlCol: 'initial_balance', jsKey: 'initialBalance', type: 'int' },
      { sqlCol: 'current_balance', jsKey: 'currentBalance', type: 'int' },
      { sqlCol: 'is_default_pos', jsKey: 'isDefaultPos', type: 'bool' },
      { sqlCol: 'is_active', jsKey: 'isActive', type: 'bool' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'persons',
    dataKey: 'persons',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'name', jsKey: 'name', type: 'text' },
      { sqlCol: 'role', jsKey: 'role', type: 'text' },
      { sqlCol: 'phone', jsKey: 'phone', type: 'text' },
      { sqlCol: 'code', jsKey: 'code', type: 'text' },
      { sqlCol: 'address', jsKey: 'address', type: 'text' },
      { sqlCol: 'description', jsKey: 'description', type: 'text' },
      { sqlCol: 'initial_balance', jsKey: 'initialBalance', type: 'int' },
      { sqlCol: 'monthly_salary', jsKey: 'monthlySalary', type: 'int' },
      { sqlCol: 'employment_start_date', jsKey: 'employmentStartDate', type: 'timestamp' },
      { sqlCol: 'accrue_current_month_immediately', jsKey: 'accrueCurrentMonthImmediately', type: 'bool' },
      { sqlCol: 'created_at', jsKey: 'createdAt', type: 'timestamp' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'raw_materials',
    dataKey: 'rawMaterials',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'name', jsKey: 'name', type: 'text' },
      { sqlCol: 'unit', jsKey: 'unit', type: 'text' },
      { sqlCol: 'units_per_package', jsKey: 'unitsPerPackage', type: 'float' },
      { sqlCol: 'current_qty', jsKey: 'currentQty', type: 'float' },
      { sqlCol: 'min_qty', jsKey: 'minQty', type: 'float' },
      { sqlCol: 'avg_cost', jsKey: 'avgCost', type: 'int' },
      { sqlCol: 'last_purchase_price', jsKey: 'lastPurchasePrice', type: 'int' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'production_recipes',
    dataKey: 'productionRecipes',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'menu_item_id', jsKey: 'menuItemId', type: 'int' },
      { sqlCol: 'menu_item_name', jsKey: 'menuItemName', type: 'text' },
      { sqlCol: 'ingredients', jsKey: 'ingredients', type: 'jsonb' },
      { sqlCol: 'labor_cost', jsKey: 'laborCost', type: 'int' },
      { sqlCol: 'overhead_cost', jsKey: 'overheadCost', type: 'int' },
      { sqlCol: 'packaging_cost', jsKey: 'packagingCost', type: 'int' },
      { sqlCol: 'notes', jsKey: 'notes', type: 'text' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'orders',
    dataKey: 'orders',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'invoice_number', jsKey: 'invoiceNumber', type: 'int' },
      { sqlCol: 'created_at', jsKey: 'createdAt', type: 'timestamp' },
      { sqlCol: 'customer_phone', jsKey: 'customerPhone', type: 'text' },
      { sqlCol: 'customer_name', jsKey: 'customerName', type: 'text' },
      { sqlCol: 'customer_subscription_code', jsKey: 'customerSubscriptionCode', type: 'text' },
      { sqlCol: 'customer_address', jsKey: 'customerAddress', type: 'text' },
      { sqlCol: 'items', jsKey: 'items', type: 'jsonb' },
      { sqlCol: 'subtotal', jsKey: 'subtotal', type: 'int' },
      { sqlCol: 'discount_type', jsKey: 'discountType', type: 'text' },
      { sqlCol: 'discount_value', jsKey: 'discountValue', type: 'int' },
      { sqlCol: 'tax_enabled', jsKey: 'taxEnabled', type: 'bool' },
      { sqlCol: 'tax_percentage', jsKey: 'taxPercentage', type: 'float' },
      { sqlCol: 'tax_amount', jsKey: 'taxAmount', type: 'int' },
      { sqlCol: 'total', jsKey: 'total', type: 'int' },
      { sqlCol: 'status', jsKey: 'status', type: 'text' },
      { sqlCol: 'invoice_mode', jsKey: 'invoiceMode', type: 'text' },
      { sqlCol: 'self_service_guests', jsKey: 'selfServiceGuests', type: 'int' },
      { sqlCol: 'self_service_half_price_guests', jsKey: 'selfServiceHalfPriceGuests', type: 'int' },
      { sqlCol: 'self_service_unit_price', jsKey: 'selfServiceUnitPrice', type: 'int' },
      { sqlCol: 'self_service_half_price_unit_price', jsKey: 'selfServiceHalfPriceUnitPrice', type: 'int' },
      { sqlCol: 'self_service_drink_note', jsKey: 'selfServiceDrinkNote', type: 'text' },
      { sqlCol: 'payment_method', jsKey: 'paymentMethod', type: 'text' },
      { sqlCol: 'bank_id', jsKey: 'bankId', type: 'int' },
      { sqlCol: 'bank_name', jsKey: 'bankName', type: 'text' },
      { sqlCol: 'cash_amount', jsKey: 'cashAmount', type: 'int' },
      { sqlCol: 'card_amount', jsKey: 'cardAmount', type: 'int' },
      { sqlCol: 'person_id', jsKey: 'personId', type: 'int' },
      { sqlCol: 'cogs_amount', jsKey: 'cogsAmount', type: 'int' },
      { sqlCol: 'fiscal_year_id', jsKey: 'fiscalYearId', type: 'int' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'fiscal_years',
    dataKey: 'fiscalYears',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'code', jsKey: 'code', type: 'text' },
      { sqlCol: 'title', jsKey: 'title', type: 'text' },
      { sqlCol: 'start_date', jsKey: 'startDate', type: 'timestamp' },
      { sqlCol: 'end_date', jsKey: 'endDate', type: 'timestamp' },
      { sqlCol: 'status', jsKey: 'status', type: 'text' },
      { sqlCol: 'is_closed', jsKey: 'isClosed', type: 'bool' },
      { sqlCol: 'closed_at', jsKey: 'closedAt', type: 'timestamp' },
      { sqlCol: 'closing_cutoff_date', jsKey: 'closingCutoffDate', type: 'timestamp' },
      { sqlCol: 'closed_by_name', jsKey: 'closedByName', type: 'text' },
      { sqlCol: 'closing_temp_voucher_id', jsKey: 'closingTempVoucherId', type: 'int' },
      { sqlCol: 'closing_temp_voucher_number', jsKey: 'closingTempVoucherNumber', type: 'int' },
      { sqlCol: 'closing_final_voucher_id', jsKey: 'closingFinalVoucherId', type: 'int' },
      { sqlCol: 'closing_final_voucher_number', jsKey: 'closingFinalVoucherNumber', type: 'int' },
      { sqlCol: 'opening_voucher_id', jsKey: 'openingVoucherId', type: 'int' },
      { sqlCol: 'opening_voucher_number', jsKey: 'openingVoucherNumber', type: 'int' },
      { sqlCol: 'next_fiscal_year_id', jsKey: 'nextFiscalYearId', type: 'int' },
      { sqlCol: 'previous_fiscal_year_id', jsKey: 'previousFiscalYearId', type: 'int' },
      { sqlCol: 'closing_summary', jsKey: 'closingSummary', type: 'jsonb' },
      { sqlCol: 'notes', jsKey: 'notes', type: 'text' },
      { sqlCol: 'created_at', jsKey: 'createdAt', type: 'timestamp' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'journal_vouchers',
    dataKey: 'journalVouchers',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'voucher_number', jsKey: 'voucherNumber', type: 'int' },
      { sqlCol: 'date', jsKey: 'date', type: 'timestamp' },
      { sqlCol: 'description', jsKey: 'description', type: 'text' },
      { sqlCol: 'type', jsKey: 'type', type: 'text' },
      { sqlCol: 'reference_id', jsKey: 'referenceId', type: 'int' },
      { sqlCol: 'salary_period_key', jsKey: 'salaryPeriodKey', type: 'text' },
      { sqlCol: 'bank_id', jsKey: 'bankId', type: 'int' },
      { sqlCol: 'bank_name', jsKey: 'bankName', type: 'text' },
      { sqlCol: 'lines', jsKey: 'lines', type: 'jsonb' },
      { sqlCol: 'total_amount', jsKey: 'totalAmount', type: 'int' },
      { sqlCol: 'fiscal_year_id', jsKey: 'fiscalYearId', type: 'int' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'cheques',
    dataKey: 'cheques',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'cheque_number', jsKey: 'chequeNumber', type: 'text' },
      { sqlCol: 'type', jsKey: 'type', type: 'text' },
      { sqlCol: 'amount', jsKey: 'amount', type: 'int' },
      { sqlCol: 'issue_date', jsKey: 'issueDate', type: 'timestamp' },
      { sqlCol: 'due_date', jsKey: 'dueDate', type: 'timestamp' },
      { sqlCol: 'bank_id', jsKey: 'bankId', type: 'int' },
      { sqlCol: 'bank_name', jsKey: 'bankName', type: 'text' },
      { sqlCol: 'person_id', jsKey: 'personId', type: 'int' },
      { sqlCol: 'person_name', jsKey: 'personName', type: 'text' },
      { sqlCol: 'description', jsKey: 'description', type: 'text' },
      { sqlCol: 'status', jsKey: 'status', type: 'text' },
      { sqlCol: 'cleared_at', jsKey: 'clearedAt', type: 'timestamp' },
      { sqlCol: 'fiscal_year_id', jsKey: 'fiscalYearId', type: 'int' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'inventory_transactions',
    dataKey: 'inventoryTransactions',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'material_id', jsKey: 'materialId', type: 'int' },
      { sqlCol: 'material_name', jsKey: 'materialName', type: 'text' },
      { sqlCol: 'unit', jsKey: 'unit', type: 'text' },
      { sqlCol: 'date', jsKey: 'date', type: 'timestamp' },
      { sqlCol: 'type', jsKey: 'type', type: 'text' },
      { sqlCol: 'quantity', jsKey: 'quantity', type: 'float' },
      { sqlCol: 'unit_price', jsKey: 'unitPrice', type: 'int' },
      { sqlCol: 'total_price', jsKey: 'totalPrice', type: 'int' },
      { sqlCol: 'balance_qty_after', jsKey: 'balanceQtyAfter', type: 'float' },
      { sqlCol: 'balance_value_after', jsKey: 'balanceValueAfter', type: 'int' },
      { sqlCol: 'person_id', jsKey: 'personId', type: 'int' },
      { sqlCol: 'person_name', jsKey: 'personName', type: 'text' },
      { sqlCol: 'payment_method', jsKey: 'paymentMethod', type: 'text' },
      { sqlCol: 'bank_name', jsKey: 'bankName', type: 'text' },
      { sqlCol: 'description', jsKey: 'description', type: 'text' },
      { sqlCol: 'fiscal_year_id', jsKey: 'fiscalYearId', type: 'int' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'kitchen_productions',
    dataKey: 'kitchenProductions',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'batch_number', jsKey: 'batchNumber', type: 'int' },
      { sqlCol: 'created_at', jsKey: 'createdAt', type: 'timestamp' },
      { sqlCol: 'shift_label', jsKey: 'shiftLabel', type: 'text' },
      { sqlCol: 'chef_name', jsKey: 'chefName', type: 'text' },
      { sqlCol: 'items', jsKey: 'items', type: 'jsonb' },
      { sqlCol: 'material_consumptions', jsKey: 'materialConsumptions', type: 'jsonb' },
      { sqlCol: 'total_portions', jsKey: 'totalPortions', type: 'int' },
      { sqlCol: 'total_materials_cost', jsKey: 'totalMaterialsCost', type: 'int' },
      { sqlCol: 'total_labor_and_overhead_cost', jsKey: 'totalLaborAndOverheadCost', type: 'int' },
      { sqlCol: 'total_batch_cost', jsKey: 'totalBatchCost', type: 'int' },
      { sqlCol: 'notes', jsKey: 'notes', type: 'text' },
      { sqlCol: 'fiscal_year_id', jsKey: 'fiscalYearId', type: 'int' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
  {
    sqlTable: 'cash_closures',
    dataKey: 'cashClosures',
    hasSerialId: true,
    columns: [
      { sqlCol: 'id', jsKey: 'id', type: 'int' },
      { sqlCol: 'closed_at', jsKey: 'closedAt', type: 'timestamp' },
      { sqlCol: 'date_label', jsKey: 'dateLabel', type: 'text' },
      { sqlCol: 'cashier_name', jsKey: 'cashierName', type: 'text' },
      { sqlCol: 'total_sales', jsKey: 'totalSales', type: 'int' },
      { sqlCol: 'order_count', jsKey: 'orderCount', type: 'int' },
      { sqlCol: 'self_service_count', jsKey: 'selfServiceCount', type: 'int' },
      { sqlCol: 'expected_cash', jsKey: 'expectedCash', type: 'int' },
      { sqlCol: 'actual_cash', jsKey: 'actualCash', type: 'int' },
      { sqlCol: 'cash_discrepancy', jsKey: 'cashDiscrepancy', type: 'int' },
      { sqlCol: 'total_card', jsKey: 'totalCard', type: 'int' },
      { sqlCol: 'total_credit', jsKey: 'totalCredit', type: 'int' },
      { sqlCol: 'bank_breakdown', jsKey: 'bankBreakdown', type: 'jsonb' },
      { sqlCol: 'notes', jsKey: 'notes', type: 'text' },
      { sqlCol: 'fiscal_year_id', jsKey: 'fiscalYearId', type: 'int' },
      { sqlCol: 'updated_at', jsKey: 'updatedAt', type: 'timestamp' },
      { sqlCol: 'updated_at_ms', jsKey: '_updatedAtMs', type: 'int' },
    ],
  },
];

const TABLE_BY_SQL_NAME = new Map<string, TableSpec>(TABLE_SPECS.map((t) => [t.sqlTable, t]));

function escapeSqlString(str: string): string {
  const normalized = str.replace(/\r\n/g, '\n');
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

function formatSqlValue(value: any, type: PgColType): string {
  if (value === undefined || value === null) return 'NULL';
  switch (type) {
    case 'int': {
      const n = Math.round(Number(value));
      return Number.isFinite(n) ? String(n) : 'NULL';
    }
    case 'float': {
      const n = Number(value);
      return Number.isFinite(n) ? String(n) : 'NULL';
    }
    case 'bool':
      return value ? 'TRUE' : 'FALSE';
    case 'timestamp': {
      const d = value instanceof Date ? value : new Date(value);
      if (isNaN(d.getTime())) return 'NULL';
      return `${escapeSqlString(d.toISOString())}::timestamptz`;
    }
    case 'jsonb': {
      const jsonStr = JSON.stringify(value);
      return `${escapeSqlString(jsonStr)}::jsonb`;
    }
    case 'text':
    default:
      return escapeSqlString(String(value));
  }
}

export interface PostgresBackupBundle {
  sql: string;
  data: any;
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
 * Generates an authoritative, 100% lossless PostgreSQL SQL backup directly from live PostgreSQL tables.
 */
export async function exportPostgresSqlDumpFromPg(): Promise<PostgresBackupBundle> {
  const exported = await exportFullDatabaseFromPg();
  const data = exported.data as Record<string, any>;
  const nowIso = new Date().toISOString();

  const counts = {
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

  const lines: string[] = [
    '-- ============================================================================',
    '-- Arka POS Enterprise — PostgreSQL Authoritative Full Backup (.sql)',
    `-- Exported At: ${nowIso}`,
    `-- PostgreSQL Revision: ${exported.meta.rev}`,
    `-- Orders: ${counts.orders} | Vouchers: ${counts.journalVouchers} | Inventory Tx: ${counts.inventoryTransactions} | Closures: ${counts.cashClosures}`,
    `-- Menu: ${counts.menuItems} | Banks: ${counts.bankAccounts} | Materials: ${counts.rawMaterials} | Users: ${counts.appUsers}`,
    '-- ============================================================================',
    '',
    'BEGIN;',
    "SET client_encoding = 'UTF8';",
    "SET standard_conforming_strings = on;",
    '',
    `TRUNCATE TABLE ${TABLE_SPECS.map((t) => `"${t.sqlTable}"`).join(', ')}, "sync_tombstones" RESTART IDENTITY CASCADE;`,
    '',
  ];

  for (const spec of TABLE_SPECS) {
    const rows = Array.isArray(data[spec.dataKey]) ? data[spec.dataKey] : [];
    lines.push(`-- Table: ${spec.sqlTable} (${rows.length} rows)`);
    if (rows.length > 0) {
      const colList = spec.columns.map((c) => `"${c.sqlCol}"`).join(', ');
      const chunkSize = 100;
      for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize);
        lines.push(`INSERT INTO "${spec.sqlTable}" (${colList}) VALUES`);
        const valueTuples = chunk.map((row: any) => {
          const vals = spec.columns.map((c) => formatSqlValue(row?.[c.jsKey], c.type));
          return `  (${vals.join(', ')})`;
        });
        lines.push(`${valueTuples.join(',\n')};`);
      }
      if (spec.hasSerialId) {
        lines.push(
          `SELECT setval(pg_get_serial_sequence('${spec.sqlTable}', 'id'), COALESCE((SELECT MAX("id") FROM "${spec.sqlTable}"), 1), true);`
        );
      }
    }
    lines.push('');
  }

  // Export sync_tombstones
  const delMap = data.deletedRecordsV3 && typeof data.deletedRecordsV3 === 'object' ? data.deletedRecordsV3 : {};
  const tombstoneRows: Array<{ tableName: string; recordKey: string; deletedAtMs: number }> = [];
  for (const [tName, kMap] of Object.entries(delMap)) {
    if (!kMap || typeof kMap !== 'object') continue;
    for (const [rKey, ts] of Object.entries(kMap as Record<string, any>)) {
      const numTs = Math.round(Number(ts));
      if (rKey && Number.isFinite(numTs) && numTs > 0) {
        tombstoneRows.push({ tableName: tName, recordKey: rKey, deletedAtMs: numTs });
      }
    }
  }
  lines.push(`-- Table: sync_tombstones (${tombstoneRows.length} rows)`);
  if (tombstoneRows.length > 0) {
    lines.push('INSERT INTO "sync_tombstones" ("table_name", "record_key", "deleted_at_ms") VALUES');
    lines.push(
      tombstoneRows
        .map(
          (tb) =>
            `  (${escapeSqlString(tb.tableName)}, ${escapeSqlString(tb.recordKey)}, ${tb.deletedAtMs})`
        )
        .join(',\n') + ';'
    );
  }
  lines.push('');

  lines.push(
    `INSERT INTO "db_meta" ("key", "rev", "last_raw_reset_rev", "updated_at") VALUES ('primary', ${Number(exported.meta.rev) || 1}, ${Number(exported.meta.lastRawResetRev) || 0}, ${escapeSqlString(nowIso)}::timestamptz) ON CONFLICT ("key") DO UPDATE SET "rev" = EXCLUDED."rev", "last_raw_reset_rev" = EXCLUDED."last_raw_reset_rev", "updated_at" = EXCLUDED."updated_at";`
  );
  lines.push('');
  lines.push('COMMIT;');
  lines.push('');

  return {
    sql: lines.join('\n'),
    data,
    rev: exported.meta.rev,
    counts,
  };
}

// ---------------- Safe Allowlisted PostgreSQL Dump Parser ----------------
// Never executes raw uploaded SQL directly against Postgres; instead parses
// INSERT statements into strongly-typed objects validated against TABLE_SPECS.

function parseSqlTokenValue(rawToken: string): any {
  const s = rawToken.trim();
  if (!s || s.toUpperCase() === 'NULL') return null;
  if (s.toUpperCase() === 'TRUE') return true;
  if (s.toUpperCase() === 'FALSE') return false;

  // Strip optional PostgreSQL ::type cast suffix outside quotes
  let castType = '';
  let core = s;
  if (core.endsWith('::jsonb')) {
    castType = 'jsonb';
    core = core.slice(0, -7).trim();
  } else if (core.endsWith('::timestamptz')) {
    castType = 'timestamptz';
    core = core.slice(0, -13).trim();
  } else if (core.endsWith('::timestamp')) {
    castType = 'timestamptz';
    core = core.slice(0, -11).trim();
  }

  let isEscaped = false;
  if ((core.startsWith("E'") || core.startsWith("e'")) && core.endsWith("'")) {
    isEscaped = true;
    core = core.slice(2, -1);
  } else if (core.startsWith("'") && core.endsWith("'")) {
    core = core.slice(1, -1);
  } else {
    const num = Number(core);
    if (!Number.isNaN(num)) return num;
    return core;
  }

  let decoded = core.replace(/''/g, "'");
  if (isEscaped) {
    let out = '';
    for (let i = 0; i < decoded.length; i++) {
      if (decoded[i] === '\\' && i + 1 < decoded.length) {
        const next = decoded[i + 1];
        if (next === 'n') {
          out += '\n';
          i++;
        } else if (next === 'r') {
          out += '\r';
          i++;
        } else if (next === 't') {
          out += '\t';
          i++;
        } else if (next === '\\') {
          out += '\\';
          i++;
        } else {
          out += next;
          i++;
        }
      } else {
        out += decoded[i];
      }
    }
    decoded = out;
  }

  if (castType === 'jsonb') {
    try {
      return JSON.parse(decoded);
    } catch {
      return null;
    }
  }
  return decoded;
}

function parseSqlInsertStatement(stmt: string): { tableName: string; columns: string[]; tuples: any[][] } | null {
  const headerMatch = stmt.match(
    /^INSERT\s+INTO\s+"?([a-zA-Z0-9_]+)"?\s*\(([^)]+)\)\s*VALUES\s*([\s\S]+)$/i
  );
  if (!headerMatch) return null;

  const tableName = headerMatch[1].trim();
  const columns = headerMatch[2].split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
  const valuesPart = headerMatch[3].trim();

  const tuples: any[][] = [];
  let i = 0;
  const len = valuesPart.length;

  while (i < len) {
    // Skip whitespace & commas between tuples
    while (i < len && (valuesPart[i] === ' ' || valuesPart[i] === '\n' || valuesPart[i] === '\r' || valuesPart[i] === '\t' || valuesPart[i] === ',')) {
      i++;
    }
    if (i >= len || valuesPart[i] !== '(') break;
    i++; // consume '('

    const rowVals: any[] = [];
    let tokenStart = i;
    let inString = false;
    let isEscapedStr = false;

    while (i < len) {
      const ch = valuesPart[i];
      if (inString) {
        if (isEscapedStr && ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === "'") {
          if (i + 1 < len && valuesPart[i + 1] === "'") {
            i += 2;
            continue;
          }
          inString = false;
          isEscapedStr = false;
        }
        i++;
      } else {
        if (ch === "'" ) {
          const prevChar = i > tokenStart ? valuesPart[i - 1] : '';
          isEscapedStr = prevChar === 'E' || prevChar === 'e';
          inString = true;
          i++;
        } else if (ch === ',') {
          rowVals.push(parseSqlTokenValue(valuesPart.slice(tokenStart, i)));
          i++;
          tokenStart = i;
        } else if (ch === ')') {
          rowVals.push(parseSqlTokenValue(valuesPart.slice(tokenStart, i)));
          i++;
          break;
        } else {
          i++;
        }
      }
    }
    if (rowVals.length === columns.length) {
      tuples.push(rowVals);
    }
  }

  return { tableName, columns, tuples };
}

function splitSqlStatements(sqlText: string): string[] {
  const statements: string[] = [];
  let i = 0;
  const len = sqlText.length;
  let stmtStart = 0;
  let inString = false;
  let isEscaped = false;
  let inLineComment = false;

  while (i < len) {
    const ch = sqlText[i];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        if (!inString && sqlText.slice(stmtStart, i).trim().startsWith('--')) {
          stmtStart = i + 1;
        }
      }
      i++;
      continue;
    }

    if (inString) {
      if (isEscaped && ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === "'") {
        if (i + 1 < len && sqlText[i + 1] === "'") {
          i += 2;
          continue;
        }
        inString = false;
        isEscaped = false;
      }
      i++;
    } else {
      if (ch === '-' && i + 1 < len && sqlText[i + 1] === '-') {
        inLineComment = true;
        i += 2;
      } else if (ch === "'") {
        const prev = i > 0 ? sqlText[i - 1] : '';
        isEscaped = prev === 'E' || prev === 'e';
        inString = true;
        i++;
      } else if (ch === ';') {
        const raw = sqlText.slice(stmtStart, i).trim();
        if (raw) statements.push(raw);
        stmtStart = i + 1;
        i++;
      } else {
        i++;
      }
    }
  }
  const tail = sqlText.slice(stmtStart).trim();
  if (tail) statements.push(tail);
  return statements;
}

export function parsePostgresSqlDumpToDataObject(sqlText: string): Record<string, any> {
  if (!sqlText || typeof sqlText !== 'string') {
    throw new Error('محتوای فایل SQL معتبر نیست.');
  }

  const data: Record<string, any> = {
    version: 8,
    exportedAt: new Date().toISOString(),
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
    deletedRecordsV3: {},
  };

  let parsedRowCount = 0;
  const statements = splitSqlStatements(sqlText);

  for (const rawStmt of statements) {
    // Strip leading single-line SQL comments from statement
    const cleanStmt = rawStmt
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .trim();
    if (!cleanStmt || !/^INSERT\s+INTO/i.test(cleanStmt)) continue;

    const parsed = parseSqlInsertStatement(cleanStmt);
    if (!parsed) continue;

    if (parsed.tableName === 'sync_tombstones') {
      const idxTable = parsed.columns.indexOf('table_name');
      const idxKey = parsed.columns.indexOf('record_key');
      const idxTs = parsed.columns.indexOf('deleted_at_ms');
      if (idxTable >= 0 && idxKey >= 0 && idxTs >= 0) {
        for (const tuple of parsed.tuples) {
          const tName = String(tuple[idxTable] || '');
          const rKey = String(tuple[idxKey] || '');
          const ts = Number(tuple[idxTs]) || 0;
          if (tName && rKey && ts > 0) {
            if (!data.deletedRecordsV3[tName]) data.deletedRecordsV3[tName] = {};
            data.deletedRecordsV3[tName][rKey] = ts;
          }
        }
      }
      continue;
    }

    const spec = TABLE_BY_SQL_NAME.get(parsed.tableName);
    if (!spec) continue; // Allowlist enforcement: skip unknown tables

    const colToSpec = new Map<string, ColumnSpec>(spec.columns.map((c) => [c.sqlCol, c]));
    for (const tuple of parsed.tuples) {
      const obj: Record<string, any> = {};
      for (let idx = 0; idx < parsed.columns.length; idx++) {
        const colName = parsed.columns[idx];
        const colSpec = colToSpec.get(colName);
        if (!colSpec) continue;
        let val = tuple[idx];
        if (colSpec.type === 'jsonb' && typeof val === 'string') {
          try {
            val = JSON.parse(val);
          } catch {}
        }
        if (val !== null) {
          obj[colSpec.jsKey] = val;
        }
      }
      data[spec.dataKey].push(obj);
      parsedRowCount++;
    }
  }

  if (parsedRowCount === 0) {
    throw new Error('هیچ رکورد معتبری در فایل بکاپ PostgreSQL (.sql) یافت نشد.');
  }

  return data;
}
