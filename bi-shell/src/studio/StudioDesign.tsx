import { useSyncExternalStore, type ReactNode } from 'react';
import { PrismProvider, type PrismConfig } from '@crackrammer/prism-design-react';
import '@crackrammer/prism-design-react/styles.css';
import { accents, currentAppearance, subscribeAppearance } from '../components/appearance';

const config: PrismConfig = {
  version: 1,
  variables: {
    height: 34,
    radius: 8,
    gap: 10,
    light: { surface: '#ffffff', text: '#212328', muted: '#666c76', border: '#dcdfe4' },
    dark: { surface: '#212327', text: '#eeeff2', muted: '#abaeb9', border: '#41444a' },
  },
};

export function StudioDesign({ children }: { children: ReactNode }) {
  const { look, mode } = useSyncExternalStore(subscribeAppearance, currentAppearance);
  return (
    <PrismProvider
      config={config}
      locale="zh-CN"
      mode={mode}
      accent={accents[look.accent][mode === 'dark' ? 2 : 1]}
      fontSize={look.fontSize}
      density={look.density === 'compact' ? 'compact' : 'default'}
    >
      {children}
    </PrismProvider>
  );
}
