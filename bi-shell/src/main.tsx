import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import './themes/styles.css';
import './studio/workbench.css';
import './studio/studio.css';
import { initializeAppearance } from './components/appearance';
import { initPlatformConnection } from './platform/bridge';
import { StudioDesign } from './studio/StudioDesign';

const StudioApp = lazy(() => import('./studio/StudioApp').then((m) => ({ default: m.StudioApp })));
const BoardDisplay = lazy(() => import('./studio/BoardDisplay').then((m) => ({ default: m.BoardDisplay })));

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
        <Suspense fallback={<div role="status">正在加载看板…</div>}>
          <BoardDisplay projectId={params.get('project') || ''} documentId={params.get('document') || ''} />
        </Suspense>
      ) : (
        <StudioDesign>
          <Suspense fallback={<div role="status">正在加载工作区…</div>}>
            <StudioApp />
          </Suspense>
        </StudioDesign>
      )}
    </StrictMode>,
  );
}

void bootstrap();
