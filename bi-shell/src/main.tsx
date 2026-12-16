import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './themes/styles.css';
import './studio/workbench.css';
import './studio/studio.css';
import { initializeAppearance } from './components/appearance';
import { initPlatformConnection } from './platform/bridge';
import { BoardDisplay } from './studio/BoardDisplay';
import { StudioApp } from './studio/StudioApp';

async function bootstrap() {
  initializeAppearance();
  const conn = await initPlatformConnection();
  if (conn.baseUrl || conn.token) {
    const origFetch = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('/api/')) {
        const headers = new Headers(init?.headers || {});
        if (conn.token && !headers.has('Authorization')) {
          headers.set('Authorization', `Bearer ${conn.token}`);
        }
        return origFetch(`${conn.baseUrl}${input}`, { ...init, headers });
      }
      return origFetch(input, init);
    };
  }

  const params = new URLSearchParams(window.location.search);
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      {params.get('display') === 'board' ? (
        <BoardDisplay projectId={params.get('project') || ''} documentId={params.get('document') || ''} />
      ) : (
        <StudioApp />
      )}
    </StrictMode>,
  );
}

void bootstrap();
