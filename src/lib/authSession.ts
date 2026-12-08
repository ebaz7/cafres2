export interface BootstrapUser {
  id: number;
  username: string;
  fullName: string;
  roleLabel: string;
  isAdmin: boolean;
  pinLength?: number;
}

export interface AuthBootstrapInfo {
  ok: boolean;
  restaurantName: string;
  requireLoginOnStart: boolean;
  isSeedOnly?: boolean;
  users: BootstrapUser[];
}

export interface AuthenticatedStaffUser {
  id: number;
  username: string;
  fullName: string;
  roleLabel: string;
  isAdmin: boolean;
  permissions: string[];
}

const LOCKED_SESSION_STORAGE_KEY = 'arka_session_locked';

// Strict in-memory session token (never stored in localStorage/sessionStorage)
let inMemorySessionToken: string | null = null;
let sessionLockedByUser = (() => {
  try {
    return typeof window !== 'undefined' && window.sessionStorage.getItem(LOCKED_SESSION_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
})();

export function setAuthToken(token: string | null): void {
  inMemorySessionToken = token && token.trim() ? token.trim() : null;
}

export async function getAuthToken(): Promise<string | null> {
  return inMemorySessionToken;
}

export function clearSessionToken(): void {
  inMemorySessionToken = null;
}

export function setSessionLockedByUser(locked: boolean): void {
  sessionLockedByUser = locked;
  try {
    if (typeof window !== 'undefined') {
      if (locked) {
        window.sessionStorage.setItem(LOCKED_SESSION_STORAGE_KEY, '1');
      } else {
        window.sessionStorage.removeItem(LOCKED_SESSION_STORAGE_KEY);
      }
    }
  } catch {
    // ignore storage errors
  }
}

export function isSessionLockedByUser(): boolean {
  if (sessionLockedByUser) return true;
  try {
    return typeof window !== 'undefined' && window.sessionStorage.getItem(LOCKED_SESSION_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function isDesktopAppRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.location.protocol === 'tauri:' ||
      window.location.protocol === 'file:' ||
      window.location.origin.includes('tauri') ||
      (window as any).__TAURI__ ||
      (window as any).__TAURI_INTERNALS__ ||
      (window as any).arkaDesktop ||
      (window as any).__ARKA_DESKTOP_MODE__
  );
}

function resolveAuthBaseUrl(customBaseUrl?: string): string {
  if (customBaseUrl && customBaseUrl.trim()) {
    return customBaseUrl.trim().replace(/\/+$/, '');
  }
  if (typeof window === 'undefined') return 'http://127.0.0.1:3000';
  const isDesktop = isDesktopAppRuntime();
  if (!isDesktop && window.location.origin.startsWith('http')) {
    return window.location.origin.replace(/\/+$/, '');
  }
  try {
    const saved = window.localStorage.getItem('arka_server_url');
    if (saved && saved.startsWith('http')) {
      return saved.trim().replace(/\/+$/, '');
    }
  } catch {
    // ignore
  }
  return 'http://127.0.0.1:4040';
}

export async function fetchAuthBootstrap(customBaseUrl?: string): Promise<AuthBootstrapInfo | null> {
  try {
    const baseUrl = resolveAuthBaseUrl(customBaseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.ok) {
      return {
        ok: true,
        restaurantName: String(data.restaurantName || 'سیستم رستورانی و حسابداری آرکا'),
        requireLoginOnStart: Boolean(data.requireLoginOnStart),
        isSeedOnly: Boolean(data.isSeedOnly),
        users: Array.isArray(data.users) ? data.users : [],
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function initTerminalSession(customBaseUrl?: string): Promise<{
  ok: boolean;
  token?: string;
  user?: AuthenticatedStaffUser;
  requirePin?: boolean;
  error?: string;
}> {
  try {
    const baseUrl = resolveAuthBaseUrl(customBaseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`${baseUrl}/api/auth/terminal-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    clearTimeout(timer);
    const data = await res.json().catch(() => null);
    if (res.status === 401) {
      inMemorySessionToken = null;
      return {
        ok: false,
        requirePin: true,
        error: data?.error || 'احراز هویت با رمز پرسنل الزامی است.',
      };
    }
    if (!res.ok || !data?.ok || !data?.token) {
      return {
        ok: false,
        error: data?.error || `خطا در شروع نشست ترمینال (${res.status})`,
      };
    }
    inMemorySessionToken = String(data.token);
    sessionLockedByUser = false;
    return {
      ok: true,
      token: inMemorySessionToken,
      user: data.user,
    };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || 'عدم دسترسی به سرور مرکزی',
    };
  }
}

export async function loginWithStaffPin(
  params: { userId?: number; username?: string; pin: string },
  customBaseUrl?: string
): Promise<{
  ok: boolean;
  token?: string;
  user?: AuthenticatedStaffUser;
  httpStatus?: number;
  noServerUsers?: boolean;
  error?: string;
}> {
  try {
    const baseUrl = resolveAuthBaseUrl(customBaseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(`${baseUrl}/api/auth/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        userId: params.userId,
        username: params.username,
        pin: params.pin,
      }),
      cache: 'no-store',
      signal: controller.signal,
    });
    clearTimeout(timer);
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok || !data?.token) {
      return {
        ok: false,
        httpStatus: res.status,
        noServerUsers: Boolean(data?.noServerUsers),
        error: data?.error || 'رمز عبور / کد پین وارد شده صحیح نیست.',
      };
    }
    inMemorySessionToken = String(data.token);
    setSessionLockedByUser(false);
    return {
      ok: true,
      token: inMemorySessionToken,
      user: data.user,
      httpStatus: res.status,
    };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || 'خطا در برقراری ارتباط با سرور',
    };
  }
}

export async function tryRefreshTerminalSessionIfAllowed(customBaseUrl?: string): Promise<string | null> {
  if (isSessionLockedByUser() || !isDesktopAppRuntime()) return null;
  const res = await initTerminalSession(customBaseUrl);
  if (res.ok && res.token) {
    return res.token;
  }
  return null;
}
