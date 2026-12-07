import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import ErrorBoundary from './components/Common/ErrorBoundary';
import './index.css';

// Purge legacy CacheStorage caches cleanly when upgrading versions (keep SW controller consistent)
const CURRENT_APP_VERSION = '2.3.0-update-recovery';
try {
  sessionStorage.removeItem('arka_auto_recover_once');
  const storedVer = localStorage.getItem('arka_app_version');
  if (storedVer !== CURRENT_APP_VERSION) {
    localStorage.setItem('arka_app_version', CURRENT_APP_VERSION);
    if ('caches' in window) {
      caches.keys().then((keys) => {
        for (const key of keys) {
          if (key.includes('html-navigation') || key.includes('precache')) {
            caches.delete(key).catch(() => {});
          }
        }
      });
    }
  }
} catch {
  // ignore storage errors
}

const rootEl = document.getElementById('root');
if (rootEl) {
  try {
    (window as any).__ARKA_APP_MOUNTED__ = true;
    createRoot(rootEl).render(
      <StrictMode>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </StrictMode>
    );
  } catch (err: any) {
    (window as any).__ARKA_APP_MOUNTED__ = false;
    console.error('Arka mount error:', err);
  }
}
