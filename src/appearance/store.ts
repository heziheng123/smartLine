import { useSyncExternalStore } from 'react';

export type AppearanceMode = 'system' | 'light' | 'dark';
export type AppearanceAccent = 'indigo' | 'blue' | 'teal';

interface AppearancePreferences {
  mode: AppearanceMode;
  accent: AppearanceAccent;
}

interface AppearanceSnapshot extends AppearancePreferences {
  scheme: 'light' | 'dark';
}

interface AppearanceStore {
  snapshot: () => AppearanceSnapshot;
  subscribe: (listener: () => void) => () => void;
  update: (patch: Partial<AppearancePreferences>) => void;
}

declare global {
  interface Window {
    smartLineAppearance: AppearanceStore;
  }
}

// The same store applies the initial theme before the browser paints the boot screen.
export function useAppearance() {
  const store = window.smartLineAppearance;
  return useSyncExternalStore(store.subscribe, store.snapshot);
}

export function setAppearance(patch: Partial<AppearancePreferences>) {
  window.smartLineAppearance.update(patch);
}
