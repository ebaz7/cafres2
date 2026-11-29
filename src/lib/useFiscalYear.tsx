import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  db,
  ensureDefaultFiscalYear,
  ensureFiscalSystemAccounts,
} from './db';
import {
  FiscalYear,
  findClosedFiscalYearForDate,
  isFiscalYearClosed,
  resolveRecordFiscalYear,
  sortFiscalYearsChronologically,
} from './fiscalYearEngine';

const SELECTED_FISCAL_YEAR_STORAGE_KEY = 'arka_selected_fiscal_year_id';

interface FiscalYearContextValue {
  fiscalYears: FiscalYear[];
  activeOpenYear: FiscalYear | undefined;
  selectedFiscalYear: FiscalYear | undefined;
  selectedFiscalYearId: number | undefined;
  setSelectedFiscalYearId: (id: number) => void;
  isViewingClosedYear: boolean;
  filterBySelectedYear: <T>(
    items: T[],
    getDate: (item: T) => Date | string | undefined | null,
    getFiscalYearId?: (item: T) => number | undefined | null
  ) => T[];
  isDateInClosedYear: (
    dateVal: Date | string | undefined | null,
    explicitFiscalYearId?: number | null
  ) => FiscalYear | undefined;
}

const FiscalYearContext = createContext<FiscalYearContextValue | null>(null);

export function FiscalYearProvider({ children }: { children: React.ReactNode }) {
  const rawFiscalYears = useLiveQuery(() => db.fiscalYears.toArray());

  const [storedSelectedId, setStoredSelectedId] = useState<number | undefined>(() => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const val = window.localStorage.getItem(SELECTED_FISCAL_YEAR_STORAGE_KEY);
        const num = val ? Number(val) : NaN;
        return Number.isFinite(num) && num > 0 ? num : undefined;
      }
    } catch {
      // ignore storage errors
    }
    return undefined;
  });

  useEffect(() => {
    if (rawFiscalYears && rawFiscalYears.length === 0) {
      ensureFiscalSystemAccounts()
        .then(() => ensureDefaultFiscalYear())
        .catch(() => {});
    }
  }, [rawFiscalYears]);

  const fiscalYears = useMemo(
    () => sortFiscalYearsChronologically(rawFiscalYears || []),
    [rawFiscalYears]
  );

  const activeOpenYear = useMemo(
    () => fiscalYears.find((f) => !isFiscalYearClosed(f)) || fiscalYears[fiscalYears.length - 1],
    [fiscalYears]
  );

  const selectedFiscalYear = useMemo(() => {
    if (fiscalYears.length === 0) return undefined;
    if (storedSelectedId !== undefined) {
      const found = fiscalYears.find((f) => f.id === storedSelectedId);
      if (found) return found;
    }
    return activeOpenYear || fiscalYears[fiscalYears.length - 1];
  }, [fiscalYears, storedSelectedId, activeOpenYear]);

  const selectedFiscalYearId = selectedFiscalYear?.id;

  const setSelectedFiscalYearId = (id: number) => {
    setStoredSelectedId(id);
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(SELECTED_FISCAL_YEAR_STORAGE_KEY, String(id));
      }
    } catch {
      // ignore storage errors
    }
  };

  const isViewingClosedYear = useMemo(
    () => isFiscalYearClosed(selectedFiscalYear),
    [selectedFiscalYear]
  );

  const filterBySelectedYear = useMemo(() => {
    return <T,>(
      items: T[],
      getDate: (item: T) => Date | string | undefined | null,
      getFiscalYearId?: (item: T) => number | undefined | null
    ): T[] => {
      if (!selectedFiscalYear || fiscalYears.length === 0) return items;
      return items.filter((item) => {
        const resolved = resolveRecordFiscalYear(
          getDate(item),
          getFiscalYearId ? getFiscalYearId(item) : undefined,
          fiscalYears
        );
        return resolved ? resolved.id === selectedFiscalYear.id : true;
      });
    };
  }, [fiscalYears, selectedFiscalYear]);

  const isDateInClosedYear = useMemo(() => {
    return (
      dateVal: Date | string | undefined | null,
      explicitFiscalYearId?: number | null
    ): FiscalYear | undefined => {
      if (fiscalYears.length === 0) return undefined;
      return findClosedFiscalYearForDate(
        dateVal || new Date(),
        fiscalYears,
        explicitFiscalYearId
      );
    };
  }, [fiscalYears]);

  const value: FiscalYearContextValue = useMemo(
    () => ({
      fiscalYears,
      activeOpenYear,
      selectedFiscalYear,
      selectedFiscalYearId,
      setSelectedFiscalYearId,
      isViewingClosedYear,
      filterBySelectedYear,
      isDateInClosedYear,
    }),
    [
      fiscalYears,
      activeOpenYear,
      selectedFiscalYear,
      selectedFiscalYearId,
      isViewingClosedYear,
      filterBySelectedYear,
      isDateInClosedYear,
    ]
  );

  return <FiscalYearContext.Provider value={value}>{children}</FiscalYearContext.Provider>;
}

const FALLBACK_CONTEXT: FiscalYearContextValue = {
  fiscalYears: [],
  activeOpenYear: undefined,
  selectedFiscalYear: undefined,
  selectedFiscalYearId: undefined,
  setSelectedFiscalYearId: () => {},
  isViewingClosedYear: false,
  filterBySelectedYear: (items) => items,
  isDateInClosedYear: () => undefined,
};

export function useFiscalYear(): FiscalYearContextValue {
  const ctx = useContext(FiscalYearContext);
  return ctx || FALLBACK_CONTEXT;
}
