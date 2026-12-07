import Dexie, { Table } from 'dexie';
import {
  AccountType,
  DEFAULT_CHART_OF_ACCOUNTS,
  JournalLine,
  calculateRecipeCost,
  calculateWeightedAveragePurchase,
  convertRecipeQtyToStockUnit,
  deinflateMonetaryValue,
  repairExcessZeroInflationOnDataObject,
  scaleMonetaryAmountForCurrencySwitch,
} from './accountingEngine';
import { setGlobalCurrencyUnit } from './utils';
import {
  FiscalYear,
  FiscalYearSummary,
  FiscalYearLockedError,
  buildFiscalClosingAndOpeningEntries,
  findClosedFiscalYearForDate,
  getDefaultInitialFiscalYearBounds,
  getJalaliYearBounds,
  isFiscalYearClosed,
  parseValidDate,
  resolveRecordFiscalYear,
  sortFiscalYearsChronologically,
} from './fiscalYearEngine';

export type { FiscalYear, FiscalYearSummary };
export { FiscalYearLockedError };

export interface Category {
  id?: number;
  name: string;
}

export interface MenuItem {
  id?: number;
  categoryId: number;
  name: string;
  price: number;
  isActive: boolean;
  image?: string;
  isQuickBeverage?: boolean;
}

export interface QuickBeverageOption {
  id: string;
  name: string;
  price: number;
  color?: 'amber' | 'emerald' | 'blue' | 'purple' | 'rose' | 'teal' | 'indigo' | 'slate';
  isActive?: boolean;
  menuItemId?: number;
}

export function getDefaultQuickBeverages(currencyUnit: 'toman' | 'rial' = 'toman'): QuickBeverageOption[] {
  const isRial = currencyUnit === 'rial';
  return [
    { id: 'soda', name: 'نوشابه', price: isRial ? 150000 : 15000, color: 'amber', isActive: true },
    { id: 'dough', name: 'دوغ', price: isRial ? 150000 : 15000, color: 'emerald', isActive: true },
    { id: 'water', name: 'آب معدنی', price: isRial ? 100000 : 10000, color: 'blue', isActive: true },
    { id: 'delster', name: 'دلستر', price: isRial ? 200000 : 20000, color: 'purple', isActive: true },
  ];
}

/**
 * Ensures quickBeverages prices are aligned with the current currencyUnit ('toman' vs 'rial'),
 * repairing any legacy state where selfServicePricePerPerson was converted to Toman while quickBeverages remained in Rial (or vice versa).
 */
export function normalizeQuickBeveragesForUnit(
  beverages: QuickBeverageOption[] | undefined,
  unit: 'toman' | 'rial',
  selfServicePricePerPerson?: number,
  isAlreadySynced?: boolean
): { beverages: QuickBeverageOption[]; wasNormalized: boolean } {
  if (!Array.isArray(beverages) || beverages.length === 0) {
    return { beverages: getDefaultQuickBeverages(unit), wasNormalized: false };
  }
  if (isAlreadySynced) {
    return { beverages, wasNormalized: false };
  }
  const positiveBevs = beverages.filter((b) => (Number(b?.price) || 0) > 0);
  if (positiveBevs.length === 0) {
    return { beverages, wasNormalized: false };
  }
  const ssPrice = Number(selfServicePricePerPerson) || 0;
  const maxBevPrice = Math.max(...positiveBevs.map((b) => Number(b.price) || 0));

  // Case 1: Unit is 'toman' (e.g. selfServicePricePerPerson = 833,000), but quickBeverages were left in Rial (e.g. 250,000 .. 1,250,000)
  if (
    unit === 'toman' &&
    positiveBevs.every((b) => Number(b.price) >= 150000 && Number(b.price) % 10 === 0) &&
    ((ssPrice > 0 && ssPrice <= 2500000 && maxBevPrice >= ssPrice * 0.75) || maxBevPrice >= 500000)
  ) {
    return {
      beverages: beverages.map((b) => ({
        ...b,
        price: scaleMonetaryAmountForCurrencySwitch(b.price, 'rial', 'toman'),
      })),
      wasNormalized: true,
    };
  }

  // Case 2: Unit is 'rial' (e.g. selfServicePricePerPerson = 8,330,000), but quickBeverages were left in Toman (e.g. 15,000 .. 125,000)
  if (
    unit === 'rial' &&
    positiveBevs.every((b) => Number(b.price) > 0 && Number(b.price) <= 150000) &&
    (ssPrice >= 3000000 || maxBevPrice <= 150000)
  ) {
    return {
      beverages: beverages.map((b) => ({
        ...b,
        price: scaleMonetaryAmountForCurrencySwitch(b.price, 'toman', 'rial'),
      })),
      wasNormalized: true,
    };
  }

  return { beverages, wasNormalized: false };
}

export interface OrderItem {
  menuItemId: number;
  name: string;
  price: number;
  quantity: number;
}

export interface Order {
  id?: number;
  invoiceNumber: number;
  createdAt: Date;
  customerPhone: string;
  customerName?: string;
  customerSubscriptionCode?: string;
  customerAddress?: string;
  items: OrderItem[];
  subtotal: number;
  discountType: 'none' | 'percent' | 'amount';
  discountValue: number;
  taxEnabled: boolean;
  taxPercentage: number;
  taxAmount: number;
  total: number;
  status: 'paid' | 'cancelled';
  // New fields for Self-Service (Mode 2) & Bank/Cashier Settlement
  invoiceMode?: 'standard' | 'self_service';
  selfServiceGuests?: number; // 1 to 4 or any custom adult count
  selfServiceHalfPriceGuests?: number; // تعداد نفرات نیم‌بها / کودکان
  selfServiceUnitPrice?: number;
  selfServiceHalfPriceUnitPrice?: number; // فی هر نفر نیم‌بها (نصف قیمت ورودی)
  selfServiceDrinkNote?: string;
  paymentMethod?: 'cash' | 'card' | 'split' | 'credit';
  bankId?: number;
  bankName?: string;
  cashAmount?: number;
  cardAmount?: number;
  personId?: number; // If credit/person linked
  cogsAmount?: number; // Cost of Goods Sold calculated at checkout
  fiscalYearId?: number;
  updatedAt?: Date;
  _updatedAtMs?: number;
}

export interface Customer {
  id?: number;
  phone: string;
  name: string;
  subscriptionCode: string;
  address: string;
  createdAt: Date;
}

export interface AppSettings {
  id?: number;
  restaurantName: string;
  phone: string;
  address: string;
  website: string;
  instagram: string;
  telegram: string;
  logoUrl: string;
  taxEnabled: boolean;
  taxPercentage: number;
  requireCustomerPhone: boolean;
  // Currency unit ('toman' | 'rial')
  currencyUnit?: 'toman' | 'rial';
  // Self-Service & Beverage default prices
  selfServicePricePerPerson?: number;
  selfServiceTitle?: string;
  defaultSodaPrice?: number;
  defaultDoughPrice?: number;
  defaultWaterPrice?: number;
  defaultDelsterPrice?: number;
  quickBeverages?: QuickBeverageOption[];
  // Default Invoice Mode ('self_service' | 'standard') and lock option
  defaultInvoiceMode?: 'self_service' | 'standard';
  lockSelfServiceMode?: boolean;
  autoPrintReceipt?: boolean;
  printerName?: string;
  printerPaperWidth?: '80mm' | '58mm';
  // Terminal Role & Network Mode (Master Server vs Client Terminal)
  terminalRole?: 'server' | 'client';
  centralServerAddress?: string;
  // Auto Backup (Bale & Telegram Bot) settings
  autoBackupEnabled?: boolean;
  autoBackupIntervalHours?: number; // default 1 hour
  telegramBotToken?: string;
  telegramChatId?: string;
  baleBotToken?: string;
  baleChatId?: string;
  lastAutoBackupAt?: string;
  lastAutoBackupStatus?: string;
  // Raw mode & RBAC login settings
  isRawInitialized?: boolean;
  requireLoginOnStart?: boolean;
  autoBackupBeforeUpdate?: boolean;
  // Kitchen Privacy: hide COGS / cost prices from chef
  hideCostPriceFromKitchen?: boolean;
  // Central Server License shared across all LAN clients
  centralLicenseInfo?: {
    isActivated: boolean;
    systemCode: string;
    licenseKey: string;
    activatedAt: string;
    isEmergencyOverride?: boolean;
  };
}

export type PermissionKey =
  | 'pos'
  | 'pos_discount'
  | 'pos_cancel'
  | 'pos_edit_invoice'
  | 'pos_delete_invoice'
  | 'kitchen'
  | 'kitchen_edit_production'
  | 'kitchen_delete_production'
  | 'accounting'
  | 'menu'
  | 'reports'
  | 'customers'
  | 'settings';

export const ALL_PERMISSIONS: PermissionKey[] = [
  'pos',
  'pos_discount',
  'pos_cancel',
  'pos_edit_invoice',
  'pos_delete_invoice',
  'kitchen',
  'kitchen_edit_production',
  'kitchen_delete_production',
  'accounting',
  'menu',
  'reports',
  'customers',
  'settings',
];

export const PERMISSION_DEFINITIONS: Array<{
  key: PermissionKey;
  title: string;
  description: string;
  category: 'module' | 'action';
}> = [
  {
    key: 'pos',
    title: 'صندوق فروش و صدور فیش',
    description: 'دسترسی به صفحه صندوق، ثبت سفارش سلف و منوی عادی',
    category: 'module',
  },
  {
    key: 'pos_discount',
    title: 'اعمال تخفیف و تغییر قیمت در صندوق',
    description: 'مجوز ثبت تخفیف درصدی/مبلغی و تغییر دستی فی سلف سرویس',
    category: 'action',
  },
  {
    key: 'pos_edit_invoice',
    title: 'ویرایش فاکتورهای صادر شده',
    description: 'مجوز اصلاح آیتم‌ها، تخفیف، مشتری و نحوه تسویه فاکتور صادر شده',
    category: 'action',
  },
  {
    key: 'pos_delete_invoice',
    title: 'حذف یا ابطال کامل فاکتور',
    description: 'مجوز حذف یا لغو کامل فاکتور و برگشت اسناد حسابداری مرتبط',
    category: 'action',
  },
  {
    key: 'pos_cancel',
    title: 'ابطال فاکتور و بستن صندوق روزانه',
    description: 'مجوز بستن شیفت صندوق (Z-Report) و ابطال فاکتورها',
    category: 'action',
  },
  {
    key: 'kitchen',
    title: 'منو آشپزخانه و ثبت تولید',
    description: 'دسترسی به بخش تولید روزانه آشپزخانه و فرمولاسیون پخت',
    category: 'module',
  },
  {
    key: 'kitchen_edit_production',
    title: 'ویرایش پارت‌های تولید آشپزخانه',
    description: 'مجوز ویرایش تعداد پخت ثبت‌شده در آشپزخانه و اصلاح اتوماتیک مصرف انبار و سند',
    category: 'action',
  },
  {
    key: 'kitchen_delete_production',
    title: 'حذف / ابطال پارت تولید آشپزخانه',
    description: 'مجوز حذف یا ابطال پارت تولید ثبت‌شده و برگشت اتوماتیک مواد اولیه به انبار',
    category: 'action',
  },
  {
    key: 'accounting',
    title: 'حسابداری، بانک، چک، انبار و اشخاص',
    description: 'دسترسی به اسناد حسابداری، حساب‌های بانکی، چک‌ها، انبار مواد اولیه و طرف‌حساب‌ها',
    category: 'module',
  },
  {
    key: 'menu',
    title: 'مدیریت منو و دسته‌بندی‌ها',
    description: 'افزودن، ویرایش و قیمت‌گذاری غذاها و دسته‌بندی‌های منو',
    category: 'module',
  },
  {
    key: 'reports',
    title: 'گزارشات فروش و آمار',
    description: 'مشاهده گزارشات مالی فروش، تعداد نفرات، نمودارها و تاریخچه فاکتورها',
    category: 'module',
  },
  {
    key: 'customers',
    title: 'باشگاه مشتریان',
    description: 'مشاهده و مدیریت اطلاعات و اشتراک مشتریان',
    category: 'module',
  },
  {
    key: 'settings',
    title: 'تنظیمات سیستم، کاربران و بکاپ',
    description: 'دسترسی به تنظیمات کل سیستم، تعریف کاربران، بات بکاپ و خام‌سازی',
    category: 'module',
  },
];

export interface AppUser {
  id?: number;
  username: string;
  fullName: string;
  pin: string;
  roleLabel: string;
  isAdmin: boolean;
  permissions: PermissionKey[];
  isActive: boolean;
  createdAt: Date;
}

// --- ACCOUNTING & INVENTORY INTERFACES ---

export interface Account {
  id?: number;
  code: string;
  name: string;
  type: AccountType;
  isSystem: boolean;
  description?: string;
}

export interface BankAccount {
  id?: number;
  bankName: string;
  accountNumber: string;
  cardNumber: string;
  iban?: string;
  posTerminalId?: string;
  hasPos?: boolean; // آیا متصل به کارتخوان پوز است
  hasChequeBook?: boolean; // آیا دارای دسته چک است
  chequeBookSeries?: string; // سریال دسته چک
  chequeBookPages?: number; // تعداد برگ دسته چک
  initialBalance: number;
  currentBalance: number;
  isDefaultPos: boolean;
  isActive: boolean;
}

export type PersonRole = 'customer' | 'supplier' | 'staff';

export interface Person {
  id?: number;
  name: string;
  role: PersonRole;
  phone: string;
  code?: string;
  address?: string;
  description?: string;
  initialBalance?: number; // positive = debit (بدهکار به ما), negative = credit (طلبکار از ما)
  monthlySalary?: number; // مبلغ حقوق ماهیانه توافقی (ویژه پرسنل)
  employmentStartDate?: Date; // تاریخ شروع به کار / روز اول کاری
  accrueCurrentMonthImmediately?: boolean; // شناسایی خودکار طلب حقوق در ابتدای هر ماه کاری (پیش‌فرض: true)
  createdAt: Date;
}

export interface JournalVoucher {
  id?: number;
  voucherNumber: number;
  date: Date;
  description: string;
  type:
    | 'auto_sale'
    | 'auto_expense'
    | 'auto_payment'
    | 'auto_purchase'
    | 'auto_cheque'
    | 'manual'
    | 'closing_temp'
    | 'closing_final'
    | 'opening';
  referenceId?: number;
  salaryPeriodKey?: string;
  bankId?: number;
  bankName?: string;
  fiscalYearId?: number;
  lines: JournalLine[];
  totalAmount: number;
}

export interface Cheque {
  id?: number;
  chequeNumber: string; // شماره صیادی / سریال چک
  type: 'issued' | 'received'; // پرداختی ما | دریافتی از مشتری
  amount: number;
  issueDate: Date;
  dueDate: Date;
  bankId?: number;
  bankName: string;
  personId?: number;
  personName: string;
  description: string;
  status: 'pending' | 'cleared' | 'bounced' | 'cancelled';
  clearedAt?: Date;
  fiscalYearId?: number;
}

export interface RawMaterial {
  id?: number;
  name: string;
  unit: 'کیلوگرم' | 'گرم' | 'عدد' | 'لیتر' | 'بسته' | 'کارتن' | 'سی‌سی' | 'مثقال';
  unitsPerPackage?: number; // ضریب تبدیل بسته/کارتن (مثلاً هر کارتن ۲۴ عدد یا ۱۰ کیلوگرم)
  currentQty: number;
  minQty: number;
  avgCost: number; // میانگین موزون قیمت واحد
  lastPurchasePrice: number;
  updatedAt: Date;
}

export interface InventoryTransaction {
  id?: number;
  materialId: number;
  materialName: string;
  unit: string;
  date: Date;
  type: 'in_purchase' | 'out_sale_bom' | 'out_manual_waste' | 'in_initial';
  quantity: number; // همیشه مثبت، جهت با type مشخص می‌شود
  unitPrice: number;
  totalPrice: number;
  balanceQtyAfter: number; // مانده مقداری در کاردکس
  balanceValueAfter: number; // مانده ریالی در کاردکس
  personId?: number;
  personName?: string;
  paymentMethod?: 'cash' | 'bank' | 'credit' | 'cheque';
  bankName?: string;
  description: string;
  fiscalYearId?: number;
}

export interface ProductionRecipeItem {
  rowKey?: string; // کلید یکتای ردیف در فرمول تولید
  materialId: number; // برای کالای متفرقه (خارج از انبار) منفی است (مثلاً -1)
  materialName: string;
  unit: string; // واحد پایه انبار
  recipeUnit?: string; // واحد انتخابی در فرمول تولید (گرم، کیلوگرم، کارتن، عدد، بسته، لیتر...)
  unitsPerPackage?: number; // ضریب تبدیل کارتن/بسته به واحد مصرفی
  quantity: number; // مصرف به ازای ۱ پرس محصول (بر حسب recipeUnit)
  wastePercent: number; // درصد پرت پخت
  isMisc?: boolean; // کالای متفرقه (در انبار نمی‌آید و فی دستی دارد اما روی قیمت تمام شده محاسبه می‌شود)
  customUnitPrice?: number; // فی دستی برای کالای متفرقه
}

export interface ProductionRecipe {
  id?: number;
  menuItemId: number;
  menuItemName: string;
  ingredients: ProductionRecipeItem[];
  laborCost: number; // دستمزد مستقیم پخت هر پرس
  overheadCost: number; // سربار (گاز، برق، استهلاک) هر پرس
  packagingCost: number; // هزینه ظرف و بسته‌بندی هر پرس
  notes?: string;
  updatedAt: Date;
}

export interface KitchenProductionLog {
  id?: number;
  batchNumber: number;
  createdAt: Date;
  shiftLabel: string;
  chefName: string;
  items: Array<{
    menuItemId: number;
    menuItemName: string;
    quantityProduced: number;
    unitCost: number;
    totalCost: number;
  }>;
  materialConsumptions: Array<{
    materialId: number;
    materialName: string;
    unit: string;
    grossQuantityConsumed: number;
    unitCost: number;
    totalMaterialCost: number;
  }>;
  totalPortions: number;
  totalMaterialsCost: number;
  totalLaborAndOverheadCost: number;
  totalBatchCost: number;
  notes?: string;
  fiscalYearId?: number;
}

export type KitchenProductionBatch = KitchenProductionLog;

export interface CashClosure {
  id?: number;
  closedAt: Date;
  dateLabel: string;
  cashierName: string;
  totalSales: number;
  orderCount: number;
  selfServiceCount: number;
  expectedCash: number;
  actualCash: number;
  cashDiscrepancy: number; // actualCash - expectedCash
  totalCard: number;
  totalCredit: number;
  bankBreakdown: Array<{
    bankId: number;
    bankName: string;
    amount: number;
    txCount: number;
  }>;
  notes?: string;
  fiscalYearId?: number;
}

export class POSDatabase extends Dexie {
  categories!: Table<Category>;
  menuItems!: Table<MenuItem>;
  orders!: Table<Order>;
  settings!: Table<AppSettings>;
  customers!: Table<Customer>;
  accounts!: Table<Account>;
  bankAccounts!: Table<BankAccount>;
  persons!: Table<Person>;
  journalVouchers!: Table<JournalVoucher>;
  cheques!: Table<Cheque>;
  rawMaterials!: Table<RawMaterial>;
  inventoryTransactions!: Table<InventoryTransaction>;
  productionRecipes!: Table<ProductionRecipe>;
  kitchenProductions!: Table<KitchenProductionLog>;
  cashClosures!: Table<CashClosure>;
  appUsers!: Table<AppUser>;
  fiscalYears!: Table<FiscalYear>;

  constructor() {
    super('Arka_Enterprise_POS_DB_v2');
    this.version(1).stores({
      categories: '++id, name',
      menuItems: '++id, categoryId, name',
      orders: '++id, invoiceNumber, createdAt, status',
      settings: '++id',
    });
    this.version(5).stores({
      categories: '++id, name',
      menuItems: '++id, categoryId, name',
      orders: '++id, invoiceNumber, createdAt, status',
      settings: '++id',
      customers: '++id, phone, name, subscriptionCode',
    });
    this.version(6).stores({
      categories: '++id, name',
      menuItems: '++id, categoryId, name',
      orders: '++id, invoiceNumber, createdAt, status, invoiceMode, paymentMethod, bankId',
      settings: '++id',
      customers: '++id, phone, name, subscriptionCode',
      accounts: '++id, &code, name, type',
      bankAccounts: '++id, bankName, isDefaultPos, isActive',
      persons: '++id, name, role, phone',
      journalVouchers: '++id, voucherNumber, date, type',
      cheques: '++id, chequeNumber, type, dueDate, status, personId, bankId',
      rawMaterials: '++id, name, unit',
      inventoryTransactions: '++id, materialId, date, type',
      productionRecipes: '++id, &menuItemId',
      cashClosures: '++id, closedAt, dateLabel',
    });
    this.version(7).stores({
      categories: '++id, name',
      menuItems: '++id, categoryId, name',
      orders: '++id, invoiceNumber, createdAt, status, invoiceMode, paymentMethod, bankId',
      settings: '++id',
      customers: '++id, phone, name, subscriptionCode',
      accounts: '++id, &code, name, type',
      bankAccounts: '++id, bankName, isDefaultPos, isActive',
      persons: '++id, name, role, phone',
      journalVouchers: '++id, voucherNumber, date, type',
      cheques: '++id, chequeNumber, type, dueDate, status, personId, bankId',
      rawMaterials: '++id, name, unit',
      inventoryTransactions: '++id, materialId, date, type',
      productionRecipes: '++id, &menuItemId',
      kitchenProductions: '++id, batchNumber, createdAt, shiftLabel',
      cashClosures: '++id, closedAt, dateLabel',
    });
    this.version(8).stores({
      categories: '++id, name',
      menuItems: '++id, categoryId, name',
      orders: '++id, invoiceNumber, createdAt, status, invoiceMode, paymentMethod, bankId',
      settings: '++id',
      customers: '++id, phone, name, subscriptionCode',
      accounts: '++id, &code, name, type',
      bankAccounts: '++id, bankName, isDefaultPos, isActive',
      persons: '++id, name, role, phone',
      journalVouchers: '++id, voucherNumber, date, type',
      cheques: '++id, chequeNumber, type, dueDate, status, personId, bankId',
      rawMaterials: '++id, name, unit',
      inventoryTransactions: '++id, materialId, date, type',
      productionRecipes: '++id, &menuItemId',
      kitchenProductions: '++id, batchNumber, createdAt, shiftLabel',
      cashClosures: '++id, closedAt, dateLabel',
      appUsers: '++id, &username, roleLabel, isActive',
    });
    this.version(9).stores({
      categories: '++id, name',
      menuItems: '++id, categoryId, name',
      orders: '++id, invoiceNumber, createdAt, status, invoiceMode, paymentMethod, bankId, fiscalYearId',
      settings: '++id',
      customers: '++id, phone, name, subscriptionCode',
      accounts: '++id, &code, name, type',
      bankAccounts: '++id, bankName, isDefaultPos, isActive',
      persons: '++id, name, role, phone',
      journalVouchers: '++id, voucherNumber, date, type, fiscalYearId',
      cheques: '++id, chequeNumber, type, dueDate, status, personId, bankId, fiscalYearId',
      rawMaterials: '++id, name, unit',
      inventoryTransactions: '++id, materialId, date, type, fiscalYearId',
      productionRecipes: '++id, &menuItemId',
      kitchenProductions: '++id, batchNumber, createdAt, shiftLabel, fiscalYearId',
      cashClosures: '++id, closedAt, dateLabel, fiscalYearId',
      appUsers: '++id, &username, roleLabel, isActive',
      fiscalYears: '++id, &code, startDate, endDate, status',
    });
  }
}

export const db = new POSDatabase();

let ensureAccountsPromise: Promise<void> | null = null;
let ensureFiscalYearPromise: Promise<FiscalYear> | null = null;

/**
 * Ensures critical system accounts (including 302 Retained Earnings, 303 Income Summary, 399 Opening/Closing Balance) exist.
 * Guarded by a singleton promise and ConstraintError-safe per-account insert so concurrent mounts never race.
 */
export async function ensureFiscalSystemAccounts(): Promise<void> {
  if (ensureAccountsPromise) return ensureAccountsPromise;
  ensureAccountsPromise = (async () => {
    const existing = await db.accounts.toArray();
    const existingCodes = new Set(existing.map((a) => String(a.code)));
    const missing = DEFAULT_CHART_OF_ACCOUNTS.filter((a) => !existingCodes.has(a.code));
    if (missing.length > 0) {
      for (const a of missing) {
        try {
          await db.accounts.add({
            code: a.code,
            name: a.name,
            type: a.type,
            isSystem: true,
            description: a.description,
            _isDefaultSeed: true,
            _updatedAtMs: 1,
          } as any);
        } catch {
          // Ignore unique code ConstraintError if another concurrent caller inserted it first
        }
      }
    }
  })().finally(() => {
    ensureAccountsPromise = null;
  });
  return ensureAccountsPromise;
}

/**
 * Ensures at least one Active Open Fiscal Year exists.
 * For existing production databases (which have no fiscalYears rows yet), always anchors strictly
 * to Fiscal Year 1405 (سال مالی ۱۴۰۵) without fabricating prior years and immune to terminal clock skew.
 */
export async function ensureDefaultFiscalYear(): Promise<FiscalYear> {
  if (ensureFiscalYearPromise) return ensureFiscalYearPromise;
  ensureFiscalYearPromise = (async () => {
    let all = await db.fiscalYears.toArray();
    if (all.length > 0) {
      // Deduplicate any accidental duplicate codes (keeping closed or oldest real record first)
      const byCode = new Map<string, FiscalYear>();
      const duplicateIds: number[] = [];
      for (const fy of sortFiscalYearsChronologically(all)) {
        const codeKey = String(fy.code || '').trim();
        if (!codeKey) continue;
        const prev = byCode.get(codeKey);
        if (!prev) {
          byCode.set(codeKey, fy);
        } else {
          const prevClosed = isFiscalYearClosed(prev);
          const curClosed = isFiscalYearClosed(fy);
          if (!prevClosed && curClosed) {
            if (prev.id !== undefined) duplicateIds.push(prev.id);
            byCode.set(codeKey, fy);
          } else {
            if (fy.id !== undefined) duplicateIds.push(fy.id);
          }
        }
      }
      if (duplicateIds.length > 0) {
        for (const dupId of duplicateIds) {
          try {
            await db.fiscalYears.delete(dupId);
          } catch {}
        }
        all = await db.fiscalYears.toArray();
      }

      const open = sortFiscalYearsChronologically(all).find((f) => !isFiscalYearClosed(f));
      if (open) return open;

      // All existing years are closed -> advance cleanly to the next chronological period
      const ordered = sortFiscalYearsChronologically(all);
      const last = ordered[ordered.length - 1];
      const bounds = getJalaliYearBounds(new Date(parseValidDate(last.endDate).getTime() + 86_400_000));
      try {
        const newId = (await db.fiscalYears.add({
          code: bounds.code,
          title: bounds.title,
          startDate: bounds.startDate,
          endDate: bounds.endDate,
          status: 'open',
          isClosed: false,
          previousFiscalYearId: last.id,
          createdAt: new Date(),
          updatedAt: new Date(),
          _updatedAtMs: Date.now(),
        } as any)) as number;
        return (await db.fiscalYears.get(newId))!;
      } catch {
        const refreshed = await db.fiscalYears.toArray();
        const found = sortFiscalYearsChronologically(refreshed).find((f) => !isFiscalYearClosed(f));
        if (found) return found;
        return refreshed[refreshed.length - 1];
      }
    }

    const bounds = getDefaultInitialFiscalYearBounds();
    const seedCreated = new Date(1);
    try {
      const newId = (await db.fiscalYears.add({
        code: bounds.code,
        title: bounds.title,
        startDate: bounds.startDate,
        endDate: bounds.endDate,
        status: 'open',
        isClosed: false,
        notes: 'سال مالی جاری سیستم (شناسایی خودکار پایگاه داده)',
        createdAt: seedCreated,
        updatedAt: seedCreated,
        _isDefaultSeed: true,
        _updatedAtMs: 1,
      } as any)) as number;
      return (await db.fiscalYears.get(newId))!;
    } catch {
      const refreshed = await db.fiscalYears.toArray();
      const found = refreshed.find((f) => String(f.code) === bounds.code) || refreshed[0];
      if (found) return found;
      throw new Error('خطا در ایجاد سال مالی پیش‌فرض ۱۴۰۵');
    }
  })().finally(() => {
    ensureFiscalYearPromise = null;
  });
  return ensureFiscalYearPromise;
}

export async function getActiveOpenFiscalYear(): Promise<FiscalYear> {
  const all = await db.fiscalYears.toArray();
  const open = sortFiscalYearsChronologically(all).find((f) => !isFiscalYearClosed(f));
  if (open) return open;
  return await ensureDefaultFiscalYear();
}

export async function resolveFiscalYearIdForDate(
  targetDate: Date | string,
  explicitFiscalYearId?: number | null
): Promise<number | undefined> {
  const all = await db.fiscalYears.toArray();
  if (all.length === 0) return undefined;
  return resolveRecordFiscalYear(targetDate, explicitFiscalYearId, all)?.id;
}

/**
 * Throws FiscalYearLockedError if the target date or explicit fiscalYearId falls inside a closed fiscal year.
 */
export async function assertFiscalYearEditable(
  targetDate: Date | string,
  explicitFiscalYearId?: number | null,
  actionLabel: string = 'ثبت یا ویرایش اطلاعات'
): Promise<void> {
  const all = await db.fiscalYears.toArray();
  if (all.length === 0) return;
  const closedFy = findClosedFiscalYearForDate(targetDate, all, explicitFiscalYearId);
  if (closedFy) {
    throw new FiscalYearLockedError(
      `امکان ${actionLabel} در «${closedFy.title}» وجود ندارد زیرا این سال مالی بسته شده و قفل است.`,
      closedFy
    );
  }
}

/**
 * Helper: Generates next sequential voucher number.
 */
export async function getNextVoucherNumber(): Promise<number> {
  const last = await db.journalVouchers.orderBy('voucherNumber').last();
  return (last?.voucherNumber || 100) + 1;
}

/**
 * Helper: Records a balanced double-entry voucher and updates bank balances if applicable.
 */
export async function recordJournalVoucher(params: {
  date?: Date;
  description: string;
  type: JournalVoucher['type'];
  referenceId?: number;
  salaryPeriodKey?: string;
  bankId?: number;
  bankName?: string;
  fiscalYearId?: number;
  bypassClosedCheck?: boolean;
  lines: JournalLine[];
}): Promise<number> {
  const voucherDate = params.date || new Date();
  if (!params.bypassClosedCheck) {
    await assertFiscalYearEditable(voucherDate, params.fiscalYearId, 'ثبت سند حسابداری');
  }
  const resolvedFyId =
    params.fiscalYearId ?? (await resolveFiscalYearIdForDate(voucherDate, params.fiscalYearId));

  const voucherNumber = await getNextVoucherNumber();
  const totalAmount = params.lines.reduce((sum, l) => sum + (Number(l.debit) || 0), 0);

  const id = await db.journalVouchers.add({
    voucherNumber,
    date: voucherDate,
    description: params.description,
    type: params.type,
    referenceId: params.referenceId,
    salaryPeriodKey: params.salaryPeriodKey,
    bankId: params.bankId,
    bankName: params.bankName,
    fiscalYearId: resolvedFyId,
    lines: params.lines,
    totalAmount,
  });

  // Update Bank currentBalance if bankId is provided and line 102 is affected
  if (params.bankId) {
    const bank = await db.bankAccounts.get(params.bankId);
    if (bank) {
      let delta = 0;
      for (const line of params.lines) {
        if (line.accountCode === '102') {
          delta += (Number(line.debit) || 0) - (Number(line.credit) || 0);
        }
      }
      if (delta !== 0) {
        await db.bankAccounts.update(params.bankId, {
          currentBalance: bank.currentBalance + delta,
        });
      }
    }
  }

  return id as number;
}

/**
 * Helper: Deletes a journal voucher and reverses its effect on the associated bank's currentBalance.
 */
export async function deleteJournalVoucherAndSyncBanks(voucherId: number): Promise<void> {
  const v = await db.journalVouchers.get(voucherId);
  if (!v) return;
  await assertFiscalYearEditable(v.date, v.fiscalYearId, 'حذف سند حسابداری');

  if (v.bankId) {
    const bank = await db.bankAccounts.get(v.bankId);
    if (bank) {
      let delta = 0;
      for (const line of v.lines) {
        if (line.accountCode === '102') {
          delta += (Number(line.debit) || 0) - (Number(line.credit) || 0);
        }
      }
      if (delta !== 0) {
        await db.bankAccounts.update(v.bankId, {
          currentBalance: Math.max(0, bank.currentBalance - delta),
        });
      }
    }
  }

  await db.journalVouchers.delete(voucherId);
}

/**
 * Helper: Updates an existing journal voucher and adjusts bank balances accurately.
 */
export async function updateJournalVoucherAndSyncBanks(
  voucherId: number,
  updates: {
    description?: string;
    date?: Date;
    bankId?: number;
    bankName?: string;
    lines: JournalLine[];
  }
): Promise<void> {
  const oldV = await db.journalVouchers.get(voucherId);
  if (!oldV) return;
  await assertFiscalYearEditable(oldV.date, oldV.fiscalYearId, 'ویرایش سند حسابداری');
  if (updates.date) {
    await assertFiscalYearEditable(updates.date, undefined, 'انتقال سند حسابداری به سال مالی بسته شده');
  }

  // 1. Reverse old bank impact
  if (oldV.bankId) {
    const oldBank = await db.bankAccounts.get(oldV.bankId);
    if (oldBank) {
      let oldDelta = 0;
      for (const line of oldV.lines) {
        if (line.accountCode === '102') {
          oldDelta += (Number(line.debit) || 0) - (Number(line.credit) || 0);
        }
      }
      if (oldDelta !== 0) {
        await db.bankAccounts.update(oldV.bankId, {
          currentBalance: oldBank.currentBalance - oldDelta,
        });
      }
    }
  }

  const totalAmount = updates.lines.reduce((sum, l) => sum + (Number(l.debit) || 0), 0);
  const newBankId = updates.bankId !== undefined ? updates.bankId : oldV.bankId;
  const newBankName = updates.bankName !== undefined ? updates.bankName : oldV.bankName;
  const newDate = updates.date || oldV.date;
  const newFyId = updates.date ? await resolveFiscalYearIdForDate(newDate) : oldV.fiscalYearId;

  await db.journalVouchers.update(voucherId, {
    description: updates.description !== undefined ? updates.description : oldV.description,
    date: newDate,
    bankId: newBankId,
    bankName: newBankName,
    fiscalYearId: newFyId,
    lines: updates.lines,
    totalAmount,
  });

  // 2. Apply new bank impact
  if (newBankId) {
    const newBank = await db.bankAccounts.get(newBankId);
    if (newBank) {
      let newDelta = 0;
      for (const line of updates.lines) {
        if (line.accountCode === '102') {
          newDelta += (Number(line.debit) || 0) - (Number(line.credit) || 0);
        }
      }
      if (newDelta !== 0) {
        await db.bankAccounts.update(newBankId, {
          currentBalance: newBank.currentBalance + newDelta,
        });
      }
    }
  }
}

/**
 * Helper: Recalculates running Kardex balances and weighted average cost for a raw material
 * after any initial stock, purchase invoice, or outflow transaction is edited or deleted.
 */
export async function recalculateMaterialKardex(materialId: number): Promise<void> {
  const mat = await db.rawMaterials.get(materialId);
  if (!mat) return;

  const txs = await db.inventoryTransactions
    .where('materialId')
    .equals(materialId)
    .toArray();

  // Sort chronologically
  txs.sort((a, b) => {
    const tDiff = new Date(a.date).getTime() - new Date(b.date).getTime();
    if (tDiff !== 0) return tDiff;
    return (a.id || 0) - (b.id || 0);
  });

  if (txs.length === 0) {
    return;
  }

  let runningQty = 0;
  let runningAvgCost = mat.avgCost || 0;
  let lastBuyPrice = mat.lastPurchasePrice || mat.avgCost || 0;

  for (const tx of txs) {
    const isIn = tx.type === 'in_initial' || tx.type === 'in_purchase';
    if (isIn) {
      const wAvg = calculateWeightedAveragePurchase({
        currentQty: runningQty,
        currentAvgCost: runningAvgCost,
        purchaseQty: tx.quantity,
        purchaseUnitPrice: tx.unitPrice,
      });
      runningQty = wAvg.newQuantity;
      runningAvgCost = wAvg.newAverageCost;
      lastBuyPrice = tx.unitPrice;
      const totalPrice = Math.round(tx.quantity * tx.unitPrice);
      if (tx.id) {
        await db.inventoryTransactions.update(tx.id, {
          materialName: mat.name,
          unit: mat.unit,
          totalPrice,
          balanceQtyAfter: runningQty,
          balanceValueAfter: wAvg.totalInventoryValue,
        });
      }
    } else {
      runningQty = Math.max(0, Number((runningQty - tx.quantity).toFixed(4)));
      const unitPrice = tx.unitPrice || runningAvgCost;
      const totalPrice = Math.round(tx.quantity * unitPrice);
      const valAfter = Math.round(runningQty * runningAvgCost);
      if (tx.id) {
        await db.inventoryTransactions.update(tx.id, {
          materialName: mat.name,
          unit: mat.unit,
          unitPrice,
          totalPrice,
          balanceQtyAfter: runningQty,
          balanceValueAfter: valAfter,
        });
      }
    }
  }

  await db.rawMaterials.update(materialId, {
    currentQty: runningQty,
    avgCost: runningAvgCost,
    lastPurchasePrice: lastBuyPrice,
    updatedAt: new Date(),
  });
}

/**
 * Helper: Computes the monthly salary periods that should be accrued for a staff member
 * from their employmentStartDate (or createdAt) up to `now`.
 */
export function calculateStaffSalaryPeriods(
  startDateInput: Date | string,
  accrueAtMonthStart: boolean = true,
  now: Date = new Date()
): Array<{ periodNumber: number; periodStart: Date; periodEnd: Date }> {
  const start = new Date(startDateInput);
  if (isNaN(start.getTime())) return [];
  start.setHours(0, 0, 0, 0);

  const current = new Date(now);
  current.setHours(23, 59, 59, 999);

  if (start > current) return [];

  const periods: Array<{ periodNumber: number; periodStart: Date; periodEnd: Date }> = [];
  const MAX_PERIODS = 60; // Cap at 5 years (60 months) for safety

  for (let k = 1; k <= MAX_PERIODS; k++) {
    const pStart = new Date(start);
    pStart.setMonth(pStart.getMonth() + (k - 1));

    const pEnd = new Date(start);
    pEnd.setMonth(pEnd.getMonth() + k);

    if (accrueAtMonthStart) {
      if (pStart <= current) {
        periods.push({ periodNumber: k, periodStart: pStart, periodEnd: pEnd });
      } else {
        break;
      }
    } else {
      if (pEnd <= current) {
        periods.push({ periodNumber: k, periodStart: pStart, periodEnd: pEnd });
      } else {
        break;
      }
    }
  }

  return periods;
}

/**
 * Helper: Automatically issues or updates monthly salary credit (طلب حقوق ماهانه) journal vouchers
 * for all staff members who have `monthlySalary > 0`.
 * Returns the number of newly issued salary vouchers.
 */
export async function syncStaffMonthlySalaries(): Promise<number> {
  const allPersons = await db.persons.toArray();
  const allVouchers = await db.journalVouchers.toArray();
  const allFiscalYears = await db.fiscalYears.toArray();
  let newlyCreatedCount = 0;

  for (const person of allPersons) {
    if (!person.id) continue;
    const salary = Math.round(Number(person.monthlySalary) || 0);
    const keyPrefix = `staff_salary_${person.id}_period_`;

    // Find all existing auto salary vouchers for this person
    const existingPersonSalaryVouchers = allVouchers.filter(
      (v) =>
        (v.salaryPeriodKey && v.salaryPeriodKey.startsWith(keyPrefix)) ||
        (v.referenceId === person.id &&
          v.type === 'auto_expense' &&
          v.description.includes('شناسایی خودکار طلب حقوق ماهیانه'))
    );

    if (person.role !== 'staff' || salary <= 0) {
      // If salary was disabled or set to 0, ONLY remove auto salary vouchers in open fiscal years
      for (const ev of existingPersonSalaryVouchers) {
        if (ev.id && !findClosedFiscalYearForDate(ev.date, allFiscalYears, ev.fiscalYearId)) {
          await db.journalVouchers.delete(ev.id);
        }
      }
      continue;
    }

    const startDate = person.employmentStartDate || person.createdAt || new Date();
    const accrueAtStart = person.accrueCurrentMonthImmediately !== false;
    const duePeriods = calculateStaffSalaryPeriods(startDate, accrueAtStart, new Date());

    const validKeys = new Set<string>();

    for (const period of duePeriods) {
      const periodKey = `${keyPrefix}${period.periodNumber}`;
      validKeys.add(periodKey);

      const existing = existingPersonSalaryVouchers.find(
        (v) =>
          v.salaryPeriodKey === periodKey ||
          v.description.includes(`(دوره ${period.periodNumber})`)
      );

      // Never create, modify, or overwrite salary vouchers whose period falls inside a closed fiscal year
      if (findClosedFiscalYearForDate(period.periodStart, allFiscalYears, existing?.fiscalYearId)) {
        continue;
      }

      const desc = `شناسایی خودکار طلب حقوق ماهیانه (دوره ${period.periodNumber}) - ${person.name}`;
      const lines: JournalLine[] = [
        {
          accountCode: '601',
          accountName: 'هزینه حقوق و دستمزد پرسنل',
          debit: salary,
          credit: 0,
          description: `هزینه حقوق ماهیانه دوره ${period.periodNumber} (${person.name})`,
        },
        {
          accountCode: '201',
          accountName: 'حساب‌های پرداختنی (تأمین‌کنندگان و پرسنل)',
          personId: person.id,
          personName: person.name,
          debit: 0,
          credit: salary,
          description: `ثبت طلب حقوق ماهیانه دوره ${period.periodNumber}`,
        },
      ];

      if (!existing) {
        await recordJournalVoucher({
          date: period.periodStart,
          description: desc,
          type: 'auto_expense',
          referenceId: person.id,
          salaryPeriodKey: periodKey,
          lines,
        });
        newlyCreatedCount++;
      } else if (existing.id && (existing.totalAmount !== salary || existing.salaryPeriodKey !== periodKey)) {
        await db.journalVouchers.update(existing.id, {
          description: desc,
          date: period.periodStart,
          salaryPeriodKey: periodKey,
          lines,
          totalAmount: salary,
        });
      }
    }

    // Delete any excess periods if employmentStartDate was moved forward (open years only)
    for (const ev of existingPersonSalaryVouchers) {
      const evKey = ev.salaryPeriodKey;
      if (
        ev.id &&
        evKey &&
        !validKeys.has(evKey) &&
        !findClosedFiscalYearForDate(ev.date, allFiscalYears, ev.fiscalYearId)
      ) {
        await db.journalVouchers.delete(ev.id);
      }
    }
  }

  return newlyCreatedCount;
}

/**
 * Computes the current exact BOM cost for a menuItemId based on current rawMaterials avgCost.
 */
export async function computeMenuItemLiveCost(menuItemId: number): Promise<number> {
  const recipe = await db.productionRecipes.where('menuItemId').equals(menuItemId).first();
  if (!recipe) return 0;

  const materials = await db.rawMaterials.toArray();
  const matMap = new Map<number, RawMaterial>();
  materials.forEach((m) => {
    if (m.id !== undefined) matMap.set(m.id, m);
  });

  const menuItem = await db.menuItems.get(menuItemId);
  const res = calculateRecipeCost({
    ingredients: recipe.ingredients.map((ing) => {
      const isMisc = Boolean(ing.isMisc || ing.materialId < 0);
      const m = isMisc ? undefined : matMap.get(ing.materialId);
      const stockUnit = isMisc ? ing.recipeUnit || ing.unit || 'عدد' : m?.unit || ing.unit;
      return {
        materialId: ing.materialId,
        materialName: isMisc ? ing.materialName || 'کالای متفرقه' : m?.name || ing.materialName,
        unit: stockUnit,
        recipeUnit: ing.recipeUnit || stockUnit,
        unitsPerPackage: ing.unitsPerPackage || m?.unitsPerPackage,
        quantity: ing.quantity,
        unitCost: isMisc ? Number(ing.customUnitPrice) || 0 : m?.avgCost || 0,
        wastePercent: ing.wastePercent || 0,
        isMisc,
      };
    }),
    laborCost: recipe.laborCost,
    overheadCost: recipe.overheadCost,
    packagingCost: recipe.packagingCost,
    sellingPrice: menuItem?.price || 0,
  });

  return res.totalUnitCost;
}

/**
 * Deducts raw materials from inventory based on BOM recipes when a POS order is completed,
 * and returns the total COGS (بهای تمام شده) for the order.
 */
export async function processOrderInventoryAndCOGS(order: Order): Promise<number> {
  await assertFiscalYearEditable(order.createdAt || new Date(), order.fiscalYearId, 'کسر انبار فاکتور');
  const resolvedFyId =
    order.fiscalYearId ?? (await resolveFiscalYearIdForDate(order.createdAt || new Date()));

  let totalOrderCOGS = 0;
  const materials = await db.rawMaterials.toArray();
  const matMap = new Map<number, RawMaterial>();
  materials.forEach((m) => {
    if (m.id !== undefined) matMap.set(m.id, m);
  });

  // 1. For self-service mode, deduct 1 canned drink per guest if 'نوشابه' or 'نوشابه قوطی' exists in raw materials
  if (order.invoiceMode === 'self_service' && order.selfServiceGuests && order.selfServiceGuests > 0) {
    const drinkMat =
      materials.find((m) => m.name.trim() === 'نوشابه' || m.name.trim() === 'نوشابه قوطی') ||
      materials.find((m) => m.name.includes('نوشابه') && !m.name.includes('خانواده')) ||
      materials.find((m) => m.name.includes('نوشابه'));
    if (drinkMat && drinkMat.id) {
      const qtyUsed = order.selfServiceGuests;
      const safeAvgCost = deinflateMonetaryValue(drinkMat.avgCost, 4_500_000).value;
      const costUsed = Math.round(qtyUsed * safeAvgCost);
      // Plus average self-service buffet food cost per person (approx 42% of unit price if no specific item)
      const safeSSUnit = deinflateMonetaryValue(order.selfServiceUnitPrice || 0, 35_000_000).value;
      const buffetFoodCost = Math.round(safeSSUnit * order.selfServiceGuests * 0.42);
      totalOrderCOGS += costUsed + buffetFoodCost;

      const newQty = Math.max(0, Number((drinkMat.currentQty - qtyUsed).toFixed(4)));
      const newVal = Math.round(newQty * safeAvgCost);
      await db.rawMaterials.update(drinkMat.id, {
        currentQty: newQty,
        avgCost: safeAvgCost,
        updatedAt: new Date(),
      });
      await db.inventoryTransactions.add({
        materialId: drinkMat.id,
        materialName: drinkMat.name,
        unit: drinkMat.unit,
        date: order.createdAt || new Date(),
        type: 'out_sale_bom',
        quantity: qtyUsed,
        unitPrice: safeAvgCost,
        totalPrice: costUsed,
        balanceQtyAfter: newQty,
        balanceValueAfter: newVal,
        fiscalYearId: resolvedFyId,
        description: `مصرف اتوماتیک فیش سلف سرویس #${order.invoiceNumber} (${qtyUsed} نفر)`,
      });
    } else {
      totalOrderCOGS += Math.round((order.selfServiceUnitPrice || 0) * order.selfServiceGuests * 0.45);
    }
  }

  // 2. Process menu items via BOM recipes
  for (const item of order.items) {
    if (item.menuItemId <= 0) continue; // virtual self-service line handled above
    const recipe = await db.productionRecipes.where('menuItemId').equals(item.menuItemId).first();
    if (recipe && recipe.ingredients && recipe.ingredients.length > 0) {
      for (const ing of recipe.ingredients) {
        const isMisc = Boolean(ing.isMisc || ing.materialId < 0);
        const effectiveRecipeQty = ing.quantity * (1 + (ing.wastePercent || 0) / 100);

        // Miscellaneous items (کالای متفرقه) do NOT deduct from warehouse inventory, but DO add to COGS!
        if (isMisc) {
          const miscUnitPrice = Math.max(0, Number(ing.customUnitPrice) || 0);
          const miscLineCost = Math.round(effectiveRecipeQty * miscUnitPrice * item.quantity);
          totalOrderCOGS += miscLineCost;
          continue;
        }

        const mat = matMap.get(ing.materialId);
        if (!mat || !mat.id) continue;

        const stockUnit = mat.unit || ing.unit || 'کیلوگرم';
        const recipeUnit = ing.recipeUnit || stockUnit;

        // Convert from recipeUnit (e.g., گرم) to warehouse stockUnit (e.g., کیلوگرم or کارتن)
        const effectiveStockPerUnit = convertRecipeQtyToStockUnit({
          quantity: effectiveRecipeQty,
          recipeUnit,
          stockUnit,
          unitsPerPackage: ing.unitsPerPackage || mat.unitsPerPackage,
        });

        const totalConsumed = Number((effectiveStockPerUnit * item.quantity).toFixed(4));
        const lineCost = Math.round(totalConsumed * mat.avgCost);
        totalOrderCOGS += lineCost;

        const newQty = Math.max(0, Number((mat.currentQty - totalConsumed).toFixed(4)));
        const newVal = Math.round(newQty * mat.avgCost);
        mat.currentQty = newQty;

        await db.rawMaterials.update(mat.id, {
          currentQty: newQty,
          updatedAt: new Date(),
        });

        await db.inventoryTransactions.add({
          materialId: mat.id,
          materialName: mat.name,
          unit: mat.unit,
          date: order.createdAt || new Date(),
          type: 'out_sale_bom',
          quantity: totalConsumed,
          unitPrice: mat.avgCost,
          totalPrice: lineCost,
          balanceQtyAfter: newQty,
          balanceValueAfter: newVal,
          fiscalYearId: resolvedFyId,
          description: `مصرف فرمول تولید (${item.name} × ${item.quantity}) - فاکتور #${order.invoiceNumber}`,
        });
      }

      const directExtra =
        ((recipe.laborCost || 0) + (recipe.overheadCost || 0) + (recipe.packagingCost || 0)) *
        item.quantity;
      totalOrderCOGS += directExtra;
    } else {
      // DIRECT BEVERAGE & ITEM WAREHOUSE DEDUCTION (WHEN NO BOM RECIPE EXISTS)
      // Prioritize exact name match before partial substring match so 'نوشابه اضافه' matches 'نوشابه' instead of 'نوشابه خانواده'
      const cleanItemName = item.name.replace(/(اضافه|دست‌ساز|قوطی|بطری|لیوانی)/g, '').trim();
      let matchedMat =
        materials.find((m) => {
          const cleanMatName = m.name.replace(/(اضافه|دست‌ساز|قوطی|بطری|لیوانی)/g, '').trim();
          return m.name.trim() === item.name.trim() || m.name.trim() === cleanItemName || cleanMatName === cleanItemName;
        }) ||
        materials.find((m) => {
          const cleanMatName = m.name.replace(/(اضافه|دست‌ساز|قوطی|بطری|لیوانی)/g, '').trim();
          return (
            cleanItemName.length >= 2 &&
            cleanMatName.length >= 2 &&
            (cleanItemName.includes(cleanMatName) || cleanMatName.includes(cleanItemName))
          );
        });

      // If missing in raw materials warehouse, auto-create so inventory is always tracked
      if (!matchedMat) {
        const matName = item.name.replace(/ اضافه$/, '').trim();
        const safeItemPrice = deinflateMonetaryValue(item.price || 0, 4_500_000).value;
        const autoCost = Math.round(safeItemPrice * 0.45);
        const newMatId = (await db.rawMaterials.add({
          name: matName,
          unit: 'عدد',
          currentQty: 200,
          minQty: 15,
          avgCost: autoCost,
          lastPurchasePrice: autoCost,
          updatedAt: new Date(),
        })) as number;

        matchedMat = {
          id: newMatId,
          name: matName,
          unit: 'عدد',
          currentQty: 200,
          minQty: 15,
          avgCost: autoCost,
          lastPurchasePrice: autoCost,
          updatedAt: new Date(),
        };
        materials.push(matchedMat);
        matMap.set(newMatId, matchedMat);
      }

      if (matchedMat && matchedMat.id) {
        const qtyConsumed = item.quantity;
        const safeMatAvgCost = deinflateMonetaryValue(matchedMat.avgCost || 0, 4_500_000).value;
        const lineCost = Math.round(qtyConsumed * safeMatAvgCost);
        totalOrderCOGS += lineCost;

        const newQty = Math.max(0, Number((matchedMat.currentQty - qtyConsumed).toFixed(4)));
        const newVal = Math.round(newQty * safeMatAvgCost);
        matchedMat.currentQty = newQty; // update local memory map
        matchedMat.avgCost = safeMatAvgCost;

        await db.rawMaterials.update(matchedMat.id, {
          currentQty: newQty,
          avgCost: safeMatAvgCost,
          updatedAt: new Date(),
        });

        await db.inventoryTransactions.add({
          materialId: matchedMat.id,
          materialName: matchedMat.name,
          unit: matchedMat.unit || 'عدد',
          date: order.createdAt || new Date(),
          type: 'out_sale_bom',
          quantity: qtyConsumed,
          unitPrice: safeMatAvgCost,
          totalPrice: lineCost,
          balanceQtyAfter: newQty,
          balanceValueAfter: newVal,
          fiscalYearId: resolvedFyId,
          description: `کاهش مستقیم انبار بابت فروش نوشیدنی (${item.name} × ${item.quantity}) - فاکتور #${order.invoiceNumber}`,
        });
      }
    }
  }

  return totalOrderCOGS;
}

/**
 * Records a Kitchen Production Batch (for Self-Service buffet or daily kitchen prep),
 * deducts exact raw materials from inventory according to BOM recipes, records Kardex entries,
 * and posts a balanced Double-Entry Journal Voucher for the production material consumption.
 */
export async function recordKitchenProductionBatch(params: {
  shiftLabel: string;
  chefName: string;
  notes?: string;
  items: Array<{
    menuItemId: number;
    menuItemName: string;
    quantityProduced: number;
    unitCost: number;
    totalCost: number;
  }>;
  materialConsumptions: Array<{
    materialId: number;
    materialName: string;
    unit: string;
    grossQuantityConsumed: number;
    unitCost: number;
    totalMaterialCost: number;
  }>;
  totalPortions: number;
  totalMaterialsCost: number;
  totalLaborAndOverheadCost: number;
  totalBatchCost: number;
}): Promise<number> {
  const now = new Date();
  await assertFiscalYearEditable(now, undefined, 'ثبت پارت تولید آشپزخانه');
  const resolvedFyId = await resolveFiscalYearIdForDate(now);

  const lastBatch = await db.kitchenProductions.orderBy('batchNumber').last();
  const batchNumber = (lastBatch?.batchNumber || 100) + 1;

  const id = (await db.kitchenProductions.add({
    batchNumber,
    createdAt: now,
    shiftLabel: params.shiftLabel,
    chefName: params.chefName || 'سرآشپز شیفت',
    items: params.items,
    materialConsumptions: params.materialConsumptions,
    totalPortions: params.totalPortions,
    totalMaterialsCost: params.totalMaterialsCost,
    totalLaborAndOverheadCost: params.totalLaborAndOverheadCost,
    totalBatchCost: params.totalBatchCost,
    notes: params.notes,
    fiscalYearId: resolvedFyId,
  })) as number;

  // Deduct raw materials from warehouse & record Kardex rows
  for (const mc of params.materialConsumptions) {
    if (mc.grossQuantityConsumed <= 0) continue;
    const mat = await db.rawMaterials.get(mc.materialId);
    if (!mat || !mat.id) continue;

    const newQty = Math.max(0, Number((mat.currentQty - mc.grossQuantityConsumed).toFixed(4)));
    const newVal = Math.round(newQty * mat.avgCost);
    await db.rawMaterials.update(mat.id, {
      currentQty: newQty,
      updatedAt: now,
    });

    await db.inventoryTransactions.add({
      materialId: mat.id,
      materialName: mat.name,
      unit: mat.unit,
      date: now,
      type: 'out_sale_bom',
      quantity: mc.grossQuantityConsumed,
      unitPrice: mat.avgCost,
      totalPrice: mc.totalMaterialCost,
      balanceQtyAfter: newQty,
      balanceValueAfter: newVal,
      fiscalYearId: resolvedFyId,
      description: `مصرف تولید آشپزخانه و سلف (پارت #${batchNumber} - ${params.shiftLabel})`,
    });
  }

  // Record automatic Double-Entry Journal Voucher for raw materials consumed in production
  if (params.totalMaterialsCost > 0) {
    const itemsSummary = params.items
      .map((i) => `${i.menuItemName} (${i.quantityProduced} پرس)`)
      .join('، ');
    await recordJournalVoucher({
      date: now,
      description: `سند مصرف مواد اولیه تولید آشپزخانه پارت #${batchNumber} (${params.shiftLabel}): ${itemsSummary}`,
      type: 'auto_sale',
      referenceId: batchNumber,
      fiscalYearId: resolvedFyId,
      lines: [
        {
          accountCode: '501',
          accountName: 'بهای تمام شده غذای فروش رفته (مصرف مواد و تولید)',
          debit: params.totalMaterialsCost,
          credit: 0,
          description: `بهای مواد مصرفی پارت تولید #${batchNumber} (${params.totalPortions} پرس)`,
        },
        {
          accountCode: '105',
          accountName: 'موجودی مواد اولیه انبار',
          debit: 0,
          credit: params.totalMaterialsCost,
          description: `خروج مواد اولیه از انبار به آشپزخانه و خط سلف سرویس`,
        },
      ],
    });
  }

  return id;
}

/**
 * Deletes/cancels a recorded Kitchen Production Batch, reverses raw material deductions back into warehouse stock,
 * removes its Kardex out movements, and deletes its associated accounting voucher.
 */
export async function deleteKitchenProductionBatch(batchId: number): Promise<void> {
  const batch = await db.kitchenProductions.get(batchId);
  if (!batch) return;
  await assertFiscalYearEditable(batch.createdAt, batch.fiscalYearId, 'حذف پارت تولید آشپزخانه');

  const now = new Date();

  // 1. Reverse raw material consumption back into warehouse stock
  if (Array.isArray(batch.materialConsumptions)) {
    for (const mc of batch.materialConsumptions) {
      if (!mc || mc.grossQuantityConsumed <= 0 || mc.materialId < 0) continue;
      const mat = await db.rawMaterials.get(mc.materialId);
      if (!mat || !mat.id) continue;

      const restoredQty = Number((mat.currentQty + mc.grossQuantityConsumed).toFixed(4));
      await db.rawMaterials.update(mat.id, {
        currentQty: restoredQty,
        updatedAt: now,
      });
    }
  }

  // 2. Remove Kardex inventory transactions created by this batch
  const batchTag = `پارت #${batch.batchNumber}`;
  const allTxs = await db.inventoryTransactions.toArray();
  for (const tx of allTxs) {
    if (tx.id && tx.type === 'out_sale_bom' && tx.description?.includes(batchTag)) {
      await db.inventoryTransactions.delete(tx.id);
    }
  }

  // 3. Remove accounting journal voucher created by this batch
  const allVouchers = await db.journalVouchers.toArray();
  for (const v of allVouchers) {
    if (
      v.id &&
      (v.description?.includes(batchTag) ||
        (v.referenceId === batch.batchNumber && v.description?.includes('تولید آشپزخانه')))
    ) {
      await db.journalVouchers.delete(v.id);
    }
  }

  // 4. Delete the kitchen production batch record
  await db.kitchenProductions.delete(batchId);
}

/**
 * Updates an existing Kitchen Production Batch:
 * Reverses previous material consumption & voucher, applies the new items/consumptions, and updates the record.
 */
export async function updateKitchenProductionBatch(
  batchId: number,
  params: {
    shiftLabel: string;
    chefName: string;
    notes?: string;
    items: Array<{
      menuItemId: number;
      menuItemName: string;
      quantityProduced: number;
      unitCost: number;
      totalCost: number;
    }>;
    materialConsumptions: Array<{
      materialId: number;
      materialName: string;
      unit: string;
      grossQuantityConsumed: number;
      unitCost: number;
      totalMaterialCost: number;
    }>;
    totalPortions: number;
    totalMaterialsCost: number;
    totalLaborAndOverheadCost: number;
    totalBatchCost: number;
  }
): Promise<void> {
  const existingBatch = await db.kitchenProductions.get(batchId);
  if (!existingBatch) return;
  await assertFiscalYearEditable(existingBatch.createdAt, existingBatch.fiscalYearId, 'ویرایش پارت تولید آشپزخانه');

  const batchNumber = existingBatch.batchNumber;
  const batchDate = existingBatch.createdAt ? new Date(existingBatch.createdAt) : new Date();
  const now = new Date();
  const batchTag = `پارت #${batchNumber}`;

  // 1. Restore old raw material consumption
  if (Array.isArray(existingBatch.materialConsumptions)) {
    for (const mc of existingBatch.materialConsumptions) {
      if (!mc || mc.grossQuantityConsumed <= 0 || mc.materialId < 0) continue;
      const mat = await db.rawMaterials.get(mc.materialId);
      if (!mat || !mat.id) continue;

      const restoredQty = Number((mat.currentQty + mc.grossQuantityConsumed).toFixed(4));
      await db.rawMaterials.update(mat.id, {
        currentQty: restoredQty,
        updatedAt: now,
      });
    }
  }

  // 2. Delete old Kardex rows & old Journal Voucher for this batch
  const allTxs = await db.inventoryTransactions.toArray();
  for (const tx of allTxs) {
    if (tx.id && tx.type === 'out_sale_bom' && tx.description?.includes(batchTag)) {
      await db.inventoryTransactions.delete(tx.id);
    }
  }

  const allVouchers = await db.journalVouchers.toArray();
  for (const v of allVouchers) {
    if (
      v.id &&
      (v.description?.includes(batchTag) ||
        (v.referenceId === batchNumber && v.description?.includes('تولید آشپزخانه')))
    ) {
      await db.journalVouchers.delete(v.id);
    }
  }

  // 3. Deduct new raw materials & record updated Kardex rows
  for (const mc of params.materialConsumptions) {
    if (mc.grossQuantityConsumed <= 0 || mc.materialId < 0) continue;
    const mat = await db.rawMaterials.get(mc.materialId);
    if (!mat || !mat.id) continue;

    const newQty = Math.max(0, Number((mat.currentQty - mc.grossQuantityConsumed).toFixed(4)));
    const newVal = Math.round(newQty * mat.avgCost);
    await db.rawMaterials.update(mat.id, {
      currentQty: newQty,
      updatedAt: now,
    });

    await db.inventoryTransactions.add({
      materialId: mat.id,
      materialName: mat.name,
      unit: mat.unit,
      date: batchDate,
      type: 'out_sale_bom',
      quantity: mc.grossQuantityConsumed,
      unitPrice: mat.avgCost,
      totalPrice: mc.totalMaterialCost,
      balanceQtyAfter: newQty,
      balanceValueAfter: newVal,
      description: `مصرف تولید آشپزخانه و سلف (پارت #${batchNumber} - ${params.shiftLabel} - ویرایش شده)`,
    });
  }

  // 4. Record updated Double-Entry Journal Voucher
  if (params.totalMaterialsCost > 0) {
    const itemsSummary = params.items
      .map((i) => `${i.menuItemName} (${i.quantityProduced} پرس)`)
      .join('، ');
    await recordJournalVoucher({
      date: batchDate,
      description: `سند مصرف مواد اولیه تولید آشپزخانه پارت #${batchNumber} (${params.shiftLabel}): ${itemsSummary}`,
      type: 'auto_sale',
      referenceId: batchNumber,
      lines: [
        {
          accountCode: '501',
          accountName: 'بهای تمام شده غذای فروش رفته (مصرف مواد و تولید)',
          debit: params.totalMaterialsCost,
          credit: 0,
          description: `بهای مواد مصرفی پارت تولید #${batchNumber} (${params.totalPortions} پرس)`,
        },
        {
          accountCode: '105',
          accountName: 'موجودی مواد اولیه انبار',
          debit: 0,
          credit: params.totalMaterialsCost,
          description: `خروج مواد اولیه از انبار به آشپزخانه و خط سلف سرویس`,
        },
      ],
    });
  }

  // 5. Update the kitchen production batch record
  await db.kitchenProductions.update(batchId, {
    shiftLabel: params.shiftLabel,
    chefName: params.chefName || 'سرآشپز شیفت',
    notes: params.notes,
    items: params.items,
    materialConsumptions: params.materialConsumptions,
    totalPortions: params.totalPortions,
    totalMaterialsCost: params.totalMaterialsCost,
    totalLaborAndOverheadCost: params.totalLaborAndOverheadCost,
    totalBatchCost: params.totalBatchCost,
  });
}

let initDbPromise: Promise<void> | null = null;

/**
 * Seeds initial rich restaurant data on first boot so POS, BOM, Inventory, Cheques, and Accounting work immediately.
 * Guarded by a singleton promise to prevent React StrictMode double-seeding.
 */
export function initializeDefaultDatabase(): Promise<void> {
  if (!initDbPromise) {
    initDbPromise = runInitializeDefaultDatabase().catch((err) => {
      console.error('DB init error:', err);
      initDbPromise = null;
    });
  }
  return initDbPromise;
}

async function runInitializeDefaultDatabase(): Promise<void> {
  // Check if raw mode is requested
  let isRawMode = false;
  try {
    if (typeof window !== 'undefined' && window.localStorage.getItem('arka_raw_mode') === '1') {
      isRawMode = true;
    }
  } catch {
    // ignore storage errors
  }

  // 1. Settings check & deduplication (ensure singleton row id: 1)
  const allSettingsRows = await db.settings.toArray();
  const settingsCount = allSettingsRows.length;
  if (settingsCount > 1) {
    const sorted = [...allSettingsRows].sort(
      (a: any, b: any) => (Number(a?._updatedAtMs) || 0) - (Number(b?._updatedAtMs) || 0)
    );
    const merged: any = { ...sorted[0], id: sorted[0].id || 1 };
    for (let i = 1; i < sorted.length; i++) {
      const s: any = sorted[i];
      if (s?._isDefaultSeed) continue;
      for (const [k, v] of Object.entries(s)) {
        if (k === 'id') continue;
        if (
          ['baleBotToken', 'baleChatId', 'telegramBotToken', 'telegramChatId', 'logoUrl'].includes(k) &&
          (!v || String(v).trim() === '') &&
          merged[k]
        ) {
          continue;
        }
        if (k === 'centralLicenseInfo' && !v && merged.centralLicenseInfo) continue;
        if (k === 'quickBeverages' && (!Array.isArray(v) || v.length === 0) && Array.isArray(merged.quickBeverages)) {
          continue;
        }
        if (v !== undefined) merged[k] = v;
      }
    }
    const keepId = merged.id || 1;
    for (const row of allSettingsRows) {
      if (row.id !== undefined && row.id !== keepId) {
        await db.settings.delete(row.id);
      }
    }
    await db.settings.put({ ...merged, id: keepId });
  }

  if (settingsCount > 0) {
    const firstSetting = await db.settings.toCollection().first();
    if (firstSetting?.isRawInitialized) {
      isRawMode = true;
    }
  }

  // 0. Ensure at least one Admin User exists ONLY IF NOT IN 100% RAW MODE
  const usersCount = await db.appUsers.count();
  if (usersCount === 0 && !isRawMode) {
    await db.appUsers.add({
      username: 'admin',
      fullName: 'مدیر کل سیستم',
      pin: '1234',
      roleLabel: 'مدیر کل',
      isAdmin: true,
      permissions: [...ALL_PERMISSIONS],
      isActive: true,
      createdAt: new Date(1),
      _isDefaultSeed: true,
      _updatedAtMs: 1,
    } as any);
  }

  if (settingsCount === 0) {
    // Stamp default fallback seed with _isDefaultSeed: true and _updatedAtMs: 1 so a newly opened browser tab
    // NEVER overwrites the central server's real settings (bot tokens, Rial/Toman currency, or self-service price)
    if (isRawMode) {
      await db.settings.add({
        id: 1,
        restaurantName: '',
        phone: '',
        address: '',
        website: '',
        instagram: '',
        telegram: '',
        logoUrl: '',
        taxEnabled: false,
        taxPercentage: 0,
        requireCustomerPhone: false,
        currencyUnit: 'toman',
        selfServicePricePerPerson: 0,
        selfServiceTitle: '',
        defaultInvoiceMode: 'self_service',
        lockSelfServiceMode: false,
        autoBackupEnabled: false,
        autoBackupIntervalHours: 1,
        telegramBotToken: '',
        telegramChatId: '',
        baleBotToken: '',
        baleChatId: '',
        isRawInitialized: true,
        requireLoginOnStart: false,
        autoBackupBeforeUpdate: true,
        hideCostPriceFromKitchen: false,
        _isDefaultSeed: true,
        _updatedAtMs: 1,
      } as any);
    } else {
      await db.settings.add({
        id: 1,
        restaurantName: 'رستوران و سلف سرویس آرکا',
        phone: '021-88776655',
        address: 'تهران، بلوار کشاورز، پلاک ۱۲۰',
        website: 'www.arkarestaurant.ir',
        instagram: '@arka_restaurant',
        telegram: '@arka_pos',
        logoUrl: '',
        taxEnabled: false,
        taxPercentage: 9,
        requireCustomerPhone: false,
        currencyUnit: 'toman',
        selfServicePricePerPerson: 220000,
        selfServiceTitle: 'ورودی بار سلف سرویس + نوشابه',
        defaultInvoiceMode: 'self_service',
        lockSelfServiceMode: true,
        autoBackupEnabled: false,
        autoBackupIntervalHours: 1,
        telegramBotToken: '',
        telegramChatId: '',
        baleBotToken: '',
        baleChatId: '',
        isRawInitialized: false,
        requireLoginOnStart: false,
        autoBackupBeforeUpdate: true,
        hideCostPriceFromKitchen: false,
        _isDefaultSeed: true,
        _updatedAtMs: 1,
      } as any);
    }
  } else {
    const firstSetting = await db.settings.toCollection().first();
    if (firstSetting) {
      const updates: Partial<AppSettings> = {};
      if (firstSetting.selfServicePricePerPerson === undefined) {
        updates.selfServicePricePerPerson = isRawMode ? 0 : 220000;
        updates.selfServiceTitle = isRawMode ? '' : 'ورودی بار سلف سرویس + نوشابه';
        updates.autoBackupEnabled = false;
        updates.autoBackupIntervalHours = 1;
      }
      if (!firstSetting.currencyUnit) {
        updates.currencyUnit = 'toman';
      }
      setGlobalCurrencyUnit(firstSetting.currencyUnit || 'toman');
      if (!firstSetting.defaultInvoiceMode) {
        updates.defaultInvoiceMode = 'self_service';
        updates.lockSelfServiceMode = !isRawMode;
      }
      if (firstSetting.autoBackupBeforeUpdate === undefined) {
        updates.autoBackupBeforeUpdate = true;
      }
      if (firstSetting.hideCostPriceFromKitchen === undefined) {
        updates.hideCostPriceFromKitchen = false;
      }
      if (Object.keys(updates).length > 0) {
        await db.settings.update(firstSetting.id!, updates);
      }
    }
  }

  // 2. Chart of Accounts (always required for double-entry accounting engine, including fiscal closing accounts)
  await ensureFiscalSystemAccounts();

  // 2b. Ensure at least one open Fiscal Year exists (current Jalali year)
  await ensureDefaultFiscalYear();

  // 3. Purge any unauthorized legacy demo/sample bank accounts that may have been seeded previously
  try {
    const DEMO_CARD_NUMBERS = new Set([
      '6104-3378-9012-3456',
      '6219-8610-4455-6677',
      '6037-9975-1122-3344',
    ]);
    const DEMO_IBANS = new Set([
      'IR450120000000004589123456',
      'IR820560082180008210987654',
      'IR110170000000109988776001',
    ]);
    const DEMO_BANK_NAMES = new Set([
      'بانک ملت (کارتخوان ۱)',
      'بانک سامان (کارتخوان ۲)',
      'بانک ملی (حساب چک و جاری)',
    ]);
    const allBanks = await db.bankAccounts.toArray();
    for (const b of allBanks) {
      const isDemoBank =
        (b.cardNumber && DEMO_CARD_NUMBERS.has(b.cardNumber.trim())) ||
        (b.iban && DEMO_IBANS.has(b.iban.trim())) ||
        (b.bankName && DEMO_BANK_NAMES.has(b.bankName.trim()));
      if (isDemoBank && b.id !== undefined) {
        await db.bankAccounts.delete(b.id);
      }
    }
  } catch (e) {
    console.warn('Demo bank cleanup error:', e);
  }

  // 4. Automatically repair any excess zero inflation caused by previous Rial <-> Toman toggles
  try {
    await repairExcessZeroInflationInDatabase();
  } catch (e) {
    console.warn('Excess zero repair check warning:', e);
  }
}

/**
 * Inspects all local Dexie tables for excess zero inflation (10^k) and repairs any affected
 * orders, vouchers, bank accounts, settings, menu items, raw materials, Kardex rows, recipes, and closures in place.
 */
export async function repairExcessZeroInflationInDatabase(
  overrideUnit?: 'toman' | 'rial'
): Promise<{ repairedCount: number; modified: boolean }> {
  const snapshot: Record<string, any[]> = {
    settings: await db.settings.toArray(),
    menuItems: await db.menuItems.toArray(),
    orders: await db.orders.toArray(),
    bankAccounts: await db.bankAccounts.toArray(),
    persons: await db.persons.toArray(),
    journalVouchers: await db.journalVouchers.toArray(),
    cheques: await db.cheques.toArray(),
    rawMaterials: await db.rawMaterials.toArray(),
    inventoryTransactions: await db.inventoryTransactions.toArray(),
    productionRecipes: await db.productionRecipes.toArray(),
    kitchenProductions: await db.kitchenProductions.toArray(),
    cashClosures: await db.cashClosures.toArray(),
    appUsers: await db.appUsers.toArray(),
  };

  const beforeJsonByTable: Record<string, string[]> = {};
  for (const [tName, rows] of Object.entries(snapshot)) {
    beforeJsonByTable[tName] = rows.map((r) => JSON.stringify(r));
  }

  const nowTs = Date.now() + 2000;
  const result = repairExcessZeroInflationOnDataObject(snapshot, overrideUnit, nowTs);
  if (!result.modified) {
    return result;
  }

  await db.transaction(
    'rw',
    [
      db.settings,
      db.menuItems,
      db.orders,
      db.bankAccounts,
      db.persons,
      db.journalVouchers,
      db.cheques,
      db.rawMaterials,
      db.inventoryTransactions,
      db.productionRecipes,
      db.kitchenProductions,
      db.cashClosures,
      db.appUsers,
    ],
    async () => {
      if (beforeJsonByTable.settings && beforeJsonByTable.settings.length > 1 && snapshot.settings.length === 1) {
        await db.settings.clear();
        await db.settings.put({ ...snapshot.settings[0], id: 1 });
      }
      for (const [tName, rows] of Object.entries(snapshot)) {
        if (tName === 'settings' && beforeJsonByTable.settings && beforeJsonByTable.settings.length > 1) continue;
        const table = (db as any)[tName];
        const beforeList = beforeJsonByTable[tName] || [];
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          if (row && row.id !== undefined && JSON.stringify(row) !== beforeList[i]) {
            await table.put(row);
          }
        }
      }
    }
  );

  return result;
}

/**
 * Resets the entire database to 100% Raw / Factory Blank mode:
 * - Clears all orders, menu items, categories, banks, persons, cheques, vouchers, raw materials, kardex, recipes, kitchen logs, and cash closures.
 * - Preserves only the standard Chart of Accounts (with 0 balances), user accounts, and system settings (marking isRawInitialized = true so sample data never re-seeds).
 */
export async function resetDatabaseToRaw(): Promise<void> {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('arka_raw_mode', '1');
    }
  } catch {
    // ignore storage errors
  }

  await db.transaction(
    'rw',
    [
      db.categories,
      db.menuItems,
      db.orders,
      db.customers,
      db.accounts,
      db.bankAccounts,
      db.persons,
      db.journalVouchers,
      db.cheques,
      db.rawMaterials,
      db.inventoryTransactions,
      db.productionRecipes,
      db.kitchenProductions,
      db.cashClosures,
      db.settings,
      db.appUsers,
      db.fiscalYears,
    ],
    async () => {
      await db.categories.clear();
      await db.menuItems.clear();
      await db.orders.clear();
      await db.customers.clear();
      await db.bankAccounts.clear();
      await db.persons.clear();
      await db.journalVouchers.clear();
      await db.cheques.clear();
      await db.rawMaterials.clear();
      await db.inventoryTransactions.clear();
      await db.productionRecipes.clear();
      await db.kitchenProductions.clear();
      await db.cashClosures.clear();
      await db.accounts.clear();
      await db.appUsers.clear();
      await db.fiscalYears.clear();

      await db.accounts.bulkAdd(
        DEFAULT_CHART_OF_ACCOUNTS.map((a) => ({
          code: a.code,
          name: a.name,
          type: a.type,
          isSystem: true,
          description: a.description,
        }))
      );

      const rawBounds = getJalaliYearBounds(new Date());
      const bounds = Number(rawBounds.code) < 1405 ? getDefaultInitialFiscalYearBounds() : rawBounds;
      await db.fiscalYears.add({
        code: bounds.code,
        title: bounds.title,
        startDate: bounds.startDate,
        endDate: bounds.endDate,
        status: 'open',
        isClosed: false,
        createdAt: new Date(),
        _updatedAtMs: Date.now(),
      } as any);

      await db.settings.clear();
      await db.settings.add({
        restaurantName: '',
        phone: '',
        address: '',
        website: '',
        instagram: '',
        telegram: '',
        logoUrl: '',
        taxEnabled: false,
        taxPercentage: 0,
        requireCustomerPhone: false,
        currencyUnit: 'toman',
        selfServicePricePerPerson: 0,
        selfServiceTitle: '',
        defaultInvoiceMode: 'self_service',
        lockSelfServiceMode: false,
        autoBackupEnabled: false,
        autoBackupIntervalHours: 1,
        telegramBotToken: '',
        telegramChatId: '',
        baleBotToken: '',
        baleChatId: '',
        lastAutoBackupAt: '',
        lastAutoBackupStatus: '',
        isRawInitialized: true,
        requireLoginOnStart: false,
        autoBackupBeforeUpdate: true,
        hideCostPriceFromKitchen: false,
      });
    }
  );

  try {
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem('arka_active_user_id');
      window.localStorage.removeItem('arka_active_user_id');
      window.localStorage.setItem('arka_raw_mode', '1');
    }
  } catch {
    // ignore
  }
}

/**
 * Converts the entire database between 'toman' and 'rial':
 * - First repairs any excess zero inflation in the database.
 * - Switching from 'rial' to 'toman' automatically removes one zero (divides by 10) across ALL existing records and settings.
 * - Switching from 'toman' to 'rial' automatically adds one zero (multiplies by 10) across ALL existing records and settings,
 *   while guarding against double-scaling records that are already in the target currency scale.
 */
export async function convertDatabaseCurrencyUnit(
  targetUnit: 'toman' | 'rial'
): Promise<{ converted: boolean; fromUnit: 'toman' | 'rial'; toUnit: 'toman' | 'rial' }> {
  const firstSetting = await db.settings.toCollection().first();
  const fromUnit: 'toman' | 'rial' = firstSetting?.currencyUnit === 'rial' ? 'rial' : 'toman';

  setGlobalCurrencyUnit(targetUnit);

  if (fromUnit === targetUnit) {
    if (firstSetting?.id) {
      const { beverages: normalizedBevs } = normalizeQuickBeveragesForUnit(
        firstSetting.quickBeverages,
        targetUnit,
        firstSetting.selfServicePricePerPerson,
        (firstSetting as any)._quickBeveragesCurrencySynced
      );
      const nextTs = Math.max(Date.now(), (Number((firstSetting as any)._updatedAtMs) || 0) + 5000);
      await db.settings.update(firstSetting.id, {
        currencyUnit: targetUnit,
        quickBeverages: normalizedBevs,
        _quickBeveragesCurrencySynced: true,
        _updatedAtMs: nextTs,
      } as any);
    }
    await repairExcessZeroInflationInDatabase(targetUnit);
    return { converted: false, fromUnit, toUnit: targetUnit };
  }

  // First clean any pre-existing inflated numbers under the current unit before scaling
  await repairExcessZeroInflationInDatabase(fromUnit);

  const scale = (val: number | undefined | null, maxInTargetUnit?: number): number => {
    const scaled = scaleMonetaryAmountForCurrencySwitch(val, fromUnit, targetUnit);
    if (maxInTargetUnit && maxInTargetUnit > 0 && Math.abs(scaled) > maxInTargetUnit) {
      return deinflateMonetaryValue(scaled, maxInTargetUnit).value;
    }
    return scaled;
  };

  const targetMult = targetUnit === 'rial' ? 10 : 1;
  const MAX_SS = 3_500_000 * targetMult;
  const MAX_BEV = 450_000 * targetMult;
  const MAX_FOOD = 3_000_000 * targetMult;

  await db.transaction(
    'rw',
    [
      db.settings,
      db.menuItems,
      db.orders,
      db.customers,
      db.bankAccounts,
      db.persons,
      db.journalVouchers,
      db.cheques,
      db.rawMaterials,
      db.inventoryTransactions,
      db.productionRecipes,
      db.kitchenProductions,
      db.cashClosures,
    ],
    async () => {
      // 1. Settings (ensure single canonical row id: 1)
      const allSettings = await db.settings.toArray();
      for (const s of allSettings) {
        if (!s.id) continue;
        const defaultSodaBefore = s.defaultSodaPrice ?? (fromUnit === 'rial' ? 150000 : 15000);
        const defaultDoughBefore = s.defaultDoughPrice ?? (fromUnit === 'rial' ? 150000 : 15000);
        const defaultWaterBefore = s.defaultWaterPrice ?? (fromUnit === 'rial' ? 100000 : 10000);
        const defaultDelsterBefore = s.defaultDelsterPrice ?? (fromUnit === 'rial' ? 200000 : 20000);
        const { beverages: baseBevs } = normalizeQuickBeveragesForUnit(
          s.quickBeverages,
          fromUnit,
          s.selfServicePricePerPerson,
          (s as any)._quickBeveragesCurrencySynced
        );
        const scaledBeverages =
          Array.isArray(baseBevs) && baseBevs.length > 0
            ? baseBevs.map((bev) => {
                const rawBevPrice = Number(bev.price) || 0;
                // Guard against double-scaling a beverage already in targetUnit scale
                const alreadyInTarget =
                  (targetUnit === 'rial' && rawBevPrice >= 250_000) ||
                  (targetUnit === 'toman' && rawBevPrice > 0 && rawBevPrice <= 150_000);
                return {
                  ...bev,
                  price: alreadyInTarget ? deinflateMonetaryValue(rawBevPrice, MAX_BEV).value : scale(rawBevPrice, MAX_BEV),
                };
              })
            : getDefaultQuickBeverages(targetUnit);
        const nextTs = Math.max(Date.now(), (Number((s as any)._updatedAtMs) || 0) + 5000);

        const rawSS = Number(s.selfServicePricePerPerson) || 0;
        const ssAlreadyInTarget =
          (targetUnit === 'rial' && rawSS >= 3_600_000) ||
          (targetUnit === 'toman' && rawSS > 0 && rawSS <= 3_500_000 && fromUnit === 'rial' && rawSS < 350_000);

        await db.settings.update(s.id, {
          currencyUnit: targetUnit,
          selfServicePricePerPerson: ssAlreadyInTarget
            ? deinflateMonetaryValue(rawSS, MAX_SS).value
            : scale(s.selfServicePricePerPerson, MAX_SS),
          defaultSodaPrice: scale(defaultSodaBefore, MAX_BEV),
          defaultDoughPrice: scale(defaultDoughBefore, MAX_BEV),
          defaultWaterPrice: scale(defaultWaterBefore, MAX_BEV),
          defaultDelsterPrice: scale(defaultDelsterBefore, MAX_BEV),
          quickBeverages: scaledBeverages,
          _quickBeveragesCurrencySynced: true,
          _isDefaultSeed: false,
          _updatedAtMs: nextTs,
        } as any);
      }

      // 2. Menu Items
      const allMenuItems = await db.menuItems.toArray();
      for (const m of allMenuItems) {
        if (!m.id) continue;
        await db.menuItems.update(m.id, {
          price: scale(m.price, m.isQuickBeverage ? MAX_BEV : MAX_FOOD),
        });
      }

      // 3. Orders / Sales Invoices (guard against double-scaling orders already in targetUnit)
      const allOrders = await db.orders.toArray();
      const alreadyScaledOrderIds = new Set<number>();
      const alreadyScaledInvoiceNums = new Set<number>();
      for (const o of allOrders) {
        if (!o.id) continue;
        const uPrice = Number(o.selfServiceUnitPrice) || 0;
        const isOrderAlreadyInRial = uPrice >= 3_600_000 && uPrice <= 35_000_000;
        const isOrderAlreadyInToman = uPrice > 0 && uPrice <= 3_500_000;
        if (
          (targetUnit === 'rial' && isOrderAlreadyInRial) ||
          (targetUnit === 'toman' && isOrderAlreadyInToman)
        ) {
          alreadyScaledOrderIds.add(o.id);
          if (o.invoiceNumber) alreadyScaledInvoiceNums.add(o.invoiceNumber);
          continue;
        }
        await db.orders.update(o.id, {
          items: (o.items || []).map((it) => ({
            ...it,
            price: scale(it.price),
          })),
          subtotal: scale(o.subtotal),
          discountValue: o.discountType === 'amount' ? scale(o.discountValue) : o.discountValue,
          taxAmount: scale(o.taxAmount),
          total: scale(o.total),
          selfServiceUnitPrice:
            o.selfServiceUnitPrice !== undefined ? scale(o.selfServiceUnitPrice, MAX_SS) : undefined,
          cashAmount: o.cashAmount !== undefined ? scale(o.cashAmount) : undefined,
          cardAmount: o.cardAmount !== undefined ? scale(o.cardAmount) : undefined,
          cogsAmount: o.cogsAmount !== undefined ? scale(o.cogsAmount) : undefined,
        });
      }

      // 4. Bank Accounts
      const allBanks = await db.bankAccounts.toArray();
      for (const b of allBanks) {
        if (!b.id) continue;
        await db.bankAccounts.update(b.id, {
          initialBalance: scale(b.initialBalance),
          currentBalance: scale(b.currentBalance),
        });
      }

      // 5. Persons (Staff, Suppliers, Customers)
      const allPersons = await db.persons.toArray();
      for (const p of allPersons) {
        if (!p.id) continue;
        await db.persons.update(p.id, {
          initialBalance: p.initialBalance !== undefined ? scale(p.initialBalance) : undefined,
          monthlySalary: p.monthlySalary !== undefined ? scale(p.monthlySalary) : undefined,
        });
      }

      // 7. Journal Vouchers (Double-Entry Accounting)
      const allVouchers = await db.journalVouchers.toArray();
      for (const v of allVouchers) {
        if (!v.id) continue;
        if (
          v.type === 'auto_sale' &&
          v.referenceId &&
          alreadyScaledInvoiceNums.has(Number(v.referenceId))
        ) {
          continue;
        }
        await db.journalVouchers.update(v.id, {
          totalAmount: scale(v.totalAmount),
          lines: (v.lines || []).map((l) => ({
            ...l,
            debit: scale(l.debit),
            credit: scale(l.credit),
          })),
        });
      }

      // 8. Cheques
      const allCheques = await db.cheques.toArray();
      for (const ch of allCheques) {
        if (!ch.id) continue;
        await db.cheques.update(ch.id, {
          amount: scale(ch.amount),
        });
      }

      // 9. Raw Materials (Warehouse)
      const allMaterials = await db.rawMaterials.toArray();
      for (const rm of allMaterials) {
        if (!rm.id) continue;
        const isBevMat = rm.unit === 'عدد' && /(نوشابه|دوغ|آب|دلستر)/.test(rm.name || '');
        const rawAvg = Number(rm.avgCost) || 0;
        const matAlreadyInTarget =
          isBevMat &&
          ((targetUnit === 'rial' && rawAvg >= 250_000) ||
            (targetUnit === 'toman' && rawAvg > 0 && rawAvg <= 150_000));
        if (matAlreadyInTarget) continue;
        await db.rawMaterials.update(rm.id, {
          avgCost: scale(rm.avgCost, isBevMat ? MAX_BEV : undefined),
          lastPurchasePrice: scale(rm.lastPurchasePrice, isBevMat ? MAX_BEV : undefined),
        });
      }

      // 10. Inventory Transactions (Kardex)
      const allTxs = await db.inventoryTransactions.toArray();
      for (const tx of allTxs) {
        if (!tx.id) continue;
        const invMatch = String(tx.description || '').match(/#(\d+)/);
        if (invMatch && alreadyScaledInvoiceNums.has(Number(invMatch[1]))) {
          continue;
        }
        await db.inventoryTransactions.update(tx.id, {
          unitPrice: scale(tx.unitPrice),
          totalPrice: scale(tx.totalPrice),
          balanceValueAfter: scale(tx.balanceValueAfter),
        });
      }

      // 11. Production Recipes (BOM)
      const allRecipes = await db.productionRecipes.toArray();
      for (const r of allRecipes) {
        if (!r.id) continue;
        await db.productionRecipes.update(r.id, {
          laborCost: scale(r.laborCost),
          overheadCost: scale(r.overheadCost),
          packagingCost: scale(r.packagingCost),
          ingredients: (r.ingredients || []).map((ing) => ({
            ...ing,
            customUnitPrice:
              ing.customUnitPrice !== undefined ? scale(ing.customUnitPrice) : undefined,
          })),
        });
      }

      // 12. Kitchen Production Batches
      const allProductions = await db.kitchenProductions.toArray();
      for (const kp of allProductions) {
        if (!kp.id) continue;
        await db.kitchenProductions.update(kp.id, {
          totalMaterialsCost: scale(kp.totalMaterialsCost),
          totalLaborAndOverheadCost: scale(kp.totalLaborAndOverheadCost),
          totalBatchCost: scale(kp.totalBatchCost),
          items: (kp.items || []).map((it) => ({
            ...it,
            unitCost: scale(it.unitCost),
            totalCost: scale(it.totalCost),
          })),
          materialConsumptions: (kp.materialConsumptions || []).map((mc) => ({
            ...mc,
            unitCost: scale(mc.unitCost),
            totalMaterialCost: scale(mc.totalMaterialCost),
          })),
        });
      }

      // 13. Cash Closures
      const allClosures = await db.cashClosures.toArray();
      for (const cc of allClosures) {
        if (!cc.id) continue;
        await db.cashClosures.update(cc.id, {
          totalSales: scale(cc.totalSales),
          expectedCash: scale(cc.expectedCash),
          actualCash: scale(cc.actualCash),
          cashDiscrepancy: scale(cc.cashDiscrepancy),
          totalCard: scale(cc.totalCard),
          totalCredit: scale(cc.totalCredit),
          bankBreakdown: (cc.bankBreakdown || []).map((bb) => ({
            ...bb,
            amount: scale(bb.amount),
          })),
        });
      }
    }
  );

  // Final post-conversion pass to ensure all totals and linked vouchers are 100% consistent in targetUnit
  await repairExcessZeroInflationInDatabase(targetUnit);

  return { converted: true, fromUnit, toUnit: targetUnit };
}

/**
 * Atomically closes an open Fiscal Year:
 * 1) Verifies trial balance & double-entry integrity.
 * 2) Generates `closing_temp` (closes 4xx/5xx/6xx -> 303 -> 302 Retained Earnings).
 * 3) Generates `closing_final` (closes all permanent 1xx/2xx/3xx balances to 0, preserving per-person & per-bank sub-ledgers).
 * 4) Creates the new Active Open Fiscal Year & posts `opening` (سند افتتاحیه) carrying forward exact permanent balances.
 * 5) Permanently locks the closed Fiscal Year against future edits/deletes/additions.
 */
export async function closeFiscalYearAndOpenNext(params: {
  fiscalYearId: number;
  cutoffDate: Date | string;
  nextFiscalYear?: { code: string; title: string; startDate: Date | string; endDate: Date | string };
  notes?: string;
}): Promise<{
  closedYear: FiscalYear;
  openedYear: FiscalYear;
  closingTempVoucherNumber?: number;
  closingFinalVoucherNumber?: number;
  openingVoucherNumber?: number;
}> {
  await ensureFiscalSystemAccounts();

  return await db.transaction(
    'rw',
    [
      db.fiscalYears,
      db.accounts,
      db.journalVouchers,
      db.bankAccounts,
      db.persons,
      db.cheques,
    ],
    async () => {
      const allFiscalYears = await db.fiscalYears.toArray();
      const targetFy = allFiscalYears.find((f) => f.id === params.fiscalYearId);
      if (!targetFy || !targetFy.id) {
        throw new Error('سال مالی انتخاب شده یافت نشد.');
      }
      if (isFiscalYearClosed(targetFy)) {
        throw new FiscalYearLockedError(`«${targetFy.title}» قبلاً بسته شده است.`, targetFy);
      }

      const cutoff = parseValidDate(params.cutoffDate, parseValidDate(targetFy.endDate));
      const fyStart = parseValidDate(targetFy.startDate);
      if (cutoff.getTime() < fyStart.getTime()) {
        throw new Error('تاریخ پایان (بستن حساب‌ها) نمی‌تواند قبل از تاریخ شروع سال مالی باشد.');
      }

      const [accounts, vouchers, banks, persons, cheques] = await Promise.all([
        db.accounts.toArray(),
        db.journalVouchers.toArray(),
        db.bankAccounts.toArray(),
        db.persons.toArray(),
        db.cheques.toArray(),
      ]);

      const generated = buildFiscalClosingAndOpeningEntries({
        fiscalYear: targetFy,
        fiscalYears: allFiscalYears,
        cutoffDate: cutoff,
        nextFiscalYear: params.nextFiscalYear,
        accounts,
        vouchers,
        banks,
        persons,
        cheques,
      });

      if (generated.audit.unbalancedVouchers.length > 0) {
        const firstUnbal = generated.audit.unbalancedVouchers[0];
        throw new Error(
          `سند حسابداری شماره #${firstUnbal.voucherNumber} تراز نیست (${firstUnbal.difference} اختلاف). لطفاً ابتدا اسناد ناتراز را اصلاح کنید.`
        );
      }
      if (!generated.audit.isBalanceSheetMatched) {
        throw new Error(
          `ترازنامه قبل از بستن سال با اختلاف ${generated.audit.balanceSheetDiff} تراز نیست.`
        );
      }

      const now = new Date();
      const nowMs = Date.now();
      const lastV = await db.journalVouchers.orderBy('voucherNumber').last();
      let nextVNum = (lastV?.voucherNumber || 100) + 1;

      let closingTempVoucherNumber: number | undefined;
      let closingFinalVoucherNumber: number | undefined;
      let openingVoucherNumber: number | undefined;

      // 1. Insert temporary closing voucher inside closing year
      if (generated.closingTempVoucher) {
        closingTempVoucherNumber = nextVNum++;
        await db.journalVouchers.add({
          voucherNumber: closingTempVoucherNumber,
          date: generated.closingTempVoucher.date,
          description: generated.closingTempVoucher.description,
          type: 'closing_temp',
          fiscalYearId: targetFy.id,
          lines: generated.closingTempVoucher.lines,
          totalAmount: generated.closingTempVoucher.totalAmount,
          _updatedAtMs: nowMs,
        } as any);
      }

      // 2. Insert permanent closing voucher (سند اختتامیه) inside closing year
      if (generated.closingFinalVoucher) {
        closingFinalVoucherNumber = nextVNum++;
        await db.journalVouchers.add({
          voucherNumber: closingFinalVoucherNumber,
          date: generated.closingFinalVoucher.date,
          description: generated.closingFinalVoucher.description,
          type: 'closing_final',
          fiscalYearId: targetFy.id,
          lines: generated.closingFinalVoucher.lines,
          totalAmount: generated.closingFinalVoucher.totalAmount,
          _updatedAtMs: nowMs + 10,
        } as any);
      }

      // 3. Create next open Fiscal Year
      const nextId = (await db.fiscalYears.add({
        code: generated.nextFiscalYearDraft.code,
        title: generated.nextFiscalYearDraft.title,
        startDate: generated.nextFiscalYearDraft.startDate,
        endDate: generated.nextFiscalYearDraft.endDate,
        status: 'open',
        isClosed: false,
        previousFiscalYearId: targetFy.id,
        createdAt: now,
        updatedAt: now,
        _updatedAtMs: nowMs + 20,
      } as any)) as number;

      // 4. Insert opening voucher (سند افتتاحیه) in new Fiscal Year
      if (generated.openingVoucher) {
        openingVoucherNumber = nextVNum++;
        await db.journalVouchers.add({
          voucherNumber: openingVoucherNumber,
          date: generated.openingVoucher.date,
          description: generated.openingVoucher.description,
          type: 'opening',
          fiscalYearId: nextId,
          lines: generated.openingVoucher.lines,
          totalAmount: generated.openingVoucher.totalAmount,
          _updatedAtMs: nowMs + 30,
        } as any);
      }

      // Update new fiscal year with openingVoucherNumber
      await db.fiscalYears.update(nextId, {
        openingVoucherNumber,
        _updatedAtMs: nowMs + 40,
      } as any);

      // 5. Lock closed Fiscal Year permanently
      const closingSummary: FiscalYearSummary = {
        totalRevenue: generated.audit.pnl.netSales,
        totalCogs: generated.audit.pnl.totalCOGS,
        totalExpenses: generated.audit.pnl.totalOperatingExpenses,
        netProfit: generated.audit.pnl.netProfit,
        totalAssets: generated.audit.totalAssets,
        totalLiabilities: generated.audit.totalLiabilities,
        totalEquityBeforeClose: generated.audit.totalEquityBeforeClose,
        totalEquityAfterClose: generated.audit.totalEquityAfterClose,
        retainedEarningsTransfer: generated.audit.pnl.netProfit,
        isBalanced: generated.audit.isBalanceSheetMatched,
      };

      await db.fiscalYears.update(targetFy.id, {
        endDate: generated.audit.cutoffDate,
        status: 'closed',
        isClosed: true,
        closedAt: now,
        closingCutoffDate: generated.audit.cutoffDate,
        closingTempVoucherNumber,
        closingFinalVoucherNumber,
        openingVoucherNumber,
        nextFiscalYearId: nextId,
        closingSummary,
        notes: params.notes?.trim() || targetFy.notes,
        updatedAt: now,
        _updatedAtMs: nowMs + 50,
      } as any);

      const closedYear = (await db.fiscalYears.get(targetFy.id))!;
      const openedYear = (await db.fiscalYears.get(nextId))!;
      return {
        closedYear,
        openedYear,
        closingTempVoucherNumber,
        closingFinalVoucherNumber,
        openingVoucherNumber,
      };
    }
  );
}

/**
 * Iterates through all journal vouchers in the database, detects any unbalanced vouchers
 * (where sum(debits) !== sum(credits)), and automatically re-balances them by adding a
 * balancing adjustment line so trial balance is 100% balanced.
 */
export async function autoBalanceAllUnbalancedVouchers(): Promise<{ fixedCount: number }> {
  await ensureFiscalSystemAccounts();
  const vouchers = await db.journalVouchers.toArray();
  let fixedCount = 0;
  const nowMs = Date.now();

  await db.transaction('rw', [db.journalVouchers], async () => {
    for (const v of vouchers) {
      if (!v || !v.id || !Array.isArray(v.lines) || v.lines.length === 0) continue;
      let totalDr = 0;
      let totalCr = 0;
      for (const l of v.lines) {
        totalDr += Math.max(0, Math.round(Number(l.debit) || 0));
        totalCr += Math.max(0, Math.round(Number(l.credit) || 0));
      }
      const diff = totalDr - totalCr;
      if (diff === 0) continue;

      const lines = [...v.lines];
      if (diff > 0) {
        lines.push({
          accountCode: '603',
          accountName: 'هزینه‌های عمومی و متفرقه (تعدیل اتوماتیک تراز)',
          debit: 0,
          credit: diff,
          description: `تعدیل اتوماتیک تراز سند #${v.voucherNumber}`,
        });
      } else {
        lines.push({
          accountCode: '101',
          accountName: 'صندوق نقدی (تعدیل اتوماتیک تراز)',
          debit: Math.abs(diff),
          credit: 0,
          description: `تعدیل اتوماتیک تراز سند #${v.voucherNumber}`,
        });
      }

      const newTotal = lines.reduce((s, l) => s + Math.max(0, Math.round(Number(l.debit) || 0)), 0);
      await db.journalVouchers.update(v.id, {
        lines,
        totalAmount: newTotal,
        _updatedAtMs: nowMs + fixedCount,
      } as any);
      fixedCount++;
    }
  });

  return { fixedCount };
}



