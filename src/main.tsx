import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import ErrorBoundary from './components/Common/ErrorBoundary';
import './index.css';

// Auto-purge stale Service Worker caches and CacheStorage if version updated
const CURRENT_APP_VERSION = '2.0.0';
try {
  const storedVer = localStorage.getItem('arka_app_version');
  if (storedVer !== CURRENT_APP_VERSION) {
    localStorage.setItem('arka_app_version', CURRENT_APP_VERSION);

    // Unregister all old service workers
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistrations().then((registrations) => {
        for (const registration of registrations) {
          registration.unregister().catch(() => {});
        }
      });
    }

    // Purge window.caches
    if ('caches' in window) {
      caches.keys().then((keys) => {
        for (const key of keys) {
          caches.delete(key).catch(() => {});
        }
      });
    }
  }
} catch {
  // ignore storage errors
}

try {
  (window as any).__ARKA_APP_MOUNTED__ = true;
  sessionStorage.removeItem('arka_auto_recover_once');
} catch {
  // ignore storage errors
}

const rootEl = document.getElementById('root');
if (rootEl) {
  try {
    createRoot(rootEl).render(
      <StrictMode>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </StrictMode>
    );
  } catch (err: any) {
    const titleEl = document.getElementById('arka-boot-title');
    const descEl = document.getElementById('arka-boot-desc');
    const btnEl = document.getElementById('arka-boot-retry');
    if (titleEl) titleEl.textContent = 'خطا در اجرای رابط کاربری';
    if (descEl) descEl.textContent = err?.message || 'لطفاً صفحه را بازنشانی کنید.';
    if (btnEl) {
      btnEl.style.display = 'inline-block';
      btnEl.onclick = () => window.location.replace(window.location.pathname + '?_v=' + Date.now());
    }
  }
}
