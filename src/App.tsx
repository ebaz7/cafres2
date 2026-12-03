/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Store,
  UtensilsCrossed,
  BarChart3,
  Settings,
  Users,
  Landmark,
  ChefHat,
  Lock,
  LogOut,
  ShieldCheck,
  KeyRound,
  Delete,
  AlertCircle,
  Radio,
  RefreshCw,
  Server,
  Wifi,
  WifiOff,
  CheckCircle2,
  HardDriveDownload,
  X,
  ArrowRightLeft,
  Eye,
  EyeOff,
} from 'lucide-react';
import { useLiveQuery } from 'dexie-react-hooks';
import POSScreen from './components/POS/POSScreen';
import KitchenProductionScreen from './components/Kitchen/KitchenProductionScreen';
import MenuManagerScreen from './components/MenuManager/MenuManagerScreen';
import ReportsScreen from './components/Reports/ReportsScreen';
import SettingsScreen from './components/Settings/SettingsScreen';
import CustomersScreen from './components/Customers/CustomersScreen';
import AccountingScreen from './components/Accounting/AccountingScreen';
import FirstTimeAdminSetup from './components/Common/FirstTimeAdminSetup';
import { PWAInstallButton } from './components/Common/PWAInstallButton';
import { LicenseLockModal } from './components/Common/LicenseLockModal';
import { NodeRoleManagerModal } from './components/Network/NodeRoleManagerModal';
import { getLicenseStatus } from './lib/licenseManager';
import {
  db,
  initializeDefaultDatabase,
  repairExcessZeroInflationInDatabase,
  AppUser,
  PermissionKey,
  ALL_PERMISSIONS,
} from './lib/db';
import {
  setGlobalCurrencyUnit,
  getGlobalCurrencyUnit,
  normalizePinCode,
} from './lib/utils';
import {
  fetchAuthBootstrap,
  initTerminalSession,
  loginWithStaffPin,
  clearSessionToken,
  getSessionTokenSync,
  setSessionLockedByUser,
  type AuthBootstrapInfo,
} from './lib/authSession';
import {
  initNetworkSync,
  subscribeSyncState,
  pullFromCentralServer,
  pushToCentralServer,
  clearCacheAndHardReload,
  setServerUrl,
  getNodeRole,
  triggerCloseAutoBackup,
  flushPendingSyncOnClose,
  runServerAutoBackupCheck,
  SyncState,
} from './lib/networkSync';
import { FiscalYearProvider, useFiscalYear } from './lib/useFiscalYear';

export type TabType =
  | 'pos'
  | 'kitchen'
  | 'accounting'
  | 'menu'
  | 'reports'
  | 'customers'
  | 'settings';

const ALL_TABS_ORDER: TabType[] = [
  'pos',
  'kitchen',
  'accounting',
  'menu',
  'reports',
  'customers',
  'settings',
];

function AppContent() {
  const [activeTab, setActiveTab] = useState<TabType>('pos');
  const settings = useLiveQuery(() => db.settings.toCollection().first());
  const appUsers = useLiveQuery(() => db.appUsers.toArray()) || [];
  const {
    fiscalYears,
    activeOpenYear,
    selectedFiscalYear,
    selectedFiscalYearId,
    setSelectedFiscalYearId,
    isViewingClosedYear,
  } = useFiscalYear();

  // Strict in-memory active user (auto-logged out whenever tab/app closes)
  const [currentUserId, setCurrentUserId] = useState<number | null>(null);
  const [authenticatedUser, setAuthenticatedUser] = useState<AppUser | null>(null);
  const [isLocked, setIsLocked] = useState<boolean>(true);
  const [hasCheckedStartLock, setHasCheckedStartLock] = useState<boolean>(false);

  // Hardware License Lock State
  const [isLicenseActivated, setIsLicenseActivated] = useState<boolean>(true);
  const [showLicenseModal, setShowLicenseModal] = useState<boolean>(false);

  // Network Sync State
  const [syncState, setSyncState] = useState<SyncState>({
    isOnline: true,
    isSyncing: false,
    serverUrl: typeof window !== 'undefined' ? window.location.origin : '',
    lastSyncTime: null,
    serverRevision: 0,
    localRevision: 0,
    lastError: null,
  });
  const [showNetworkModal, setShowNetworkModal] = useState<boolean>(false);
  const [showNodeRoleModal, setShowNodeRoleModal] = useState<boolean>(false);
  const [nodeRole, setNodeRoleState] = useState<'server' | 'client'>(getNodeRole());
  const [manualSyncMessage, setManualSyncMessage] = useState<string | null>(null);
  const [customServerInput, setCustomServerInput] = useState<string>('');

  const [authBootstrapping, setAuthBootstrapping] = useState<boolean>(true);
  const [hasApiSession, setHasApiSession] = useState<boolean>(false);
  const [bootstrapInfo, setBootstrapInfo] = useState<AuthBootstrapInfo | null>(null);
  const [isSubmittingPin, setIsSubmittingPin] = useState<boolean>(false);
  const pinRef = useRef<string>('');
  const isSubmittingPinRef = useRef<boolean>(false);

  // Purge any legacy persisted user/session key on startup
  useEffect(() => {
    try {
      window.sessionStorage.removeItem('arka_active_user_id');
      window.localStorage.removeItem('arka_active_user_id');
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function bootstrapSession() {
      try {
        const info = await fetchAuthBootstrap();
        if (cancelled) return;
        if (info) {
          setBootstrapInfo(info);
          if (info.users.length > 0) {
            setIsLocked(true);
            setHasCheckedStartLock(true);
            setHasApiSession(false);
            return;
          }
          const sessionRes = await initTerminalSession();
          if (cancelled) return;
          if (sessionRes.requirePin) {
            setIsLocked(true);
            setHasCheckedStartLock(true);
            setHasApiSession(false);
            return;
          }
          setSessionLockedByUser(false);
          setHasApiSession(true);
          setHasCheckedStartLock(true);
          setIsLocked(false);
          return;
        }

        // Offline / standalone fallback when server is temporarily unreachable at startup
        const localUsers = await db.appUsers.toArray();
        if (cancelled) return;
        const activeLocal = localUsers.filter((u) => u.isActive !== false);
        if (activeLocal.length > 0) {
          setIsLocked(true);
          setHasCheckedStartLock(true);
          setHasApiSession(false);
          return;
        }
        setIsLocked(false);
        setHasCheckedStartLock(true);
        setHasApiSession(true);
      } finally {
        if (!cancelled) {
          setAuthBootstrapping(false);
        }
      }
    }
    bootstrapSession();
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-detect and register ?printer= query parameter from desktop shortcut
  useEffect(() => {
    try {
      if (typeof window !== 'undefined') {
        const params = new URLSearchParams(window.location.search);
        const printerParam = params.get('printer');
        if (printerParam && printerParam.trim()) {
          const pName = decodeURIComponent(printerParam.trim());
          window.localStorage.setItem('arka_terminal_printer', pName);
          db.settings.toCollection().first().then((current) => {
            if (current?.id && current.printerName !== pName) {
              db.settings.update(current.id, { printerName: pName });
            }
          });
        }
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!hasApiSession) return;
    async function verifyAndSyncLicense() {
      const status = await getLicenseStatus();
      setIsLicenseActivated(status.isActivated);
      if (status.isActivated) {
        setShowLicenseModal(false);
      } else {
        setShowLicenseModal(true);
      }
    }
    verifyAndSyncLicense();
  }, [
    hasApiSession,
    settings?.centralLicenseInfo?.isActivated,
    syncState.serverUrl,
  ]);

  useEffect(() => {
    if (syncState.serverUrl) {
      setCustomServerInput(syncState.serverUrl);
    }
  }, [syncState.serverUrl]);

  const handleSaveServerUrl = async () => {
    if (!customServerInput.trim()) return;
    setServerUrl(customServerInput.trim());
    setManualSyncMessage('آدرس سرور جدید ذخیره شد و همگام‌سازی برقرار گردید.');
    const status = await getLicenseStatus();
    if (status.isActivated) {
      setIsLicenseActivated(true);
      setShowLicenseModal(false);
    }
    setTimeout(() => setManualSyncMessage(null), 4000);
  };

  // Login Modal State
  const [selectedLoginUser, setSelectedLoginUser] = useState<AppUser | null>(null);
  const [loginUsernameInput, setLoginUsernameInput] = useState<string>('');
  const [pinInput, setPinInput] = useState<string>('');
  const [loginError, setLoginError] = useState<string>('');
  const [showPinText, setShowPinText] = useState<boolean>(false);

  const [isInitialSyncPending, setIsInitialSyncPending] = useState<boolean>(true);

  // Auto-purge stale Service Worker and webview caches when upgrading versions
  useEffect(() => {
    let reloading = false;
    const handleControllerChange = () => {
      if (reloading) return;
      reloading = true;
      window.location.reload();
    };
    try {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);
        navigator.serviceWorker.getRegistrations().then((regs) => {
          regs.forEach((r) => r.update().catch(() => {}));
        }).catch(() => {});
      }
      const CURRENT_VERSION = '2.2.0-fast-sync';
      const storedVersion = window.localStorage.getItem('arka_build_version');
      if (storedVersion !== CURRENT_VERSION) {
        window.localStorage.setItem('arka_build_version', CURRENT_VERSION);
        const purgePromises: Promise<unknown>[] = [];
        if ('serviceWorker' in navigator) {
          purgePromises.push(
            navigator.serviceWorker.getRegistrations().then((regs) =>
              Promise.all(regs.map((r) => r.unregister()))
            )
          );
        }
        if ('caches' in window) {
          purgePromises.push(
            caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
          );
        }
        if (storedVersion && purgePromises.length > 0) {
          const reloadKey = `arka_reloaded_${CURRENT_VERSION}`;
          const alreadyReloaded = window.sessionStorage.getItem(reloadKey) === '1';
          if (!alreadyReloaded) {
            window.sessionStorage.setItem(reloadKey, '1');
            Promise.allSettled(purgePromises).then(() => {
              if (!reloading) {
                reloading = true;
                window.location.reload();
              }
            });
          }
        }
      }
    } catch {
      // ignore
    }
    return () => {
      try {
        if ('serviceWorker' in navigator) {
          navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
        }
      } catch {}
    };
  }, []);

  // Initialize central network synchronization and database once session is active
  useEffect(() => {
    if (!hasApiSession) return;
    let isMounted = true;
    async function startStartupSync() {
      try {
        await initNetworkSync();
        await initializeDefaultDatabase();
        const repairRes = await repairExcessZeroInflationInDatabase();
        if (repairRes.modified) {
          await pushToCentralServer(true);
        }
      } catch (e) {
        console.warn('Startup sync error:', e);
      } finally {
        if (isMounted) {
          setIsInitialSyncPending(false);
        }
      }
    }
    startStartupSync();
    const unsubscribe = subscribeSyncState((st) => setSyncState(st));

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [hasApiSession]);

  // Flush pending delta sync, trigger close auto-backup, and automatically log out on app/tab close or bfcache restore
  useEffect(() => {
    const handleCloseAndLogout = () => {
      const token = getSessionTokenSync();
      if (token) {
        flushPendingSyncOnClose(token);
        triggerCloseAutoBackup(token);
      }
      clearSessionToken();
      setSessionLockedByUser(true);
      try {
        window.sessionStorage.removeItem('arka_active_user_id');
        window.localStorage.removeItem('arka_active_user_id');
      } catch {
        // ignore
      }
      setCurrentUserId(null);
      setAuthenticatedUser(null);
      setHasApiSession(false);
      setIsLocked(true);
    };

    const handlePageShow = (e: PageTransitionEvent) => {
      if (e.persisted && !getSessionTokenSync()) {
        setCurrentUserId(null);
        setAuthenticatedUser(null);
        setHasApiSession(false);
        setIsLocked(true);
      }
    };

    window.addEventListener('beforeunload', handleCloseAndLogout);
    window.addEventListener('pagehide', handleCloseAndLogout);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      window.removeEventListener('beforeunload', handleCloseAndLogout);
      window.removeEventListener('pagehide', handleCloseAndLogout);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, []);

  // Immediately keep global currency unit synchronized with database settings across all tabs & LAN clients
  if (settings?.currencyUnit && getGlobalCurrencyUnit() !== settings.currencyUnit) {
    setGlobalCurrencyUnit(settings.currencyUnit);
  }

  const activeUsers = useMemo(
    () => appUsers.filter((u) => u.isActive !== false),
    [appUsers]
  );

  // Enforce lock whenever active users exist and no authenticated user session is active
  useEffect(() => {
    if (settings && !hasCheckedStartLock) {
      setHasCheckedStartLock(true);
      if (activeUsers.length > 0 && !currentUserId && !authenticatedUser) {
        setIsLocked(true);
      }
    }
  }, [settings, hasCheckedStartLock, activeUsers.length, currentUserId, authenticatedUser]);

  const loginUsersList: AppUser[] = useMemo(() => {
    if (activeUsers.length > 0) return activeUsers;
    if (bootstrapInfo?.users && bootstrapInfo.users.length > 0) {
      return bootstrapInfo.users.map((u) => ({
        id: u.id,
        username: u.username,
        fullName: u.fullName,
        pin: '',
        roleLabel: u.roleLabel,
        isAdmin: u.isAdmin,
        permissions: u.isAdmin ? [...ALL_PERMISSIONS] : ['pos'],
        isActive: true,
        createdAt: new Date(),
      }));
    }
    return [];
  }, [activeUsers, bootstrapInfo]);

  const currentUser: AppUser | undefined = useMemo(() => {
    if (currentUserId !== null) {
      const found = activeUsers.find((u) => u.id === currentUserId);
      if (found) return found;
    }
    if (authenticatedUser) {
      const foundByAuth = activeUsers.find(
        (u) =>
          (authenticatedUser.id !== undefined && u.id === authenticatedUser.id) ||
          (authenticatedUser.username &&
            (u.username || '').trim().toLowerCase() === authenticatedUser.username.trim().toLowerCase())
      );
      return foundByAuth || authenticatedUser;
    }
    return undefined;
  }, [activeUsers, currentUserId, authenticatedUser]);

  const hasPermission = (perm: PermissionKey): boolean => {
    if (!currentUser) {
      return loginUsersList.length === 0;
    }
    if (currentUser.isAdmin) return true;
    return (currentUser.permissions || []).includes(perm);
  };

  const allowedTabs = useMemo(() => {
    return ALL_TABS_ORDER.filter((t) => hasPermission(t));
  }, [currentUser, loginUsersList.length]);

  // Redirect activeTab if currentUser does not have permission for it
  useEffect(() => {
    if (allowedTabs.length > 0 && !allowedTabs.includes(activeTab)) {
      setActiveTab(allowedTabs[0]);
    }
  }, [allowedTabs, activeTab]);

  // Server-Side PostgreSQL Auto-Backup Scheduler (deduplicated & exported directly from PostgreSQL)
  useEffect(() => {
    if (!hasApiSession || !settings || isInitialSyncPending) return;
    if (!settings.autoBackupEnabled) return;

    runServerAutoBackupCheck(false);
    const timer = setInterval(() => {
      runServerAutoBackupCheck(false);
    }, 2 * 60 * 1000);

    return () => clearInterval(timer);
  }, [
    hasApiSession,
    isInitialSyncPending,
    settings?.autoBackupEnabled,
    settings?.autoBackupIntervalHours,
  ]);

  // Always resolve the active login target against the live loginUsersList (or explicit username input)
  const activeLoginTarget: AppUser | undefined = useMemo(() => {
    if (loginUsersList.length === 0) return undefined;
    const typedUsername = loginUsernameInput.trim().toLowerCase();
    if (typedUsername) {
      return loginUsersList.find(
        (u) => (u.username || '').trim().toLowerCase() === typedUsername
      );
    }
    if (selectedLoginUser) {
      if (selectedLoginUser.id !== undefined) {
        const byId = loginUsersList.find((u) => u.id === selectedLoginUser.id);
        if (byId) return byId;
      }
      if (selectedLoginUser.username) {
        const cleanUname = selectedLoginUser.username.trim().toLowerCase();
        const byUsername = loginUsersList.find(
          (u) => (u.username || '').trim().toLowerCase() === cleanUname
        );
        if (byUsername) return byUsername;
      }
    }
    if (currentUserId !== null) {
      const bySavedId = loginUsersList.find((u) => u.id === currentUserId);
      if (bySavedId) return bySavedId;
    }
    return currentUser || loginUsersList[0];
  }, [loginUsersList, loginUsernameInput, selectedLoginUser, currentUser, currentUserId]);

  const formatUserDisplayName = (name?: string) => {
    if (!name) return '';
    return name
      .replace(/امیر\s*حسی\uFFFD+/g, 'امیر حسین')
      .replace(/مدیر\s*\uFFFD+ل/g, 'مدیر کل')
      .replace(/\uFFFD+/g, '')
      .trim();
  };

  const setPinValueSync = (raw: string): string => {
    const clean = normalizePinCode(raw);
    pinRef.current = clean;
    setPinInput(clean);
    return clean;
  };

  const handleOpenSwitchUser = () => {
    try {
      window.sessionStorage.removeItem('arka_active_user_id');
      window.localStorage.removeItem('arka_active_user_id');
    } catch {}
    clearSessionToken();
    setSessionLockedByUser(true);
    const nextUser = currentUser || loginUsersList[0] || null;
    setSelectedLoginUser(nextUser);
    setLoginUsernameInput(nextUser?.username || '');
    setCurrentUserId(null);
    setAuthenticatedUser(null);
    setHasApiSession(false);
    setPinValueSync('');
    setLoginError('');
    setShowPinText(false);
    isSubmittingPinRef.current = false;
    setIsSubmittingPin(false);
    setIsLocked(true);
  };

  const completeUserLogin = (targetUser: AppUser) => {
    setAuthenticatedUser(targetUser);
    setCurrentUserId(targetUser.id || null);
    setIsLocked(false);
    setPinValueSync('');
    setLoginError('');
    setShowPinText(false);

    // Switch to first allowed tab for this user
    const userTabs = ALL_TABS_ORDER.filter(
      (t) => targetUser.isAdmin || (targetUser.permissions || []).includes(t)
    );
    if (userTabs.length > 0 && !userTabs.includes(activeTab)) {
      setActiveTab(userTabs[0]);
    }
  };

  const verifyUserPinMatch = (targetUser: AppUser, rawPin: string): boolean => {
    const cleanEntered = normalizePinCode(rawPin);
    if (!cleanEntered) return false;

    const cleanExpected = normalizePinCode(targetUser.pin);
    if (cleanExpected && cleanEntered === cleanExpected) {
      return true;
    }

    // Check any duplicate/synced record with the same username in appUsers
    if (targetUser.username) {
      const targetUname = targetUser.username.trim().toLowerCase();
      const matchingSibling = appUsers.find(
        (u) =>
          (u.username || '').trim().toLowerCase() === targetUname &&
          normalizePinCode(u.pin) === cleanEntered
      );
      if (matchingSibling) return true;
    }

    // Fallback only if default admin has an empty PIN in DB
    if (
      targetUser.isAdmin &&
      (targetUser.username || '').trim().toLowerCase() === 'admin' &&
      !cleanExpected &&
      cleanEntered === '1234'
    ) {
      return true;
    }

    return false;
  };

  const submitPinLogin = async (
    targetUser: AppUser | undefined,
    rawPin: string,
    isAutoSubmit: boolean = false,
    explicitUsername?: string
  ) => {
    if (isSubmittingPinRef.current) return;
    const cleanEntered = normalizePinCode(rawPin);
    if (!cleanEntered) {
      if (!isAutoSubmit) {
        setLoginError('لطفاً رمز عبور یا کد پین را وارد نمایید.');
      }
      return;
    }

    const cleanExplicitUsername = (explicitUsername || '').trim();
    if (!targetUser && !cleanExplicitUsername) {
      if (!isAutoSubmit) {
        setLoginError('لطفاً نام کاربری معتبر وارد کنید یا کاربر را انتخاب نمایید.');
      }
      return;
    }

    isSubmittingPinRef.current = true;
    setIsSubmittingPin(true);
    setLoginError('');

    try {
      const serverRes = await loginWithStaffPin({
        userId: cleanExplicitUsername ? undefined : targetUser?.id,
        username: cleanExplicitUsername || targetUser?.username,
        pin: cleanEntered,
      });

      if (serverRes.ok && serverRes.token) {
        const resolvedUser: AppUser = serverRes.user
          ? {
              ...(targetUser || {
                pin: '',
                isActive: true,
                createdAt: new Date(),
              }),
              id: serverRes.user.id || targetUser?.id,
              username: serverRes.user.username || cleanExplicitUsername || targetUser?.username || '',
              fullName: serverRes.user.fullName || targetUser?.fullName || cleanExplicitUsername,
              roleLabel: serverRes.user.roleLabel || targetUser?.roleLabel || 'کاربر سیستم',
              isAdmin: serverRes.user.isAdmin,
              permissions: (serverRes.user.permissions || []) as PermissionKey[],
            }
          : (targetUser as AppUser);
        setHasApiSession(true);
        completeUserLogin(resolvedUser);
        return;
      }

      if (serverRes.httpStatus) {
        if (!isAutoSubmit) {
          setLoginError(serverRes.error || 'نام کاربری یا رمز عبور / کد پین وارد شده صحیح نیست.');
          setPinValueSync('');
        }
        return;
      }

      // Offline standalone fallback if central server is unreachable
      if (targetUser && activeUsers.length > 0 && verifyUserPinMatch(targetUser, cleanEntered)) {
        setSessionLockedByUser(false);
        setHasApiSession(true);
        completeUserLogin(targetUser);
      } else if (!isAutoSubmit) {
        setLoginError('نام کاربری یا رمز عبور / کد پین وارد شده صحیح نیست.');
        setPinValueSync('');
      }
    } finally {
      isSubmittingPinRef.current = false;
      setIsSubmittingPin(false);
    }
  };

  const handleLoginSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const typedUsername = loginUsernameInput.trim();
    const targetUser = activeLoginTarget || (typedUsername ? undefined : loginUsersList[0]);
    void submitPinLogin(targetUser, pinRef.current, false, typedUsername || undefined);
  };

  const handleForceManualSync = async () => {
    setManualSyncMessage('در حال اتصال و همگام‌سازی با سرور مرکزی...');
    const ok = await pullFromCentralServer(false);
    if (ok) {
      setManualSyncMessage('✅ اطلاعات با سرور مرکزی با موفقیت همگام شد!');
    } else {
      const pushOk = await pushToCentralServer(false);
      if (pushOk) {
        setManualSyncMessage('✅ داده‌های محلی با موفقیت روی سرور مرکزی ذخیره و همگام شد!');
      } else {
        setManualSyncMessage('⚠️ امکان برقراری ارتباط با سرور مرکزی وجود ندارد. لطفاً شبکه را بررسی کنید.');
      }
    }
    setTimeout(() => setManualSyncMessage(null), 5000);
  };

  const NavButton = ({
    tab,
    icon: Icon,
    label,
    mobile,
    badge,
  }: {
    tab: TabType;
    icon: any;
    label: string;
    mobile?: boolean;
    badge?: string;
  }) => {
    if (!hasPermission(tab)) return null;

    const isActive = activeTab === tab;

    return (
      <button
        type="button"
        onClick={() => setActiveTab(tab)}
        className={`flex flex-col items-center justify-center transition-all duration-150 relative cursor-pointer ${
          mobile
            ? `min-w-[54px] sm:min-w-[64px] flex-1 px-1.5 py-1.5 rounded-xl shrink-0 ${
                isActive
                  ? 'bg-teal-50 text-teal-700 font-extrabold shadow-2xs border border-teal-200'
                  : 'text-slate-600 hover:bg-slate-50'
              }`
            : `p-1.5 rounded-xl w-[92px] min-h-[46px] shrink-0 ${
                isActive
                  ? 'bg-teal-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`
        }`}
      >
        <Icon size={mobile ? 19 : 18} className="mb-0.5" />
        <span className={`${mobile ? 'text-[10.5px] leading-tight' : 'text-[10.5px] leading-tight font-bold'} whitespace-nowrap`}>
          {label}
        </span>
        {badge && !mobile && (
          <span className="absolute -top-1 -right-1 bg-amber-500 text-white text-[9px] px-1 rounded-full font-bold shadow-2xs">
            {badge}
          </span>
        )}
      </button>
    );
  };

  const isSelfServiceLocked = settings?.lockSelfServiceMode ?? true;

  // 0. Brief startup bootstrap (checks if PIN login on start is enabled; no Google login)
  if (authBootstrapping) {
    return (
      <div className="fixed inset-0 z-50 bg-slate-900 flex flex-col items-center justify-center p-6 text-white text-center" dir="rtl">
        <div className="w-16 h-16 rounded-2xl bg-teal-500/20 border border-teal-500/40 flex items-center justify-center text-teal-400 mb-4 animate-pulse">
          <Server size={32} />
        </div>
        <h2 className="text-base font-extrabold mb-1.5">در حال آماده‌سازی سیستم آرکا...</h2>
        <p className="text-xs text-slate-400 max-w-xs leading-relaxed">
          برقراری ارتباط با پایگاه داده مرکزی رستوران...
        </p>
      </div>
    );
  }

  // 1. Mandatory Staff Username + Password/PIN Login / User Switcher Overlay
  if (loginUsersList.length > 0 && (isLocked || !hasApiSession || !currentUser)) {
    const typedUsername = loginUsernameInput.trim();
    const activeTarget = activeLoginTarget;
    const isDesktopFinePointer =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: fine)').matches;
    const knownPinLen = normalizePinCode(activeTarget?.pin).length;

    const handleKeypadDigitPress = (digit: string) => {
      if (isSubmittingPinRef.current) return;
      setLoginError('');
      const nextPin = setPinValueSync(pinRef.current + digit);
      if (activeTarget && knownPinLen >= 4 && nextPin.length === knownPinLen) {
        void submitPinLogin(activeTarget, nextPin, true, typedUsername || undefined);
      }
    };

    return (
      <div
        className="fixed inset-0 z-50 bg-slate-900/95 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
        dir="rtl"
      >
        <div className="bg-white rounded-3xl max-w-md w-full p-4 sm:p-6 shadow-2xl border border-slate-200 space-y-4 my-auto">
          <div className="text-center space-y-1">
            <div className="w-13 h-13 sm:w-14 sm:h-14 rounded-2xl bg-teal-600 text-white flex items-center justify-center mx-auto shadow-md mb-1.5">
              <ShieldCheck size={28} />
            </div>
            <h1 className="text-base sm:text-lg font-extrabold text-slate-900">
              {settings?.restaurantName || bootstrapInfo?.restaurantName || 'سیستم رستورانی و حسابداری آرکا'}
            </h1>
            <p className="text-xs text-slate-500">
              نام کاربری و رمز عبور (کد پین) خود را برای ورود به سیستم وارد نمایید
            </p>
          </div>

          {/* Quick User Selection List */}
          <div className="space-y-1.5">
            <label className="block text-xs font-extrabold text-slate-700">
              ۱. انتخاب سریع کاربر (یا درج نام کاربری زیر):
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-44 overflow-y-auto p-1 rounded-2xl bg-slate-50/60 border border-slate-100">
              {loginUsersList.map((u) => {
                const isSelected =
                  Boolean(activeTarget) &&
                  ((activeTarget?.id !== undefined && activeTarget.id === u.id) ||
                    (Boolean(activeTarget?.username) &&
                      (activeTarget?.username || '').toLowerCase() === (u.username || '').toLowerCase()));
                return (
                  <button
                    key={u.id || u.username}
                    type="button"
                    onClick={() => {
                      setSelectedLoginUser(u);
                      setLoginUsernameInput(u.username || '');
                      setPinValueSync('');
                      setLoginError('');
                    }}
                    className={`p-2.5 rounded-xl border text-right transition flex items-center justify-between gap-2 cursor-pointer touch-manipulation select-none ${
                      isSelected
                        ? 'bg-teal-50 border-teal-600 text-teal-950 ring-2 ring-teal-500/20 shadow-2xs'
                        : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-extrabold truncate">
                        {formatUserDisplayName(u.fullName)}
                      </div>
                      <div className="text-[10px] text-slate-500 font-bold truncate">
                        {u.roleLabel}
                      </div>
                    </div>
                    <span
                      className={`text-[10px] font-mono px-1.5 py-0.5 rounded-md shrink-0 ${
                        isSelected ? 'bg-teal-600 text-white' : 'bg-slate-200 text-slate-700'
                      }`}
                      dir="ltr"
                    >
                      @{u.username}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Username + PIN / Password Form + Touch Keypad */}
          <form onSubmit={handleLoginSubmit} className="space-y-3">
            <div>
              <label className="block text-xs font-extrabold text-slate-700 mb-1">
                نام کاربری (Username):
              </label>
              <input
                type="text"
                autoComplete="username"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={loginUsernameInput}
                onChange={(e) => {
                  const val = e.target.value;
                  setLoginUsernameInput(val);
                  setLoginError('');
                  const matched = loginUsersList.find(
                    (u) => (u.username || '').trim().toLowerCase() === val.trim().toLowerCase()
                  );
                  setSelectedLoginUser(matched || null);
                }}
                placeholder={activeTarget?.username || 'مثلاً admin'}
                className="w-full px-3.5 py-2.5 rounded-xl border-2 border-slate-300 focus:border-teal-600 focus:outline-none text-left font-mono text-sm font-bold text-slate-900"
                dir="ltr"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-extrabold text-slate-700">
                  ۲. رمز عبور / کد پین{' '}
                  {activeTarget ? `«${formatUserDisplayName(activeTarget.fullName)}»` : ''}:
                </label>
                {pinInput.length > 0 && (
                  <span className="text-[11px] font-bold text-teal-700 bg-teal-50 px-2 py-0.5 rounded-md">
                    {pinInput.length} کاراکتر وارد شده
                  </span>
                )}
              </div>
              <div className="relative">
                <input
                  type={showPinText ? 'text' : 'password'}
                  inputMode="text"
                  autoComplete="current-password"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={pinInput}
                  onChange={(e) => {
                    const cleanVal = setPinValueSync(e.target.value);
                    setLoginError('');
                    if (
                      activeTarget &&
                      knownPinLen >= 4 &&
                      cleanVal.length === knownPinLen &&
                      !isSubmittingPinRef.current
                    ) {
                      void submitPinLogin(
                        activeTarget,
                        cleanVal,
                        true,
                        loginUsernameInput.trim() || undefined
                      );
                    }
                  }}
                  placeholder="••••"
                  autoFocus={isDesktopFinePointer}
                  className="w-full px-10 py-3 rounded-xl border-2 border-slate-300 focus:border-teal-600 focus:outline-none text-center font-mono text-lg font-extrabold tracking-widest"
                  dir="ltr"
                />
                <KeyRound
                  size={18}
                  className="absolute left-3.5 top-3.5 text-slate-400 pointer-events-none"
                />
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={() => setShowPinText((prev) => !prev)}
                  className="absolute right-3 top-3 p-1 text-slate-400 hover:text-slate-700 transition cursor-pointer touch-manipulation"
                  title={showPinText ? 'مخفی کردن رمز' : 'نمایش رمز وارد شده'}
                >
                  {showPinText ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
            </div>

            {loginError && (
              <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold flex items-center gap-1.5">
                <AlertCircle size={15} className="shrink-0" />
                <span>{loginError}</span>
              </div>
            )}

            {/* Touch Numeric Keypad for POS & Mobile */}
            <div className="grid grid-cols-3 gap-2 pt-1" dir="ltr">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
                <button
                  key={digit}
                  type="button"
                  disabled={isSubmittingPin}
                  onClick={() => handleKeypadDigitPress(digit)}
                  className="py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 active:bg-teal-100 active:text-teal-900 text-slate-900 font-mono text-base font-extrabold transition cursor-pointer touch-manipulation select-none disabled:opacity-50"
                >
                  {digit}
                </button>
              ))}
              <button
                type="button"
                disabled={isSubmittingPin}
                onClick={() => {
                  setPinValueSync('');
                  setLoginError('');
                }}
                className="py-2.5 rounded-xl bg-rose-50 hover:bg-rose-100 active:bg-rose-200 text-rose-700 text-xs font-extrabold transition cursor-pointer touch-manipulation select-none disabled:opacity-50"
              >
                پاک کردن
              </button>
              <button
                type="button"
                disabled={isSubmittingPin}
                onClick={() => handleKeypadDigitPress('0')}
                className="py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 active:bg-teal-100 active:text-teal-900 text-slate-900 font-mono text-base font-extrabold transition cursor-pointer touch-manipulation select-none disabled:opacity-50"
              >
                0
              </button>
              <button
                type="button"
                disabled={isSubmittingPin}
                onClick={() => {
                  setPinValueSync(pinRef.current.slice(0, -1));
                  setLoginError('');
                }}
                className="py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 active:bg-slate-300 text-slate-700 flex items-center justify-center transition cursor-pointer touch-manipulation select-none disabled:opacity-50"
              >
                <Delete size={18} />
              </button>
            </div>

            <button
              type="submit"
              disabled={isSubmittingPin}
              className="w-full py-3 bg-teal-600 hover:bg-teal-700 active:bg-teal-800 text-white rounded-xl font-extrabold text-sm shadow-md transition cursor-pointer touch-manipulation select-none disabled:opacity-60"
            >
              {isSubmittingPin ? 'در حال بررسی رمز...' : 'ورود به سیستم'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  // 2. Initial network sync loading screen ONLY when no authenticated user & no local users exist yet
  if (isInitialSyncPending && appUsers.length === 0 && !authenticatedUser) {
    return (
      <div className="fixed inset-0 z-50 bg-slate-900 flex flex-col items-center justify-center p-6 text-white text-center" dir="rtl">
        <div className="w-16 h-16 rounded-2xl bg-teal-500/20 border border-teal-500/40 flex items-center justify-center text-teal-400 mb-4 animate-bounce">
          <Server size={32} />
        </div>
        <h2 className="text-base font-extrabold mb-1.5">در حال اتصال به سرور مرکزی و همگام‌سازی...</h2>
        <p className="text-xs text-slate-400 max-w-xs leading-relaxed">
          دریافت اطلاعات فاکتورها، منو و کاربران از سرور اصلی رستوران. لطفاً چند لحظه شکیبا باشید...
        </p>
      </div>
    );
  }

  // 3. 100% Raw Factory State Setup: ONLY show FirstTimeAdminSetup if sync completed AND DB is still 100% empty!
  if (!isInitialSyncPending && appUsers.length === 0 && !(bootstrapInfo?.users?.length)) {
    return (
      <FirstTimeAdminSetup
        settings={settings}
        onCompleted={(newAdminId, adminUserObj) => {
          setCurrentUserId(newAdminId);
          if (adminUserObj) setAuthenticatedUser(adminUserObj);
          setHasApiSession(true);
          setIsLocked(false);
          setActiveTab('pos');
        }}
      />
    );
  }

  return (
    <div
      className="arka-app-shell flex flex-col md:flex-row w-screen max-w-full bg-slate-100 overflow-hidden"
      dir="rtl"
    >
      {/* Mobile Compact Top Header Bar */}
      <header className="flex md:hidden bg-white border-b border-slate-200 px-3 py-1.5 items-center justify-between gap-2 shrink-0 z-30">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg overflow-hidden bg-teal-600 flex items-center justify-center shrink-0">
            <svg
              viewBox="0 0 100 100"
              className="w-full h-full"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <rect width="100" height="100" rx="20" fill="#0d9488" />
              <path d="M50 28 L68 68 H58 L50 48 L42 68 H32 L50 28 Z" fill="white" />
              <path d="M45 58 H55" stroke="white" strokeWidth="3.5" strokeLinecap="round" />
            </svg>
          </div>
          <div className="min-w-0">
            <div className="text-xs font-extrabold text-slate-900 truncate">
              {settings?.restaurantName || 'آرکا سیستم'}
            </div>
            <div className="text-[10px] text-slate-500 font-bold truncate">
              {formatUserDisplayName(currentUser?.fullName) || 'مدیر'} ({formatUserDisplayName(currentUser?.roleLabel) || 'ادمین'})
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {fiscalYears.length > 0 && (
            <select
              aria-label="انتخاب سال مالی"
              value={selectedFiscalYearId ?? ''}
              onChange={(e) => setSelectedFiscalYearId(Number(e.target.value))}
              className={`min-h-[36px] max-w-[105px] px-1.5 py-1 rounded-lg text-[10px] font-extrabold border outline-hidden cursor-pointer ${
                isViewingClosedYear
                  ? 'bg-amber-50 border-amber-300 text-amber-900'
                  : 'bg-slate-50 border-slate-200 text-slate-800'
              }`}
            >
              {fiscalYears.map((fy) => (
                <option key={fy.id} value={fy.id}>
                  {fy.status === 'closed' || fy.isClosed ? `🔒 ${fy.title}` : fy.title}
                </option>
              ))}
            </select>
          )}

          <PWAInstallButton variant="compact" className="px-2 py-1 text-[10px]" />

          <button
            type="button"
            onClick={() => setShowNetworkModal(true)}
            className={`px-2 py-1 rounded-lg text-[10px] font-extrabold flex items-center gap-1 border cursor-pointer ${
              syncState.isOnline
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            {syncState.isSyncing ? (
              <RefreshCw size={11} className="animate-spin text-amber-600" />
            ) : syncState.isOnline ? (
              <Wifi size={11} className="text-emerald-600" />
            ) : (
              <WifiOff size={11} className="text-rose-600" />
            )}
            <span>{syncState.isOnline ? 'متصل' : 'آفلاین'}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowNodeRoleModal(true)}
            className={`px-2 py-1 rounded-lg text-[10px] font-extrabold flex items-center gap-1 border cursor-pointer ${
              nodeRole === 'server'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-blue-50 border-blue-200 text-blue-800'
            }`}
          >
            {nodeRole === 'server' ? <Server size={11} /> : <Radio size={11} />}
            <span>{nodeRole === 'server' ? 'سرور' : 'کلاینت'}</span>
          </button>

          <button
            type="button"
            onClick={handleOpenSwitchUser}
            title="تغییر کاربر یا قفل"
            className="p-1.5 rounded-lg bg-slate-100 hover:bg-rose-50 text-slate-700 hover:text-rose-600 border border-slate-200 cursor-pointer"
          >
            <LogOut size={13} />
          </button>
        </div>
      </header>

      {/* Sidebar Navigation (Desktop - scrollable on 1024x768 / Windows 7 screens so all tabs remain accessible) */}
      <aside className="hidden md:flex w-28 h-full min-h-0 overflow-y-auto overflow-x-hidden bg-white border-l border-slate-200 flex-col items-center py-2 justify-between z-10 shrink-0">
        <div className="flex flex-col items-center gap-1 w-full">
          <div className="mb-0.5 flex flex-col items-center gap-0.5 shrink-0">
            <div className="w-9 h-9 rounded-2xl overflow-hidden border border-slate-100 bg-white flex items-center justify-center p-0.5">
              <svg
                viewBox="0 0 100 100"
                className="w-full h-full"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
              >
                <defs>
                  <linearGradient id="logo-grad" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="#2563eb" />
                    <stop offset="100%" stopColor="#0d9488" />
                  </linearGradient>
                </defs>
                <rect width="100" height="100" rx="20" fill="url(#logo-grad)" />
                <path d="M50 28 L68 68 H58 L50 48 L42 68 H32 L50 28 Z" fill="white" />
                <path d="M45 58 H55" stroke="white" strokeWidth="3.5" strokeLinecap="round" />
              </svg>
            </div>
            <span className="text-[10px] font-extrabold text-teal-700">آرکا سیستم</span>
          </div>

          {/* Central Server Live Status Indicator (Desktop) */}
          <button
            type="button"
            onClick={() => setShowNetworkModal(true)}
            title="وضعیت سینک تحت شبکه با سرور مرکزی"
            className={`w-24 px-1.5 py-1 rounded-xl text-[9px] font-extrabold flex items-center justify-center gap-1 border transition cursor-pointer ${
              syncState.isSyncing
                ? 'bg-amber-50 border-amber-300 text-amber-800'
                : syncState.isOnline
                ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                : 'bg-rose-50 border-rose-300 text-rose-800'
            }`}
          >
            {syncState.isSyncing ? (
              <>
                <RefreshCw size={10} className="animate-spin text-amber-600" />
                <span>سینک سرور...</span>
              </>
            ) : syncState.isOnline ? (
              <>
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                <span>سرور: متصل</span>
              </>
            ) : (
              <>
                <WifiOff size={10} className="text-rose-600" />
                <span>سرور: آفلاین</span>
              </>
            )}
          </button>

          {/* Node Role Indicator (Desktop) */}
          <button
            type="button"
            onClick={() => setShowNodeRoleModal(true)}
            title="نقش این کامپیوتر در شبکه (سرور مرکزی یا کلاینت)"
            className={`w-24 px-1.5 py-1 mt-1 rounded-xl text-[9px] font-extrabold flex items-center justify-center gap-1 border transition cursor-pointer ${
              nodeRole === 'server'
                ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                : 'bg-blue-50 border-blue-300 text-blue-800'
            }`}
          >
            {nodeRole === 'server' ? <Server size={10} /> : <Radio size={10} />}
            <span>{nodeRole === 'server' ? 'نقش: سرور' : 'نقش: کلاینت'}</span>
          </button>

          <PWAInstallButton variant="compact" className="w-24 mt-1" />

          <button
            type="button"
            onClick={() => setShowLicenseModal(true)}
            title="وضعیت لایسنس سخت‌افزاری و کد دستگاه"
            className={`w-24 px-1.5 py-1 mt-1 rounded-xl text-[9px] font-extrabold flex items-center justify-center gap-1 border transition cursor-pointer ${
              isLicenseActivated
                ? 'bg-teal-50 border-teal-300 text-teal-800'
                : 'bg-rose-50 border-rose-300 text-rose-800 animate-pulse'
            }`}
          >
            <ShieldCheck size={11} className={isLicenseActivated ? 'text-teal-600' : 'text-rose-600'} />
            <span>{isLicenseActivated ? 'لایسنس: فعال' : 'قفل لایسنس'}</span>
          </button>

          {fiscalYears.length > 0 && (
            <select
              aria-label="انتخاب سال مالی"
              title="سوییچ بین سال‌های مالی"
              value={selectedFiscalYearId ?? ''}
              onChange={(e) => setSelectedFiscalYearId(Number(e.target.value))}
              className={`w-24 px-1.5 py-1 mt-1 rounded-xl text-[9.5px] font-extrabold border outline-hidden text-center cursor-pointer ${
                isViewingClosedYear
                  ? 'bg-amber-50 border-amber-300 text-amber-900'
                  : 'bg-slate-50 border-slate-200 text-slate-800'
              }`}
            >
              {fiscalYears.map((fy) => (
                <option key={fy.id} value={fy.id}>
                  {fy.status === 'closed' || fy.isClosed ? `🔒 ${fy.title}` : fy.title}
                </option>
              ))}
            </select>
          )}

          <div className="flex flex-col items-center gap-0.5 w-full mt-1">
            <NavButton
              tab="pos"
              icon={Store}
              label="صندوق سلف"
              badge={isSelfServiceLocked ? 'سلف' : undefined}
            />
            <NavButton tab="kitchen" icon={ChefHat} label="منو آشپزخانه" badge="تولید" />
            <NavButton tab="accounting" icon={Landmark} label="حسابداری" />
            <NavButton tab="menu" icon={UtensilsCrossed} label="مدیریت منو" />
            <NavButton tab="reports" icon={BarChart3} label="گزارشات" />
            <NavButton tab="customers" icon={Users} label="مشتریان" />
            <NavButton tab="settings" icon={Settings} label="تنظیمات" />
          </div>
        </div>

        {/* Active User & Switch User Button (Desktop Sidebar Footer) */}
        <button
          type="button"
          onClick={handleOpenSwitchUser}
          title="تغییر کاربر یا قفل صفحه"
          className="mt-1 w-24 p-1.5 rounded-xl bg-slate-50 hover:bg-rose-50 border border-slate-200 hover:border-rose-200 flex flex-col items-center gap-0.5 text-center transition cursor-pointer group"
        >
          <div className="flex items-center gap-1 text-[10px] font-extrabold text-slate-800 group-hover:text-rose-700 truncate max-w-full">
            <Lock size={10} />
            <span className="truncate">{formatUserDisplayName(currentUser?.fullName) || 'مدیر سیستم'}</span>
          </div>
          <span className="text-[9px] text-teal-700 group-hover:text-rose-600 font-bold">
            {formatUserDisplayName(currentUser?.roleLabel) || 'تغییر کاربر'}
          </span>
        </button>
      </aside>

      {/* Main Content Area */}
      <main className="flex-1 min-w-0 min-h-0 max-w-full flex flex-col overflow-hidden">
        {isViewingClosedYear && selectedFiscalYear && (
          <div className="bg-amber-50 border-b border-amber-300 px-3 sm:px-5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0 z-20">
            <div className="flex items-center gap-2 text-amber-950 font-extrabold">
              <Lock size={14} className="text-amber-700 shrink-0" />
              <span>
                در حال مشاهده سال مالی بسته شده «{selectedFiscalYear.title}» — حالت فقط خواندنی (صدور فاکتور، سند و ویرایش در این سال قفل است)
              </span>
            </div>
            {activeOpenYear?.id && (
              <button
                type="button"
                onClick={() => setSelectedFiscalYearId(activeOpenYear.id!)}
                className="min-h-[34px] px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold text-[11px] cursor-pointer shrink-0 transition"
              >
                بازگشت به سال مالی جاری ({activeOpenYear.title})
              </button>
            )}
          </div>
        )}
        {activeTab === 'pos' && hasPermission('pos') && (
          <POSScreen
            key={`pos-${settings?.currencyUnit || 'toman'}`}
            canEditInvoice={hasPermission('pos_edit_invoice')}
            canDeleteInvoice={hasPermission('pos_delete_invoice')}
          />
        )}
        {activeTab === 'kitchen' && hasPermission('kitchen') && (
          <KitchenProductionScreen
            key={`kitchen-${settings?.currencyUnit || 'toman'}`}
            canEditProduction={hasPermission('kitchen_edit_production')}
            canDeleteProduction={hasPermission('kitchen_delete_production')}
          />
        )}
        {activeTab === 'accounting' && hasPermission('accounting') && (
          <AccountingScreen key={`acc-${settings?.currencyUnit || 'toman'}`} />
        )}
        {activeTab === 'menu' && hasPermission('menu') && (
          <MenuManagerScreen key={`menu-${settings?.currencyUnit || 'toman'}`} />
        )}
        {activeTab === 'reports' && hasPermission('reports') && (
          <ReportsScreen key={`rep-${settings?.currencyUnit || 'toman'}`} currentUser={currentUser} />
        )}
        {activeTab === 'customers' && hasPermission('customers') && (
          <CustomersScreen key={`cust-${settings?.currencyUnit || 'toman'}`} />
        )}
        {activeTab === 'settings' && hasPermission('settings') && <SettingsScreen />}
      </main>

      {/* Bottom Navigation (Mobile) - All 7 sections accessible with smooth horizontal scroll if needed */}
      <nav className="flex md:hidden bg-white border-t border-slate-200 py-1.5 px-1.5 shrink-0 z-30 items-center justify-between gap-1 w-full overflow-x-auto no-scrollbar">
        <NavButton tab="pos" icon={Store} label="صندوق" mobile />
        <NavButton tab="kitchen" icon={ChefHat} label="آشپزخانه" mobile />
        <NavButton tab="accounting" icon={Landmark} label="حسابداری" mobile />
        <NavButton tab="menu" icon={UtensilsCrossed} label="منو" mobile />
        <NavButton tab="reports" icon={BarChart3} label="گزارشات" mobile />
        <NavButton tab="customers" icon={Users} label="مشتریان" mobile />
        <NavButton tab="settings" icon={Settings} label="تنظیمات" mobile />
      </nav>

      {/* Network Terminal & Central Server Modal */}
      {showNetworkModal && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
          dir="rtl"
        >
          <div className="bg-white rounded-3xl max-w-lg w-full p-5 md:p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <div className="w-9 h-9 rounded-xl bg-teal-50 border border-teal-200 flex items-center justify-center text-teal-700">
                  <Server size={20} />
                </div>
                <div>
                  <h2 className="text-sm font-extrabold text-slate-900">
                    وضعیت سرور مرکزی و شبکه کلاینت‌ها (LAN / WAN)
                  </h2>
                  <p className="text-[11px] text-slate-500">
                    همگام‌سازی لحظه‌ای تمامی صندوق‌ها، تبلت آشپزخانه و گوشی‌ها با سرور اصلی
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowNetworkModal(false)}
                className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              {/* Server URL Input & Configuration */}
              <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-3">
                <div className="flex flex-col gap-1.5">
                  <label className="text-slate-700 font-extrabold flex items-center justify-between">
                    <span>آدرس/دامنه سرور مرکزی (Central Server URL):</span>
                    <span className="text-[10px] text-teal-700 font-bold">قابل ویرایش برای گوشی و کلاینت‌ها</span>
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={customServerInput}
                      onChange={(e) => setCustomServerInput(e.target.value)}
                      placeholder="https://foodmix.ir یا http://192.168.1.100:8080"
                      className="flex-1 px-3 py-2 bg-white border border-slate-300 rounded-xl font-mono text-left text-xs font-bold text-slate-900 focus:outline-hidden focus:border-teal-500"
                      dir="ltr"
                    />
                    <button
                      type="button"
                      onClick={handleSaveServerUrl}
                      className="px-3.5 py-2 bg-teal-600 hover:bg-teal-700 text-white rounded-xl font-bold text-xs shrink-0 cursor-pointer shadow-xs transition"
                    >
                      ثبت آدرس
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-200/60 text-[11px]">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 font-bold">وضعیت اتصال:</span>
                    <span
                      className={`font-extrabold px-2 py-0.5 rounded-md ${
                        syncState.isOnline
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-rose-100 text-rose-800'
                      }`}
                    >
                      {syncState.isOnline ? '🟢 متصل به سرور' : '🔴 قطع ارتباط'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 font-bold">نسخه دیتابیس:</span>
                    <span className="font-mono font-bold text-slate-700">
                      Rev #{syncState.localRevision}
                    </span>
                  </div>
                </div>
              </div>

              {manualSyncMessage && (
                <div className="p-3 rounded-xl bg-teal-50 border border-teal-200 text-teal-900 text-xs font-bold">
                  {manualSyncMessage}
                </div>
              )}

              <p className="text-[11px] text-slate-600 leading-relaxed bg-blue-50/70 p-3 rounded-xl border border-blue-100">
                💡 تمام صندوق‌ها، تبلت آشپزخانه و گوشی‌های سالن‌دار که آدرس سرور (مثلاً{' '}
                <span className="font-mono text-blue-800 font-bold" dir="ltr">
                  {window.location.host}
                </span>
                ) را باز کنند، مستقیماً به همین دیتابیس مرکزی متصل شده و تمامی فاکتورها، انبار و گزارش‌ها در لحظه بین همه همگام می‌شود.
              </p>

              {/* Role Switcher Action */}
              <div className="p-3.5 rounded-2xl bg-slate-100 border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-extrabold text-slate-800 text-xs">نقش فعلی این سیستم:</span>
                    <span
                      className={`text-[10.5px] font-black px-2.5 py-0.5 rounded-full text-white ${
                        nodeRole === 'server' ? 'bg-emerald-600' : 'bg-blue-600'
                      }`}
                    >
                      {nodeRole === 'server' ? '🟢 سرور مرکزی (Host)' : '🔵 کلاینت فرعی'}
                    </span>
                  </div>
                  <span className="text-[10.5px] text-slate-500 block mt-0.5">
                    تعیین وضعیت سرور یا کلاینت با فرآیند حفاظت خودکار از دیتابیس
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setShowNetworkModal(false);
                    setShowNodeRoleModal(true);
                  }}
                  className="px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition shrink-0 shadow-xs"
                >
                  <ArrowRightLeft size={13} />
                  <span>تغییر نقش سیستم</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2">
                <button
                  type="button"
                  onClick={handleForceManualSync}
                  className="py-2.5 px-3 bg-teal-600 hover:bg-teal-700 text-white rounded-xl font-extrabold text-xs flex items-center justify-center gap-1.5 shadow-xs transition cursor-pointer"
                >
                  <RefreshCw size={14} className={syncState.isSyncing ? 'animate-spin' : ''} />
                  <span>همگام‌سازی فوری با سرور</span>
                </button>

                <button
                  type="button"
                  onClick={clearCacheAndHardReload}
                  className="py-2.5 px-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl font-extrabold text-xs flex items-center justify-center gap-1.5 shadow-xs transition cursor-pointer"
                >
                  <HardDriveDownload size={14} />
                  <span>پاکسازی کش و بارگذاری نسخه جدید</span>
                </button>
              </div>

              <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-[11px]">
                <span className="text-slate-500 truncate">
                  اپراتور فعال: <span className="font-bold text-slate-700">{formatUserDisplayName(currentUser?.fullName || 'مدیر سیستم')}</span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setShowNetworkModal(false);
                    handleOpenSwitchUser();
                  }}
                  className="text-rose-600 hover:text-rose-700 font-bold cursor-pointer shrink-0"
                >
                  تغییر کاربر / قفل صفحه
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Hardware License Lock Modal */}
      <LicenseLockModal
        isOpen={showLicenseModal || !isLicenseActivated}
        isMandatory={!isLicenseActivated}
        onClose={() => setShowLicenseModal(false)}
        onSuccess={() => setIsLicenseActivated(true)}
      />

      {/* Node Role Manager Modal (Server vs Client with Database Protection) */}
      <NodeRoleManagerModal
        isOpen={showNodeRoleModal}
        onClose={() => setShowNodeRoleModal(false)}
        isAdmin={Boolean(!currentUser || currentUser.isAdmin)}
        currentUserId={currentUserId}
        onRoleChanged={(newRole) => {
          setNodeRoleState(newRole);
        }}
      />
    </div>
  );
}

export default function App() {
  return (
    <FiscalYearProvider>
      <AppContent />
    </FiscalYearProvider>
  );
}
