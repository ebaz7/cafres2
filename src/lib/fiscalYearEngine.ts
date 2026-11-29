import {
  startOfDay,
  endOfDay,
  startOfYear,
  endOfYear,
  addDays,
  getYear,
  format as formatJalali,
} from 'date-fns-jalali';
import {
  AccountNode,
  AccountType,
  DEFAULT_CHART_OF_ACCOUNTS,
  JournalLine,
  computeProfitAndLoss,
  filterOperationalVouchersForPnL,
  ProfitAndLossReport,
} from './accountingEngine';

export interface FiscalYearSummary {
  totalRevenue: number;
  totalCogs: number;
  totalExpenses: number;
  netProfit: number;
  totalAssets: number;
  totalLiabilities: number;
  totalEquityBeforeClose: number;
  totalEquityAfterClose: number;
  retainedEarningsTransfer: number;
  isBalanced: boolean;
}

export interface FiscalYear {
  id?: number;
  code: string;
  title: string;
  startDate: Date | string;
  endDate: Date | string;
  status: 'open' | 'closed';
  isClosed?: boolean;
  closedAt?: Date | string;
  closingCutoffDate?: Date | string;
  closingTempVoucherNumber?: number;
  closingFinalVoucherNumber?: number;
  openingVoucherNumber?: number;
  previousFiscalYearId?: number;
  nextFiscalYearId?: number;
  closingSummary?: FiscalYearSummary;
  notes?: string;
  createdAt: Date | string;
  updatedAt?: Date | string;
  _updatedAtMs?: number;
  _isDefaultSeed?: boolean;
}

export class FiscalYearLockedError extends Error {
  public readonly fiscalYear?: FiscalYear;
  constructor(message: string, fiscalYear?: FiscalYear) {
    super(message);
    this.name = 'FiscalYearLockedError';
    this.fiscalYear = fiscalYear;
  }
}

export function toPersianDigitsStr(input: string | number): string {
  const persianDigits = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
  return String(input).replace(/\d/g, (d) => persianDigits[Number(d)] ?? d);
}

export function isFiscalYearClosed(fy?: FiscalYear | null): boolean {
  if (!fy) return false;
  return fy.status === 'closed' || Boolean(fy.isClosed);
}

export function parseValidDate(val: Date | string | number | undefined | null, fallback = new Date()): Date {
  if (val instanceof Date) return isNaN(val.getTime()) ? fallback : val;
  if (val === undefined || val === null || val === '') return fallback;
  const d = new Date(val);
  return isNaN(d.getTime()) ? fallback : d;
}

export const INITIAL_PRODUCTION_FISCAL_YEAR_CODE = '1405';

export function getJalaliYearBounds(referenceDate: Date | string = new Date()): {
  code: string;
  title: string;
  startDate: Date;
  endDate: Date;
} {
  const ref = parseValidDate(referenceDate, new Date());
  const jalaliYearNum = getYear(ref);
  const startDate = startOfDay(startOfYear(ref));
  const endDate = endOfDay(endOfYear(ref));
  const code = String(jalaliYearNum);
  return {
    code,
    title: `سال مالی ${toPersianDigitsStr(code)}`,
    startDate,
    endDate,
  };
}

/**
 * Anchors a newly-upgraded or pre-existing production database (which has no fiscalYears rows yet)
 * strictly to Fiscal Year 1405 (سال مالی ۱۴۰۵) without fabricating any prior fiscal years and
 * regardless of local terminal clock skew.
 */
export function getDefaultInitialFiscalYearBounds(): {
  code: string;
  title: string;
  startDate: Date;
  endDate: Date;
} {
  // 2026-07-01 is always 1405/04/10 in the Jalali calendar
  return getJalaliYearBounds(new Date(2026, 6, 1, 12, 0, 0, 0));
}

export function getNextFiscalYearSuggestions(
  closingCutoffDate: Date | string,
  existingFiscalYears: FiscalYear[] = []
): {
  code: string;
  title: string;
  startDate: Date;
  endDate: Date;
} {
  const cutoffEnd = endOfDay(parseValidDate(closingCutoffDate, new Date()));
  const nextStart = startOfDay(addDays(cutoffEnd, 1));
  const targetYearEnd = endOfDay(endOfYear(nextStart));
  const baseCode = String(getYear(nextStart));

  const usedCodes = new Set(existingFiscalYears.map((f) => String(f.code || '').trim()));
  let code = baseCode;
  let suffix = 2;
  while (usedCodes.has(code)) {
    code = `${baseCode}-${suffix}`;
    suffix++;
  }

  return {
    code,
    title:
      code === baseCode
        ? `سال مالی ${toPersianDigitsStr(baseCode)}`
        : `سال مالی ${toPersianDigitsStr(baseCode)} (دوره ${toPersianDigitsStr(suffix - 1)})`,
    startDate: nextStart,
    endDate: targetYearEnd,
  };
}

export function sortFiscalYearsChronologically(fiscalYears: FiscalYear[]): FiscalYear[] {
  return [...fiscalYears].sort((a, b) => {
    const startDiff = parseValidDate(a.startDate).getTime() - parseValidDate(b.startDate).getTime();
    if (startDiff !== 0) return startDiff;
    return (Number(a.id) || 0) - (Number(b.id) || 0);
  });
}

/**
 * Resolves which fiscal year a record belongs to:
 * 1) Explicit `fiscalYearId` if present and exists in `fiscalYears`.
 * 2) Chronological range match `[startDate, endDate]`.
 * 3) Safe legacy fallback: records older than the earliest fiscal year map to the earliest year;
 *    newer records map to the open year (or latest year) so historical data never vanishes.
 */
export function resolveRecordFiscalYear(
  recordDate: Date | string | undefined | null,
  explicitFiscalYearId: number | undefined | null,
  fiscalYears: FiscalYear[]
): FiscalYear | undefined {
  if (!Array.isArray(fiscalYears) || fiscalYears.length === 0) return undefined;

  if (explicitFiscalYearId !== undefined && explicitFiscalYearId !== null) {
    const byId = fiscalYears.find((f) => f.id === Number(explicitFiscalYearId));
    if (byId) return byId;
  }

  const ordered = sortFiscalYearsChronologically(fiscalYears);
  const ts = parseValidDate(recordDate, new Date()).getTime();

  // Reverse chronological check prefers the newer year at exact boundaries
  for (let i = ordered.length - 1; i >= 0; i--) {
    const fy = ordered[i];
    const startMs = startOfDay(parseValidDate(fy.startDate)).getTime();
    const endMs = endOfDay(parseValidDate(fy.endDate)).getTime();
    if (ts >= startMs && ts <= endMs) {
      return fy;
    }
  }

  const earliest = ordered[0];
  if (earliest && ts < startOfDay(parseValidDate(earliest.startDate)).getTime()) {
    return earliest;
  }

  const openYear = ordered.find((f) => !isFiscalYearClosed(f));
  return openYear || ordered[ordered.length - 1];
}

export function findClosedFiscalYearForDate(
  recordDate: Date | string,
  fiscalYears: FiscalYear[],
  explicitFiscalYearId?: number | null
): FiscalYear | undefined {
  if (!Array.isArray(fiscalYears) || fiscalYears.length === 0) return undefined;

  if (explicitFiscalYearId !== undefined && explicitFiscalYearId !== null) {
    const byId = fiscalYears.find((f) => f.id === Number(explicitFiscalYearId));
    if (byId && isFiscalYearClosed(byId)) return byId;
  }

  const ts = parseValidDate(recordDate, new Date()).getTime();
  for (const fy of fiscalYears) {
    if (!isFiscalYearClosed(fy)) continue;
    const startMs = startOfDay(parseValidDate(fy.startDate)).getTime();
    const effectiveEndMs = endOfDay(
      parseValidDate(fy.closingCutoffDate || fy.endDate)
    ).getTime();
    if (ts >= startMs && ts <= effectiveEndMs) {
      return fy;
    }
  }

  // Also check earliest historical boundary: if earliest fiscal year is closed and date is older than earliest start
  const ordered = sortFiscalYearsChronologically(fiscalYears);
  const earliest = ordered[0];
  if (earliest && isFiscalYearClosed(earliest)) {
    const earliestEndMs = endOfDay(
      parseValidDate(earliest.closingCutoffDate || earliest.endDate)
    ).getTime();
    if (ts <= earliestEndMs) {
      return earliest;
    }
  }

  return undefined;
}

export function resolveAccountType(code: string, accountMap: Map<string, AccountNode>): AccountType {
  const found = accountMap.get(String(code));
  if (found) return found.type;
  const c = String(code || '');
  if (c.startsWith('1')) return 'asset';
  if (c.startsWith('2')) return 'liability';
  if (c.startsWith('3')) return 'equity';
  if (c.startsWith('4')) return 'revenue';
  if (c.startsWith('5')) return 'cogs';
  return 'expense';
}

export function isNominalAccountType(type: AccountType): boolean {
  return type === 'revenue' || type === 'cogs' || type === 'expense';
}

export interface TrialBalanceRow {
  accountCode: string;
  accountName: string;
  accountType: AccountType;
  isNominal: boolean;
  totalDebit: number;
  totalCredit: number;
  /** Signed net: positive = Debit balance, negative = Credit balance */
  netSigned: number;
  debitBalance: number;
  creditBalance: number;
}

export interface PreClosingAuditReport {
  fiscalYear: FiscalYear;
  cutoffDate: Date;
  voucherCount: number;
  unbalancedVouchers: Array<{ voucherNumber: number; difference: number; description: string }>;
  trialBalance: TrialBalanceRow[];
  totalTrialDebits: number;
  totalTrialCredits: number;
  isTrialBalanced: boolean;
  pnl: ProfitAndLossReport;
  totalAssets: number;
  totalLiabilities: number;
  totalEquityBeforeClose: number;
  totalEquityAfterClose: number;
  isBalanceSheetMatched: boolean;
  balanceSheetDiff: number;
  pendingChequesCount: number;
  pendingChequesAmount: number;
  personCarryForwardCount: number;
  bankCarryForwardCount: number;
}

export interface VoucherLike {
  id?: number;
  voucherNumber: number;
  date: Date | string;
  description: string;
  type: string;
  fiscalYearId?: number;
  bankId?: number;
  bankName?: string;
  lines: JournalLine[];
  totalAmount: number;
}

export interface BankLike {
  id?: number;
  bankName: string;
  currentBalance: number;
}

export interface PersonLike {
  id?: number;
  name: string;
}

export interface ChequeLike {
  id?: number;
  status: string;
  amount: number;
}

export function buildAccountLookupMap(accounts: AccountNode[]): Map<string, AccountNode> {
  const map = new Map<string, AccountNode>();
  for (const a of DEFAULT_CHART_OF_ACCOUNTS) {
    map.set(a.code, a);
  }
  for (const a of accounts) {
    map.set(a.code, a);
  }
  return map;
}

function getPreCloseVouchersForFiscalYear<T extends VoucherLike>(params: {
  fiscalYear: FiscalYear;
  fiscalYears: FiscalYear[];
  vouchers: T[];
  cutoffDate: Date;
}): T[] {
  const cutoffMs = endOfDay(params.cutoffDate).getTime();
  return params.vouchers
    .filter((v) => {
      if (!v) return false;
      if (v.type === 'closing_temp' || v.type === 'closing_final') return false;
      const resolved = resolveRecordFiscalYear(v.date, v.fiscalYearId, params.fiscalYears);
      if (!resolved || resolved.id !== params.fiscalYear.id) return false;
      return parseValidDate(v.date).getTime() <= cutoffMs;
    })
    .sort((a, b) => {
      const tDiff = parseValidDate(a.date).getTime() - parseValidDate(b.date).getTime();
      if (tDiff !== 0) return tDiff;
      return (Number(a.voucherNumber) || 0) - (Number(b.voucherNumber) || 0);
    });
}

interface SubLedgerBucket {
  accountCode: string;
  accountName: string;
  personId?: number;
  personName?: string;
  bankId?: number;
  bankName?: string;
  netSigned: number; // + = Debit, - = Credit
}

function aggregatePermanentSubLedgers(params: {
  vouchers: VoucherLike[];
  accountMap: Map<string, AccountNode>;
  banks: BankLike[];
  persons: PersonLike[];
}): Map<string, SubLedgerBucket[]> {
  const bankById = new Map<number, BankLike>();
  for (const b of params.banks) {
    if (b.id !== undefined) bankById.set(b.id, b);
  }
  const personById = new Map<number, PersonLike>();
  for (const p of params.persons) {
    if (p.id !== undefined) personById.set(p.id, p);
  }

  // key: `${accountCode}::${subKey}`
  const bucketMap = new Map<string, SubLedgerBucket>();

  for (const v of params.vouchers) {
    for (const l of v.lines || []) {
      const code = String(l.accountCode || '');
      const accType = resolveAccountType(code, params.accountMap);
      if (isNominalAccountType(accType) || code === '399' || code === '303') continue;

      const debit = Math.max(0, Math.round(Number(l.debit) || 0));
      const credit = Math.max(0, Math.round(Number(l.credit) || 0));
      const net = debit - credit;
      if (net === 0) continue;

      const accName = params.accountMap.get(code)?.name || l.accountName || `حساب ${code}`;

      let subKey = 'general';
      let personId: number | undefined;
      let personName: string | undefined;
      let bankId: number | undefined;
      let bankName: string | undefined;

      if (code === '102') {
        const bId = l.bankId ?? v.bankId;
        const matchedBank = bId !== undefined ? bankById.get(Number(bId)) : undefined;
        if (bId !== undefined && Number(bId) > 0) {
          bankId = Number(bId);
          bankName = l.bankName || v.bankName || matchedBank?.bankName || `بانک #${bankId}`;
          subKey = `b:${bankId}`;
        } else if (l.bankName || v.bankName) {
          bankName = l.bankName || v.bankName;
          subKey = `bn:${bankName}`;
        } else {
          subKey = 'b:general';
        }
      } else if (l.personId !== undefined && l.personId !== null && Number(l.personId) > 0) {
        personId = Number(l.personId);
        personName = l.personName || personById.get(personId)?.name || `شخص #${personId}`;
        subKey = `p:${personId}`;
      }

      const fullKey = `${code}::${subKey}`;
      const existing = bucketMap.get(fullKey) || {
        accountCode: code,
        accountName: accName,
        personId,
        personName,
        bankId,
        bankName,
        netSigned: 0,
      };
      existing.netSigned += net;
      bucketMap.set(fullKey, existing);
    }
  }

  const byCode = new Map<string, SubLedgerBucket[]>();
  for (const bucket of bucketMap.values()) {
    if (bucket.netSigned === 0) continue;
    const arr = byCode.get(bucket.accountCode) || [];
    arr.push(bucket);
    byCode.set(bucket.accountCode, arr);
  }
  return byCode;
}

export function buildPreClosingAudit(params: {
  fiscalYear: FiscalYear;
  fiscalYears: FiscalYear[];
  cutoffDate: Date | string;
  accounts: AccountNode[];
  vouchers: VoucherLike[];
  banks: BankLike[];
  persons: PersonLike[];
  cheques: ChequeLike[];
}): PreClosingAuditReport {
  const cutoffDate = endOfDay(parseValidDate(params.cutoffDate, parseValidDate(params.fiscalYear.endDate)));
  const accountMap = buildAccountLookupMap(params.accounts);
  const preCloseVouchers = getPreCloseVouchersForFiscalYear({
    fiscalYear: params.fiscalYear,
    fiscalYears: params.fiscalYears,
    vouchers: params.vouchers,
    cutoffDate,
  });

  const unbalancedVouchers: Array<{ voucherNumber: number; difference: number; description: string }> = [];
  const aggMap = new Map<string, { debit: number; credit: number; fallbackName: string }>();

  for (const v of preCloseVouchers) {
    let vDr = 0;
    let vCr = 0;
    for (const l of v.lines || []) {
      const code = String(l.accountCode || '');
      const d = Math.max(0, Math.round(Number(l.debit) || 0));
      const c = Math.max(0, Math.round(Number(l.credit) || 0));
      vDr += d;
      vCr += c;

      const cur = aggMap.get(code) || {
        debit: 0,
        credit: 0,
        fallbackName: l.accountName || `حساب ${code}`,
      };
      cur.debit += d;
      cur.credit += c;
      aggMap.set(code, cur);
    }
    const diff = Math.abs(vDr - vCr);
    if (diff > 0) {
      unbalancedVouchers.push({
        voucherNumber: v.voucherNumber,
        difference: diff,
        description: v.description || '',
      });
    }
  }

  const trialBalance: TrialBalanceRow[] = Array.from(aggMap.entries())
    .map(([code, val]) => {
      const type = resolveAccountType(code, accountMap);
      const name = accountMap.get(code)?.name || val.fallbackName;
      const netSigned = val.debit - val.credit;
      return {
        accountCode: code,
        accountName: name,
        accountType: type,
        isNominal: isNominalAccountType(type),
        totalDebit: val.debit,
        totalCredit: val.credit,
        netSigned,
        debitBalance: netSigned > 0 ? netSigned : 0,
        creditBalance: netSigned < 0 ? -netSigned : 0,
      };
    })
    .filter((r) => r.totalDebit !== 0 || r.totalCredit !== 0)
    .sort((a, b) => a.accountCode.localeCompare(b.accountCode, undefined, { numeric: true }));

  const totalTrialDebits = trialBalance.reduce((s, r) => s + r.totalDebit, 0);
  const totalTrialCredits = trialBalance.reduce((s, r) => s + r.totalCredit, 0);
  const isTrialBalanced = totalTrialDebits === totalTrialCredits && unbalancedVouchers.length === 0;

  const operationalVouchers = filterOperationalVouchersForPnL(preCloseVouchers);
  const pnl = computeProfitAndLoss({
    accounts: Array.from(accountMap.values()),
    journalLines: operationalVouchers.flatMap((v) => v.lines || []),
  });

  // Assets, Liabilities, Equity before close (from all preCloseVouchers including opening)
  let totalAssets = 0;
  let totalLiabilities = 0;
  let totalEquityBeforeClose = 0;

  for (const row of trialBalance) {
    if (row.accountType === 'asset') {
      totalAssets += row.netSigned; // Asset natural balance is debit (+)
    } else if (row.accountType === 'liability') {
      totalLiabilities += -row.netSigned; // Liability natural balance is credit (-)
    } else if (row.accountType === 'equity') {
      totalEquityBeforeClose += -row.netSigned; // Equity natural balance is credit (-)
    }
  }

  // Also exact net nominal impact = sum(credits - debits) on nominal accounts
  const nominalNetCredit = trialBalance
    .filter((r) => r.isNominal)
    .reduce((sum, r) => sum + (-r.netSigned), 0);

  const totalEquityAfterClose = totalEquityBeforeClose + nominalNetCredit;
  const balanceSheetDiff = totalAssets - (totalLiabilities + totalEquityAfterClose);
  const isBalanceSheetMatched = balanceSheetDiff === 0 && isTrialBalanced;

  const pendingCheques = (params.cheques || []).filter((c) => c.status === 'pending');
  const pendingChequesAmount = pendingCheques.reduce((s, c) => s + (Math.round(Number(c.amount) || 0)), 0);

  const subLedgers = aggregatePermanentSubLedgers({
    vouchers: preCloseVouchers,
    accountMap,
    banks: params.banks,
    persons: params.persons,
  });

  const personIds = new Set<number>();
  const bankIds = new Set<number>();
  for (const list of subLedgers.values()) {
    for (const b of list) {
      if (b.personId) personIds.add(b.personId);
      if (b.bankId) bankIds.add(b.bankId);
    }
  }

  return {
    fiscalYear: params.fiscalYear,
    cutoffDate,
    voucherCount: preCloseVouchers.length,
    unbalancedVouchers,
    trialBalance,
    totalTrialDebits,
    totalTrialCredits,
    isTrialBalanced,
    pnl,
    totalAssets,
    totalLiabilities,
    totalEquityBeforeClose,
    totalEquityAfterClose,
    isBalanceSheetMatched,
    balanceSheetDiff,
    pendingChequesCount: pendingCheques.length,
    pendingChequesAmount,
    personCarryForwardCount: personIds.size,
    bankCarryForwardCount: bankIds.size,
  };
}

export interface GeneratedClosingAndOpeningResult {
  audit: PreClosingAuditReport;
  closingTempVoucher: {
    date: Date;
    description: string;
    type: 'closing_temp';
    lines: JournalLine[];
    totalAmount: number;
  } | null;
  closingFinalVoucher: {
    date: Date;
    description: string;
    type: 'closing_final';
    lines: JournalLine[];
    totalAmount: number;
  } | null;
  openingVoucher: {
    date: Date;
    description: string;
    type: 'opening';
    lines: JournalLine[];
    totalAmount: number;
  } | null;
  nextFiscalYearDraft: {
    code: string;
    title: string;
    startDate: Date;
    endDate: Date;
  };
}

/**
 * Produces standard double-entry vouchers for closing a fiscal year cleanly:
 * 1) `closing_temp`: Closes all nominal accounts (4xx, 5xx, 6xx) via 303 into 302 (Retained Earnings).
 * 2) `closing_final`: Closes all permanent accounts (1xx, 2xx, 3xx) to zero at year end, preserving sub-ledgers.
 * 3) `opening`: Carries forward exact ending balances (with bankId/personId detail) into the next fiscal year.
 */
export function buildFiscalClosingAndOpeningEntries(params: {
  fiscalYear: FiscalYear;
  fiscalYears: FiscalYear[];
  cutoffDate: Date | string;
  nextFiscalYear?: { code: string; title: string; startDate: Date | string; endDate: Date | string };
  accounts: AccountNode[];
  vouchers: VoucherLike[];
  banks: BankLike[];
  persons: PersonLike[];
  cheques: ChequeLike[];
}): GeneratedClosingAndOpeningResult {
  const cutoffEnd = endOfDay(parseValidDate(params.cutoffDate, parseValidDate(params.fiscalYear.endDate)));
  const accountMap = buildAccountLookupMap(params.accounts);
  const audit = buildPreClosingAudit({
    fiscalYear: params.fiscalYear,
    fiscalYears: params.fiscalYears,
    cutoffDate: cutoffEnd,
    accounts: params.accounts,
    vouchers: params.vouchers,
    banks: params.banks,
    persons: params.persons,
    cheques: params.cheques,
  });

  const preCloseVouchers = getPreCloseVouchersForFiscalYear({
    fiscalYear: params.fiscalYear,
    fiscalYears: params.fiscalYears,
    vouchers: params.vouchers,
    cutoffDate: cutoffEnd,
  });

  const fyTitle = params.fiscalYear.title || `سال مالی ${toPersianDigitsStr(params.fiscalYear.code)}`;
  const cutoffJalaliLabel = formatJalali(cutoffEnd, 'yyyy/MM/dd');

  // --------------------------------------------------------------------------
  // 1. Temporary / Nominal Accounts Closing Voucher (سند بستن حساب‌های موقت)
  // --------------------------------------------------------------------------
  const tempLines: JournalLine[] = [];
  let sumNominalDebits = 0; // debits issued in closing_temp (closing credit-balance revenues)
  let sumNominalCredits = 0; // credits issued in closing_temp (closing debit-balance cogs/expenses)

  for (const row of audit.trialBalance) {
    if (!row.isNominal || row.netSigned === 0) continue;
    if (row.netSigned < 0) {
      // Credit balance (e.g., revenue 401/402) -> Debit to zero
      const amt = -row.netSigned;
      sumNominalDebits += amt;
      tempLines.push({
        accountCode: row.accountCode,
        accountName: row.accountName,
        debit: amt,
        credit: 0,
        description: `بستن مانده بستانکار ${row.accountName} - ${fyTitle}`,
      });
    } else {
      // Debit balance (e.g., COGS 501, Expenses 6xx, Sales Discount 403) -> Credit to zero
      const amt = row.netSigned;
      sumNominalCredits += amt;
      tempLines.push({
        accountCode: row.accountCode,
        accountName: row.accountName,
        debit: 0,
        credit: amt,
        description: `بستن مانده بدهکار ${row.accountName} - ${fyTitle}`,
      });
    }
  }

  // Net profit/loss transferred via 303 -> 302 (Retained Earnings)
  const netProfitTransfer = sumNominalDebits - sumNominalCredits; // > 0 profit, < 0 loss
  const acc303Name = accountMap.get('303')?.name || 'خلاصه سود و زیان (بستن موقت)';
  const acc302Name = accountMap.get('302')?.name || 'سود و زیان انباشته';

  if (tempLines.length > 0 && netProfitTransfer !== 0) {
    if (netProfitTransfer > 0) {
      // Close revenues & expenses into 303, then transfer 303 profit to 302
      tempLines.push({
        accountCode: '303',
        accountName: acc303Name,
        debit: 0,
        credit: netProfitTransfer,
        description: `انتقال سود خالص دوره به خلاصه سود و زیان - ${fyTitle}`,
      });
      tempLines.push({
        accountCode: '303',
        accountName: acc303Name,
        debit: netProfitTransfer,
        credit: 0,
        description: `بستن خلاصه سود و زیان به سود و زیان انباشته`,
      });
      tempLines.push({
        accountCode: '302',
        accountName: acc302Name,
        debit: 0,
        credit: netProfitTransfer,
        description: `انتقال سود خالص ${fyTitle} به سود و زیان انباشته`,
      });
    } else {
      const lossAmt = Math.abs(netProfitTransfer);
      tempLines.push({
        accountCode: '303',
        accountName: acc303Name,
        debit: lossAmt,
        credit: 0,
        description: `انتقال زیان خالص دوره به خلاصه سود و زیان - ${fyTitle}`,
      });
      tempLines.push({
        accountCode: '303',
        accountName: acc303Name,
        debit: 0,
        credit: lossAmt,
        description: `بستن خلاصه سود و زیان به سود و زیان انباشته`,
      });
      tempLines.push({
        accountCode: '302',
        accountName: acc302Name,
        debit: lossAmt,
        credit: 0,
        description: `انتقال زیان خالص ${fyTitle} به سود و زیان انباشته`,
      });
    }
  }

  const tempClosingDate = new Date(cutoffEnd.getTime() - 2000); // 23:59:57.999
  const closingTempVoucher =
    tempLines.length > 0
      ? {
          date: tempClosingDate,
          description: `سند بستن حساب‌های موقت (درآمد، بهای تمام شده و هزینه) و انتقال به سود و زیان انباشته — ${fyTitle} تا تاریخ ${cutoffJalaliLabel}`,
          type: 'closing_temp' as const,
          lines: tempLines,
          totalAmount: tempLines.reduce((s, l) => s + (Number(l.debit) || 0), 0),
        }
      : null;

  // --------------------------------------------------------------------------
  // 2. Permanent Accounts Closing Voucher (سند اختتامیه)
  //    & Next Year Opening Voucher (سند افتتاحیه)
  // --------------------------------------------------------------------------
  const postTempVouchers: VoucherLike[] = closingTempVoucher
    ? [
        ...preCloseVouchers,
        {
          voucherNumber: 0,
          date: closingTempVoucher.date,
          description: closingTempVoucher.description,
          type: closingTempVoucher.type,
          lines: closingTempVoucher.lines,
          totalAmount: closingTempVoucher.totalAmount,
        },
      ]
    : preCloseVouchers;

  const permanentBucketsByCode = aggregatePermanentSubLedgers({
    vouchers: postTempVouchers,
    accountMap,
    banks: params.banks,
    persons: params.persons,
  });

  const sortedPermCodes = Array.from(permanentBucketsByCode.keys()).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true })
  );

  const closingFinalLines: JournalLine[] = [];
  const openingLines: JournalLine[] = [];

  for (const code of sortedPermCodes) {
    const buckets = permanentBucketsByCode.get(code) || [];
    for (const bucket of buckets) {
      if (bucket.netSigned === 0) continue;
      const entityLabel = bucket.bankName || bucket.personName;
      const suffix = entityLabel ? ` (${entityLabel})` : '';

      if (bucket.netSigned > 0) {
        // Debit balance (Asset or debit-equity) -> Closing Final CREDITS it; Opening DEBITS it.
        const amt = bucket.netSigned;
        closingFinalLines.push({
          accountCode: bucket.accountCode,
          accountName: bucket.accountName,
          personId: bucket.personId,
          personName: bucket.personName,
          bankId: bucket.bankId,
          bankName: bucket.bankName,
          debit: 0,
          credit: amt,
          description: `بستن مانده اختتامیه ${bucket.accountName}${suffix}`,
        });
        openingLines.push({
          accountCode: bucket.accountCode,
          accountName: bucket.accountName,
          personId: bucket.personId,
          personName: bucket.personName,
          bankId: bucket.bankId,
          bankName: bucket.bankName,
          debit: amt,
          credit: 0,
          description: `مانده افتتاحیه انتقالی از ${fyTitle}${suffix}`,
        });
      } else {
        // Credit balance (Liability or Equity) -> Closing Final DEBITS it; Opening CREDITS it.
        const amt = -bucket.netSigned;
        closingFinalLines.push({
          accountCode: bucket.accountCode,
          accountName: bucket.accountName,
          personId: bucket.personId,
          personName: bucket.personName,
          bankId: bucket.bankId,
          bankName: bucket.bankName,
          debit: amt,
          credit: 0,
          description: `بستن مانده اختتامیه ${bucket.accountName}${suffix}`,
        });
        openingLines.push({
          accountCode: bucket.accountCode,
          accountName: bucket.accountName,
          personId: bucket.personId,
          personName: bucket.personName,
          bankId: bucket.bankId,
          bankName: bucket.bankName,
          debit: 0,
          credit: amt,
          description: `مانده افتتاحیه انتقالی از ${fyTitle}${suffix}`,
        });
      }
    }
  }

  // Safety check: if historical unbalanced legacy vouchers left a residual diff, settle via 399
  if (closingFinalLines.length > 0) {
    const cfDr = closingFinalLines.reduce((s, l) => s + l.debit, 0);
    const cfCr = closingFinalLines.reduce((s, l) => s + l.credit, 0);
    const diff = cfCr - cfDr;
    if (diff !== 0) {
      const acc399Name = accountMap.get('399')?.name || 'تراز افتتاحیه و اختتامیه';
      closingFinalLines.push({
        accountCode: '399',
        accountName: acc399Name,
        debit: diff > 0 ? diff : 0,
        credit: diff < 0 ? -diff : 0,
        description: 'تعدیل تراز اختتامیه اسناد سنواتی',
      });
      openingLines.push({
        accountCode: '399',
        accountName: acc399Name,
        debit: diff < 0 ? -diff : 0,
        credit: diff > 0 ? diff : 0,
        description: 'تعدیل تراز افتتاحیه سنواتی',
      });
    }
  }

  const nextSuggestion = getNextFiscalYearSuggestions(cutoffEnd, params.fiscalYears);
  const nextDraft = {
    code: (params.nextFiscalYear?.code || nextSuggestion.code).trim(),
    title: (params.nextFiscalYear?.title || nextSuggestion.title).trim(),
    startDate: startOfDay(
      parseValidDate(params.nextFiscalYear?.startDate, nextSuggestion.startDate)
    ),
    endDate: endOfDay(parseValidDate(params.nextFiscalYear?.endDate, nextSuggestion.endDate)),
  };

  const finalClosingDate = new Date(cutoffEnd.getTime()); // 23:59:59.999
  const openingDate = new Date(nextDraft.startDate.getTime() + 1000); // 00:00:01 of new fiscal year

  const closingFinalVoucher =
    closingFinalLines.length > 0
      ? {
          date: finalClosingDate,
          description: `سند اختتامیه ${fyTitle} — بستن تمامی حساب‌های دائمی (دارایی‌ها، بدهی‌ها و سرمایه) تا پایان ${cutoffJalaliLabel}`,
          type: 'closing_final' as const,
          lines: closingFinalLines,
          totalAmount: closingFinalLines.reduce((s, l) => s + (Number(l.debit) || 0), 0),
        }
      : null;

  const openingVoucher =
    openingLines.length > 0
      ? {
          date: openingDate,
          description: `سند افتتاحیه ${nextDraft.title} — انتقال دقیق مانده حساب‌های دائمی و تراز از ${fyTitle}`,
          type: 'opening' as const,
          lines: openingLines,
          totalAmount: openingLines.reduce((s, l) => s + (Number(l.debit) || 0), 0),
        }
      : null;

  return {
    audit,
    closingTempVoucher,
    closingFinalVoucher,
    openingVoucher,
    nextFiscalYearDraft: nextDraft,
  };
}
