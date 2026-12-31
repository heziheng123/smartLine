(() => {
  const key = 'smartline-appearance-v1';
  const modes = ['system', 'light', 'dark'];
  const accents = ['indigo', 'blue', 'teal'];
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  const listeners = new Set();

  function normalize(value) {
    return {
      mode: modes.includes(value?.mode) ? value.mode : 'light',
      accent: accents.includes(value?.accent) ? value.accent : 'indigo',
    };
  }

  function read(value) {
    try { return normalize(JSON.parse(value)); }
    catch { return normalize(null); }
  }

  function load() {
    try { return read(localStorage.getItem(key)); }
    catch { return normalize(null); }
  }

  let state;
  function apply(preferences) {
    const scheme = preferences.mode === 'system' ? (systemDark.matches ? 'dark' : 'light') : preferences.mode;
    if (state?.mode === preferences.mode && state.accent === preferences.accent && state.scheme === scheme) return;
    state = { ...preferences, scheme };
    root.dataset.theme = scheme;
    root.dataset.accent = preferences.accent;
    themeColor?.setAttribute('content', scheme === 'dark' ? '#15171d' : '#f5f5f7');
    for (const listener of listeners) listener();
  }

  apply(load());
  systemDark.addEventListener('change', () => {
    if (state.mode === 'system') apply(state);
  });
  window.addEventListener('storage', (event) => {
    if (event.storageArea === localStorage && (event.key === key || event.key === null)) apply(read(event.newValue));
  });

  window.smartLineAppearance = {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(patch) {
      const preferences = normalize({ ...state, ...patch });
      apply(preferences);
      try { localStorage.setItem(key, JSON.stringify(preferences)); } catch { /* session preference remains usable */ }
    },
  };
})();
