import React from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import './styles.css';
import { App } from './App';
import { initAuth } from './auth';
import { ToastProvider } from './components/ui';

const root = createRoot(document.getElementById('root')!);

function Boot({ title, detail, onRetry }: { title: string; detail: string; onRetry?: () => void }) {
  return (
    <div className="boot" role="status">
      <h1>{title}</h1>
      <p>{detail}</p>
      {onRetry && <button type="button" className="btn primary" onClick={onRetry}>Try again</button>}
    </div>
  );
}

async function boot() {
  root.render(<Boot title="Signing in" detail="Checking your session…" />);
  if (!(await initAuth())) return; // redirecting to sign-in

  // Errors surface in the UI with a Retry button instead of silent retries.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 2000, refetchOnWindowFocus: true }, mutations: { retry: false } },
  });
  root.render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, '') || undefined}>
          <ToastProvider>
            <App />
          </ToastProvider>
        </BrowserRouter>
      </QueryClientProvider>
    </React.StrictMode>,
  );
}

boot().catch(e => {
  console.error(e);
  root.render(<Boot title="Could not start" detail={e instanceof Error ? e.message : String(e)} onRetry={() => location.assign(import.meta.env.BASE_URL)} />);
});
