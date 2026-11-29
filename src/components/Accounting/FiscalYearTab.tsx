import React, { useMemo, useState, useEffect } from 'react';
import {
  Account,
  BankAccount,
  Cheque,
  JournalVoucher,
  Person,
  autoBalanceAllUnbalancedVouchers,
  closeFiscalYearAndOpenNext,
  ensureDefaultFiscalYear,
  ensureFiscalSystemAccounts,
} from '../../lib/db';
import {
  FiscalYear,
  buildFiscalClosingAndOpeningEntries,
  getNextFiscalYearSuggestions,
  isFiscalYearClosed,
  parseValidDate,
  toPersianDigitsStr,
} from '../../lib/fiscalYearEngine';
import { useFiscalYear } from '../../lib/useFiscalYear';
import {
  exportCompressedArchiveBackup,
  exportDB,
  formatCurrency,
  formatNumber,
} from '../../lib/utils';
import { pushToCentralServer } from '../../lib/networkSync';
import { format } from 'date-fns-jalali';
import DatePicker from 'react-multi-date-picker';
import persian from 'react-date-object/calendars/persian';
import persian_fa from 'react-date-object/locales/persian_fa';
import DateObject from 'react-date-object';
import {
  CalendarRange,
  Lock,
  LockOpen,
  CheckCircle2,
  AlertTriangle,
  ArrowLeftRight,
  ChevronDown,
  ChevronUp,
  FileCheck2,
  ShieldAlert,
  Download,
  Sparkles,
} from 'lucide-react';

interface Props {
  accounts: Account[];
  vouchers: JournalVoucher[];
  banks: BankAccount[];
  persons: Person[];
  cheques: Cheque[];
}

export default function FiscalYearTab({
  accounts,
  vouchers,
  banks,
  persons,
  cheques,
}: Props) {
  const {
    fiscalYears,
    activeOpenYear,
    selectedFiscalYear,
    setSelectedFiscalYearId,
  } = useFiscalYear();

  const targetOpenYear: FiscalYear | undefined = useMemo(() => {
    if (selectedFiscalYear && !isFiscalYearClosed(selectedFiscalYear)) {
      return selectedFiscalYear;
    }
    return activeOpenYear;
  }, [selectedFiscalYear, activeOpenYear]);

  const [cutoffDate, setCutoffDate] = useState<Date>(() =>
    targetOpenYear ? parseValidDate(targetOpenYear.endDate) : new Date()
  );
  const [nextTitle, setNextTitle] = useState<string>('');
  const [nextEndDate, setNextEndDate] = useState<Date>(() => new Date());
  const [closingNotes, setClosingNotes] = useState<string>('');
  const [downloadSafetyBackup, setDownloadSafetyBackup] = useState<boolean>(true);
  const [showPreviewEntries, setShowPreviewEntries] = useState<boolean>(false);
  const [showConfirmModal, setShowConfirmModal] = useState<boolean>(false);
  const [isClosing, setIsClosing] = useState<boolean>(false);
  const [isFixingUnbalanced, setIsFixingUnbalanced] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  const handleAutoBalance = async () => {
    setIsFixingUnbalanced(true);
    setFeedback(null);
    try {
      const res = await autoBalanceAllUnbalancedVouchers();
      await pushToCentralServer(false);
      setFeedback({
        type: 'success',
        text: `${res.fixedCount} سند ناتراز با موفقیت اصلاح و تراز گردیدند.`,
      });
      setTimeout(() => window.location.reload(), 1500);
    } catch (err: any) {
      setFeedback({
        type: 'error',
        text: err?.message || 'خطا در اصلاح خودکار اسناد ناتراز.',
      });
    } finally {
      setIsFixingUnbalanced(false);
    }
  };

  // Sync cutoffDate & next-year suggestions whenever targetOpenYear or fiscalYears change
  useEffect(() => {
    if (!targetOpenYear) return;
    const defaultCutoff = parseValidDate(targetOpenYear.endDate, new Date());
    setCutoffDate(defaultCutoff);
    const suggestion = getNextFiscalYearSuggestions(defaultCutoff, fiscalYears);
    setNextTitle(suggestion.title);
    setNextEndDate(suggestion.endDate);
  }, [targetOpenYear?.id, fiscalYears.length]);

  const nextSuggestion = useMemo(
    () => getNextFiscalYearSuggestions(cutoffDate, fiscalYears),
    [cutoffDate, fiscalYears]
  );

  const handleCutoffChange = (dateObj: any) => {
    const d: Date = dateObj && typeof dateObj.toDate === 'function' ? dateObj.toDate() : new Date();
    setCutoffDate(d);
    const sug = getNextFiscalYearSuggestions(d, fiscalYears);
    setNextTitle(sug.title);
    setNextEndDate(sug.endDate);
  };

  const previewResult = useMemo(() => {
    if (!targetOpenYear) return null;
    return buildFiscalClosingAndOpeningEntries({
      fiscalYear: targetOpenYear,
      fiscalYears,
      cutoffDate,
      nextFiscalYear: {
        code: nextSuggestion.code,
        title: nextTitle.trim() || nextSuggestion.title,
        startDate: nextSuggestion.startDate,
        endDate: nextEndDate,
      },
      accounts,
      vouchers,
      banks,
      persons,
      cheques,
    });
  }, [
    targetOpenYear,
    fiscalYears,
    cutoffDate,
    nextSuggestion,
    nextTitle,
    nextEndDate,
    accounts,
    vouchers,
    banks,
    persons,
    cheques,
  ]);

  const canCloseYear = Boolean(
    targetOpenYear &&
      previewResult &&
      previewResult.audit.unbalancedVouchers.length === 0 &&
      previewResult.audit.isBalanceSheetMatched &&
      parseValidDate(cutoffDate).getTime() >= parseValidDate(targetOpenYear.startDate).getTime()
  );

  const triggerDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  const handleExecuteClosing = async () => {
    if (!targetOpenYear || !targetOpenYear.id || !canCloseYear) return;
    setIsClosing(true);
    setFeedback(null);

    try {
      await ensureFiscalSystemAccounts();
      await ensureDefaultFiscalYear();

      if (downloadSafetyBackup) {
        const stamp = format(new Date(), 'yyyy-MM-dd_HH-mm');
        try {
          const res = await exportCompressedArchiveBackup();
          triggerDownload(res.blob, `arka-pre-close-fy${targetOpenYear.code}-${stamp}.arkabak`);
        } catch {
          const jsonStr = await exportDB(true, false);
          triggerDownload(
            new Blob([jsonStr], { type: 'application/json;charset=utf-8' }),
            `arka-pre-close-fy${targetOpenYear.code}-${stamp}.json`
          );
        }
      }

      const res = await closeFiscalYearAndOpenNext({
        fiscalYearId: targetOpenYear.id,
        cutoffDate,
        nextFiscalYear: {
          code: nextSuggestion.code,
          title: nextTitle.trim() || nextSuggestion.title,
          startDate: nextSuggestion.startDate,
          endDate: nextEndDate,
        },
        notes: closingNotes.trim() || undefined,
      });

      await pushToCentralServer(false);
      if (res.openedYear.id) {
        setSelectedFiscalYearId(res.openedYear.id);
      }

      setShowConfirmModal(false);
      setClosingNotes('');
      setFeedback({
        type: 'success',
        text: `«${res.closedYear.title}» با موفقیت بسته و قفل شد (${
          res.closingTempVoucherNumber ? `سند بستن موقت #${res.closingTempVoucherNumber}، ` : ''
        }${
          res.closingFinalVoucherNumber ? `سند اختتامیه #${res.closingFinalVoucherNumber}، ` : ''
        }${
          res.openingVoucherNumber
            ? `سند افتتاحیه #${res.openingVoucherNumber} در ${res.openedYear.title}`
            : `ایجاد ${res.openedYear.title}`
        }).`,
      });
    } catch (err: any) {
      setShowConfirmModal(false);
      setFeedback({
        type: 'error',
        text: err?.message || 'خطا در بستن سال مالی و انتقال مانده‌ها.',
      });
    } finally {
      setIsClosing(false);
    }
  };

  return (
    <div className="space-y-6">
      {feedback && (
        <div
          className={`p-3.5 rounded-xl border text-xs font-bold flex items-center gap-2 ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-rose-50 border-rose-200 text-rose-900'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 size={16} className="shrink-0 text-emerald-600" />
          ) : (
            <AlertTriangle size={16} className="shrink-0 text-rose-600" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* 1. Fiscal Years List & Switcher */}
      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-2xs">
        <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-2">
          <div>
            <h2 className="text-sm sm:text-base font-extrabold text-slate-900 flex items-center gap-2">
              <CalendarRange size={18} className="text-blue-600" />
              <span>دوره‌ها و سال‌های مالی سیستم ({toPersianDigitsStr(fiscalYears.length)} دوره)</span>
            </h2>
            <p className="text-[11px] text-slate-500 mt-0.5">
              امکان جابه‌جایی بین سال‌های مالی بدون تغییر داده‌های زنده؛ سال‌های بسته‌شده به صورت کامل قفل و فقط-خواندنی هستند.
            </p>
          </div>
        </div>

        {/* Desktop Table */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-right text-xs">
            <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
              <tr>
                <th className="py-3 px-4">عنوان سال مالی</th>
                <th className="py-3 px-4">بازه تاریخ (شمسی)</th>
                <th className="py-3 px-4">وضعیت</th>
                <th className="py-3 px-4">اسناد بستن و افتتاحیه</th>
                <th className="py-3 px-4">سود (زیان) خالص</th>
                <th className="py-3 px-4 text-center">انتخاب نمایش</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {fiscalYears.map((fy) => {
                const closed = isFiscalYearClosed(fy);
                const isSelected = selectedFiscalYear?.id === fy.id;
                return (
                  <tr
                    key={fy.id}
                    className={isSelected ? 'bg-blue-50/50' : 'hover:bg-slate-50'}
                  >
                    <td className="py-3 px-4">
                      <div className="font-extrabold text-slate-900">{fy.title}</div>
                      <div className="text-[10px] font-mono text-slate-500">کد: {fy.code}</div>
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-700" dir="ltr">
                      {format(parseValidDate(fy.startDate), 'yyyy/MM/dd')} —{' '}
                      {format(parseValidDate(fy.closingCutoffDate || fy.endDate), 'yyyy/MM/dd')}
                    </td>
                    <td className="py-3 px-4">
                      {closed ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-300 text-slate-700 font-bold text-[11px]">
                          <Lock size={12} />
                          <span>بسته و قفل</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 font-bold text-[11px]">
                          <LockOpen size={12} />
                          <span>باز (سال جاری)</span>
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-600">
                      <div className="flex flex-wrap gap-1.5">
                        {fy.openingVoucherNumber && (
                          <span className="px-2 py-0.5 rounded bg-teal-50 border border-teal-200 text-teal-800 font-bold">
                            افتتاحیه #{fy.openingVoucherNumber}
                          </span>
                        )}
                        {fy.closingTempVoucherNumber && (
                          <span className="px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 font-bold">
                            موقت #{fy.closingTempVoucherNumber}
                          </span>
                        )}
                        {fy.closingFinalVoucherNumber && (
                          <span className="px-2 py-0.5 rounded bg-slate-100 border border-slate-300 text-slate-800 font-bold">
                            اختتامیه #{fy.closingFinalVoucherNumber}
                          </span>
                        )}
                        {!fy.openingVoucherNumber &&
                          !fy.closingTempVoucherNumber &&
                          !fy.closingFinalVoucherNumber && <span>-</span>}
                      </div>
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums font-bold">
                      {fy.closingSummary ? (
                        <span
                          className={
                            fy.closingSummary.netProfit >= 0
                              ? 'text-emerald-700'
                              : 'text-rose-700'
                          }
                        >
                          {formatCurrency(fy.closingSummary.netProfit)}
                        </span>
                      ) : (
                        <span className="text-slate-400">در حال عملیات</span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-center">
                      {isSelected ? (
                        <span className="px-3 py-1.5 rounded-xl bg-blue-600 text-white font-bold text-[11px] inline-flex items-center gap-1">
                          <CheckCircle2 size={13} />
                          <span>در حال مشاهده</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => fy.id && setSelectedFiscalYearId(fy.id)}
                          className="min-h-[36px] px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-blue-50 text-slate-800 hover:text-blue-700 border border-slate-200 font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer transition"
                        >
                          <ArrowLeftRight size={13} />
                          <span>سوییچ به این سال</span>
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Mobile Cards */}
        <div className="md:hidden divide-y divide-slate-100">
          {fiscalYears.map((fy) => {
            const closed = isFiscalYearClosed(fy);
            const isSelected = selectedFiscalYear?.id === fy.id;
            return (
              <div key={fy.id} className={`p-3.5 space-y-2.5 ${isSelected ? 'bg-blue-50/40' : ''}`}>
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-extrabold text-sm text-slate-900">{fy.title}</div>
                    <div className="text-[11px] font-mono text-slate-500 mt-0.5" dir="ltr">
                      {format(parseValidDate(fy.startDate), 'yyyy/MM/dd')} —{' '}
                      {format(parseValidDate(fy.closingCutoffDate || fy.endDate), 'yyyy/MM/dd')}
                    </div>
                  </div>
                  {closed ? (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-300 text-slate-700 font-bold text-[11px]">
                      <Lock size={12} />
                      <span>بسته و قفل</span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 font-bold text-[11px]">
                      <LockOpen size={12} />
                      <span>باز (جاری)</span>
                    </span>
                  )}
                </div>

                {fy.closingSummary && (
                  <div className="grid grid-cols-2 gap-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200 text-[11px]">
                    <div>
                      <span className="text-slate-500 block">سود/زیان خالص:</span>
                      <span
                        className={`font-mono tabular-nums font-black ${
                          fy.closingSummary.netProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {formatCurrency(fy.closingSummary.netProfit)}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">جمع دارایی‌ها:</span>
                      <span className="font-mono tabular-nums font-black text-slate-900">
                        {formatCurrency(fy.closingSummary.totalAssets)}
                      </span>
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  disabled={isSelected}
                  onClick={() => fy.id && setSelectedFiscalYearId(fy.id)}
                  className={`w-full min-h-[44px] rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition ${
                    isSelected
                      ? 'bg-blue-600 text-white'
                      : 'bg-slate-100 hover:bg-blue-50 text-slate-800 border border-slate-200 cursor-pointer'
                  }`}
                >
                  {isSelected ? (
                    <>
                      <CheckCircle2 size={15} />
                      <span>سال مالی انتخاب‌شده فعلی</span>
                    </>
                  ) : (
                    <>
                      <ArrowLeftRight size={15} />
                      <span>مشاهده و سوییچ به {fy.title}</span>
                    </>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* 2. Closing Fiscal Year & Opening Next Year Panel */}
      {targetOpenYear && previewResult && (
        <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-2xs">
          <div className="p-4 sm:p-5 bg-slate-900 text-white flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
            <div>
              <h3 className="text-sm sm:text-base font-extrabold flex items-center gap-2">
                <FileCheck2 size={18} className="text-amber-400" />
                <span>بستن اصولی «{targetOpenYear.title}» و انتقال تراز به سال جدید</span>
              </h3>
              <p className="text-[11px] text-slate-300 mt-1 leading-relaxed">
                بستن حساب‌های موقت (۴۰۰/۵۰۰/۶۰۰) به سود و زیان انباشته (۳۰۲)، صدور سند اختتامیه، ایجاد سال مالی بعد و صدور سند افتتاحیه همراه با ریز مانده بانک‌ها و اشخاص.
              </p>
            </div>
          </div>

          <div className="p-4 sm:p-6 space-y-5">
            {/* Cutoff Date & Next Fiscal Year Configuration */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 p-4 rounded-2xl bg-slate-50 border border-slate-200 text-xs">
              <div>
                <label className="block font-extrabold text-slate-800 mb-1.5">
                  تاریخ پایان / بستن حساب‌ها (شمسی):
                </label>
                <DatePicker
                  calendar={persian}
                  locale={persian_fa}
                  value={new DateObject({ date: cutoffDate, calendar: persian })}
                  onChange={handleCutoffChange}
                  inputClass="w-full min-h-[44px] px-3 py-2 bg-white border border-slate-300 rounded-xl font-mono font-bold text-center text-slate-900 focus:ring-2 focus:ring-blue-500"
                />
                <span className="block text-[10px] text-slate-500 mt-1">
                  تمام اسناد تا پایان این تاریخ در {targetOpenYear.title} بسته می‌شوند.
                </span>
              </div>

              <div>
                <label className="block font-extrabold text-slate-800 mb-1.5">
                  عنوان سال مالی جدید:
                </label>
                <input
                  type="text"
                  value={nextTitle}
                  onChange={(e) => setNextTitle(e.target.value)}
                  className="w-full min-h-[44px] px-3 py-2 bg-white border border-slate-300 rounded-xl font-bold text-slate-900"
                />
                <span className="block text-[10px] text-slate-500 mt-1">
                  شروع سال جدید:{' '}
                  <strong className="font-mono">
                    {format(nextSuggestion.startDate, 'yyyy/MM/dd')}
                  </strong>
                </span>
              </div>

              <div>
                <label className="block font-extrabold text-slate-800 mb-1.5">
                  تاریخ پایان سال مالی جدید (شمسی):
                </label>
                <DatePicker
                  calendar={persian}
                  locale={persian_fa}
                  value={new DateObject({ date: nextEndDate, calendar: persian })}
                  onChange={(d: any) => {
                    if (d && typeof d.toDate === 'function') setNextEndDate(d.toDate());
                  }}
                  inputClass="w-full min-h-[44px] px-3 py-2 bg-white border border-slate-300 rounded-xl font-mono font-bold text-center text-slate-900 focus:ring-2 focus:ring-blue-500"
                />
                <span className="block text-[10px] text-slate-500 mt-1">
                  کد دوره جدید: <strong className="font-mono">{nextSuggestion.code}</strong>
                </span>
              </div>
            </div>

            {/* Pre-Closing Audit KPIs */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                <span className="text-[11px] font-bold text-slate-500 block">
                  سود (زیان) خالص دوره انتقالی به ۳۰۲
                </span>
                <span
                  className={`text-base font-black font-mono tabular-nums mt-1 block ${
                    previewResult.audit.pnl.netProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                  }`}
                >
                  {formatCurrency(previewResult.audit.pnl.netProfit)}
                </span>
                <span className="text-[10px] text-slate-500">
                  تعداد اسناد مشمول: {formatNumber(previewResult.audit.voucherCount)} سند
                </span>
              </div>

              <div className="p-3.5 rounded-xl bg-blue-50/70 border border-blue-200">
                <span className="text-[11px] font-bold text-blue-900 block">
                  جمع دارایی‌ها (گروه ۱۰۰)
                </span>
                <span className="text-base font-black font-mono tabular-nums text-blue-950 mt-1 block">
                  {formatCurrency(previewResult.audit.totalAssets)}
                </span>
                <span className="text-[10px] text-blue-800">
                  شامل {formatNumber(previewResult.audit.bankCarryForwardCount)} حساب بانکی انتقالی
                </span>
              </div>

              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                <span className="text-[11px] font-bold text-slate-600 block">
                  بدهی‌ها + سرمایه پس از بستن
                </span>
                <span className="text-base font-black font-mono tabular-nums text-slate-900 mt-1 block">
                  {formatCurrency(
                    previewResult.audit.totalLiabilities + previewResult.audit.totalEquityAfterClose
                  )}
                </span>
                <span className="text-[10px] text-slate-500">
                  شامل {formatNumber(previewResult.audit.personCarryForwardCount)} شخص تفصیلی انتقالی
                </span>
              </div>

              <div
                className={`p-3.5 rounded-xl border ${
                  previewResult.audit.isBalanceSheetMatched
                    ? 'bg-emerald-50 border-emerald-200'
                    : 'bg-rose-50 border-rose-300'
                }`}
              >
                <span className="text-[11px] font-bold text-slate-700 block">
                  وضعیت تراز حسابرسی قبل از بستن
                </span>
                <span
                  className={`text-sm font-black mt-1 block ${
                    previewResult.audit.isBalanceSheetMatched
                      ? 'text-emerald-800'
                      : 'text-rose-800'
                  }`}
                >
                  {previewResult.audit.isBalanceSheetMatched
                    ? '✅ تراز کامل (آماده بستن)'
                    : `❌ عدم تراز (${formatCurrency(Math.abs(previewResult.audit.balanceSheetDiff))})`}
                </span>
                <span className="text-[10px] text-slate-600 font-mono">
                  جمع بدهکار: {formatCurrency(previewResult.audit.totalTrialDebits)}
                </span>
              </div>
            </div>

            {/* Warnings & Blockers */}
            {previewResult.audit.unbalancedVouchers.length > 0 && (
              <div className="p-4 rounded-xl bg-rose-50 border-2 border-rose-300 text-rose-900 text-xs space-y-2.5">
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-2">
                  <div className="font-extrabold flex items-center gap-1.5">
                    <ShieldAlert size={16} />
                    <span>
                      امکان بستن سال مالی وجود ندارد: {previewResult.audit.unbalancedVouchers.length} سند ناتراز یافت شد
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={isFixingUnbalanced}
                    onClick={handleAutoBalance}
                    className="min-h-[36px] px-3.5 py-1.5 bg-rose-600 hover:bg-rose-700 disabled:bg-slate-300 text-white rounded-xl font-black text-xs inline-flex items-center gap-1.5 shadow-xs cursor-pointer transition"
                  >
                    <Sparkles size={14} />
                    <span>{isFixingUnbalanced ? 'در حال اصلاح و تراز...' : '🔧 اصلاح خودکار و تراز کردن تمام اسناد ناتراز'}</span>
                  </button>
                </div>
                <ul className="list-disc pr-5 space-y-0.5 text-[11px]">
                  {previewResult.audit.unbalancedVouchers.slice(0, 5).map((u) => (
                    <li key={u.voucherNumber}>
                      سند #{u.voucherNumber} ({u.description}) — اختلاف: {formatCurrency(u.difference)}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {previewResult.audit.pendingChequesCount > 0 && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-center gap-2">
                <AlertTriangle size={16} className="shrink-0 text-amber-600" />
                <span>
                  توجه: <strong>{formatNumber(previewResult.audit.pendingChequesCount)} فقره چک در جریان</strong> به مبلغ{' '}
                  <strong className="font-mono">{formatCurrency(previewResult.audit.pendingChequesAmount)}</strong> وجود دارد که پس از بستن سال نیز در سال جدید قابل وصول و پاس شدن هستند.
                </span>
              </div>
            )}

            {/* Notes & Safety Backup Option */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-center text-xs">
              <div>
                <label className="block font-bold text-slate-700 mb-1">یادداشت بستن سال مالی (اختیاری):</label>
                <input
                  type="text"
                  placeholder="مثلاً تایید شده توسط مدیریت و حسابدار پس از انبارگردانی پایان سال..."
                  value={closingNotes}
                  onChange={(e) => setClosingNotes(e.target.value)}
                  className="w-full min-h-[44px] px-3 py-2 border border-slate-300 rounded-xl"
                />
              </div>
              <label className="flex items-center gap-2.5 p-3 rounded-xl bg-blue-50/70 border border-blue-200 cursor-pointer font-bold text-blue-950 min-h-[44px]">
                <input
                  type="checkbox"
                  checked={downloadSafetyBackup}
                  onChange={(e) => setDownloadSafetyBackup(e.target.checked)}
                  className="w-4 h-4 rounded text-blue-600"
                />
                <Download size={16} className="text-blue-700 shrink-0" />
                <span>دانلود خودکار فایل بکاپ پشتیبان قبل از بستن قطعی سال مالی</span>
              </label>
            </div>

            {/* Expandable Preview of Generated Vouchers */}
            <div className="border border-slate-200 rounded-2xl overflow-hidden">
              <button
                type="button"
                onClick={() => setShowPreviewEntries((v) => !v)}
                className="w-full p-3.5 bg-slate-50 hover:bg-slate-100 flex items-center justify-between text-xs font-extrabold text-slate-800 cursor-pointer"
              >
                <span className="flex items-center gap-2">
                  <Sparkles size={15} className="text-blue-600" />
                  <span>پیش‌نمایش اسناد بستن حساب‌های موقت، اختتامیه و افتتاحیه سال جدید</span>
                </span>
                {showPreviewEntries ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </button>

              {showPreviewEntries && (
                <div className="p-4 space-y-4 bg-white border-t border-slate-200 text-xs">
                  {[
                    { title: '۱. سند بستن حساب‌های موقت (درآمد، بهای تمام شده و هزینه ← ۳۰۲)', v: previewResult.closingTempVoucher },
                    { title: '۲. سند اختتامیه (بستن حساب‌های دائمی در پایان سال جاری)', v: previewResult.closingFinalVoucher },
                    { title: '۳. سند افتتاحیه (انتقال مانده حساب‌های دائمی و تراز به سال مالی جدید)', v: previewResult.openingVoucher },
                  ].map((blk, bIdx) => (
                    <div key={bIdx} className="border border-slate-200 rounded-xl overflow-hidden">
                      <div className="p-2.5 bg-slate-100 font-extrabold text-slate-900 flex justify-between items-center">
                        <span>{blk.title}</span>
                        {blk.v && (
                          <span className="font-mono text-blue-800">
                            جمع تراز: {formatCurrency(blk.v.totalAmount)}
                          </span>
                        )}
                      </div>
                      {!blk.v || blk.v.lines.length === 0 ? (
                        <div className="p-3 text-slate-400">ردیفی برای صدور این سند وجود ندارد.</div>
                      ) : (
                        <div className="overflow-x-auto max-h-60 overflow-y-auto">
                          <table className="w-full text-right text-[11px]">
                            <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                              <tr>
                                <th className="py-1.5 px-3">کد و سرفصل</th>
                                <th className="py-1.5 px-3">تفصیلی / بانک</th>
                                <th className="py-1.5 px-3">بدهکار</th>
                                <th className="py-1.5 px-3">بستانکار</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {blk.v.lines.map((l, lIdx) => (
                                <tr key={lIdx}>
                                  <td className="py-1.5 px-3 font-bold text-slate-800">
                                    {l.accountCode} - {l.accountName}
                                  </td>
                                  <td className="py-1.5 px-3 text-slate-600">
                                    {l.bankName || l.personName || '-'}
                                  </td>
                                  <td className="py-1.5 px-3 font-mono text-blue-700 font-bold">
                                    {l.debit > 0 ? formatCurrency(l.debit) : '-'}
                                  </td>
                                  <td className="py-1.5 px-3 font-mono text-rose-700 font-bold">
                                    {l.credit > 0 ? formatCurrency(l.credit) : '-'}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Close Action */}
            <div className="flex justify-end pt-2">
              <button
                type="button"
                disabled={!canCloseYear || isClosing}
                onClick={() => setShowConfirmModal(true)}
                className="min-h-[48px] px-6 py-3 bg-rose-600 hover:bg-rose-700 disabled:bg-slate-300 text-white rounded-xl font-extrabold text-xs sm:text-sm flex items-center gap-2 shadow-sm cursor-pointer transition"
              >
                <Lock size={17} />
                <span>بستن قطعی {targetOpenYear.title} و صدور سند افتتاحیه سال بعد</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal */}
      {showConfirmModal && targetOpenYear && previewResult && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4"
          dir="rtl"
        >
          <div className="bg-white rounded-2xl max-w-md w-full p-5 sm:p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-start gap-3 text-rose-800">
              <ShieldAlert size={24} className="shrink-0 mt-0.5 text-rose-600" />
              <div>
                <h4 className="font-black text-sm text-slate-900">
                  تأیید نهایی بستن و قفل کردن {targetOpenYear.title}
                </h4>
                <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                  پس از تأیید، اسناد بستن حساب‌های موقت، اختتامیه و افتتاحیه به صورت خودکار صادر شده و{' '}
                  <strong className="text-rose-700">
                    هیچ فاکتور، سند، هزینه یا ویرایشی در {targetOpenYear.title} دیگر مجاز نخواهد بود.
                  </strong>
                </p>
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-1">
              <div className="flex justify-between">
                <span className="text-slate-600">تاریخ بستن (Cutoff):</span>
                <span className="font-mono font-bold">{format(cutoffDate, 'yyyy/MM/dd')}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-600">سال مالی جدید:</span>
                <span className="font-bold text-emerald-700">
                  {nextTitle.trim() || nextSuggestion.title}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-600">سود/زیان انتقالی به انباشته:</span>
                <span className="font-mono font-black">
                  {formatCurrency(previewResult.audit.pnl.netProfit)}
                </span>
              </div>
            </div>

            <div className="flex gap-2 justify-end pt-1">
              <button
                type="button"
                disabled={isClosing}
                onClick={() => setShowConfirmModal(false)}
                className="min-h-[44px] px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-xl font-bold text-xs cursor-pointer"
              >
                انصراف
              </button>
              <button
                type="button"
                disabled={isClosing}
                onClick={handleExecuteClosing}
                className="min-h-[44px] px-5 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl font-extrabold text-xs flex items-center gap-1.5 cursor-pointer"
              >
                <Lock size={15} />
                <span>{isClosing ? 'در حال بستن سال مالی...' : 'تأیید قطعی و بستن سال مالی'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
