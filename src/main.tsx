import { Component, ErrorInfo, ReactNode, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { forceUpdateAndReloadApp } from './utils/pushNotifications';
import App from './App';

// Clean temporary cache-bust query parameter after a forced reload
if (typeof window !== 'undefined' && window.location.search.includes('_refresh=')) {
  try {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('_refresh');
    window.history.replaceState({}, '', cleanUrl.toString());
  } catch {
    // Ignore history errors
  }
}

// Recover automatically if a stale cached shell tries to import an older chunk
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', () => {
    try {
      const lastRecovery = Number(
        window.sessionStorage.getItem('motomandados_preload_recover') || '0'
      );
      if (Date.now() - lastRecovery > 30_000) {
        window.sessionStorage.setItem(
          'motomandados_preload_recover',
          String(Date.now())
        );
        void forceUpdateAndReloadApp();
      }
    } catch {
      window.location.reload();
    }
  });
}

// Tier 1 Google Maps Platform Client-Side Quota Defense (Demo/GHP Key)
(window as unknown as Record<string, unknown>).gm_authFailure = () => {
  window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
};

const origConsoleError = console.error;
console.error = (...args: unknown[]) => {
  origConsoleError.apply(console, args);
  const msg = args.map((a) => String(a)).join(' ');
  if (msg.includes('OverQuotaMapError') || msg.includes('QuotaExceededError')) {
    window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
  }
};

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class AppErrorBoundary extends Component<
  { children: ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message:
        error instanceof Error
          ? error.message
          : 'Error inesperado al iniciar la aplicación.',
    };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('Moto Mandados ErrorBoundary:', error, info.componentStack);
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="min-h-screen bg-slate-50 text-slate-900 flex items-center justify-center p-4">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl p-6 shadow-lg space-y-4 text-center">
          <h1 className="font-display text-lg font-bold text-slate-900">
            No se pudo abrir Moto Mandados
          </h1>
          <p className="text-xs text-slate-600 leading-relaxed">
            Ocurrió un error al cargar la sesión o la caché local. Recarga para limpiar archivos antiguos y abrir la versión actualizada.
          </p>
          {this.state.message && (
            <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-[11px] font-mono text-red-800 break-words text-left">
              {this.state.message}
            </div>
          )}
          <button
            type="button"
            onClick={() => void forceUpdateAndReloadApp()}
            className="w-full min-h-[44px] rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-sm font-semibold px-4 py-2.5 cursor-pointer"
          >
            Recargar App y Limpiar Caché
          </button>
        </div>
      </div>
    );
  }
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('No se encontró el contenedor principal de MotoSegura (#root).');
}

const root = createRoot(rootElement);
root.render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>
);
