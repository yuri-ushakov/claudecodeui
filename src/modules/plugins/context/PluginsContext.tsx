import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useOptionalAuth } from '@/modules/auth/context/AuthContext';
import { api, readApiErrorMessage } from '@/shared/api';
import type { Plugin } from '@/shared/types';
import { invalidateToolRendererModules } from '@/modules/plugins/tool-renderers/loadToolRendererModule';


type PluginsContextValue = {
  plugins: Plugin[];
  loading: boolean;
  pluginsError: string | null;
  refreshPlugins: () => Promise<void>;
  installPlugin: (url: string) => Promise<{ success: boolean; error?: string }>;
  uninstallPlugin: (name: string) => Promise<{ success: boolean; error?: string }>;
  updatePlugin: (name: string) => Promise<{ success: boolean; error?: string }>;
  togglePlugin: (name: string, enabled: boolean) => Promise<{ success: boolean; error: string | null }>;
};

const PluginsContext = createContext<PluginsContextValue | null>(null);

export function usePlugins() {
  const context = useContext(PluginsContext);
  if (!context) {
    throw new Error('usePlugins must be used within a PluginsProvider');
  }
  return context;
}

/** Like usePlugins, for components that also render outside the provider (exports, tests): no plugins there. */
export function useOptionalPlugins(): Plugin[] {
  return useContext(PluginsContext)?.plugins ?? NO_PLUGINS;
}
const NO_PLUGINS: Plugin[] = [];

/** Mounted by the app root so the plugins and project-workspace modules can read and mutate installed plugins through usePlugins. */
export function PluginsProvider({ children }: { children: ReactNode }) {
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [loading, setLoading] = useState(true);
  const [pluginsError, setPluginsError] = useState<string | null>(null);
  // Bumped on every sign-in/sign-out: a reply to a request of an earlier
  // session must not restore or overwrite the current session's list.
  const sessionGeneration = useRef(0);

  const refreshPlugins = useCallback(async () => {
    const generation = sessionGeneration.current;
    try {
      const res = await api.plugins.list();
      if (generation !== sessionGeneration.current) {
        return;
      }
      if (res.ok) {
        const data = await res.json();
        setPlugins(data.plugins || []);
        setPluginsError(null);
      } else {
        let errorMessage = `Failed to fetch plugins (${res.status})`;
        try {
          const data = await res.json();
          errorMessage = readApiErrorMessage(data) ?? errorMessage;
        } catch {
          errorMessage = res.statusText || errorMessage;
        }
        setPluginsError(errorMessage);
      }
    } catch (err) {
      if (generation !== sessionGeneration.current) {
        return;
      }
      const message = err instanceof Error ? err.message : 'Failed to fetch plugins';
      setPluginsError(message);
      console.error('[Plugins] Failed to fetch plugins:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  // The provider sits outside ProtectedRoute, so a page opened signed out gets
  // a 401 here; refetch once a user signs in and drop the list on sign-out.
  // Without an AuthProvider (tests) the list is fetched once, as before.
  const auth = useOptionalAuth();
  const sessionKey = auth ? (auth.user ? String(auth.user.id ?? auth.user.username) : null) : 'no-auth';
  useEffect(() => {
    sessionGeneration.current += 1;
    if (sessionKey === null) {
      setPlugins([]);
      setPluginsError(null);
      setLoading(false);
      return;
    }
    void refreshPlugins();
  }, [refreshPlugins, sessionKey]);

  const installPlugin = useCallback(async (url: string) => {
    try {
      const res = await api.plugins.install(url);
      const data = await res.json();
      if (res.ok) {
        await refreshPlugins();
        return { success: true };
      }
      return { success: false, error: readApiErrorMessage(data) ?? 'Install failed' };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : 'Install failed' };
    }
  }, [refreshPlugins]);

  const uninstallPlugin = useCallback(async (name: string) => {
    try {
      const res = await api.plugins.uninstall(name);
      const data = await res.json();
      if (res.ok) {
        invalidateToolRendererModules(name);
        await refreshPlugins();
        return { success: true };
      }
      return { success: false, error: readApiErrorMessage(data) ?? 'Uninstall failed' };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : 'Uninstall failed' };
    }
  }, [refreshPlugins]);

  const updatePlugin = useCallback(async (name: string) => {
    try {
      const res = await api.plugins.update(name);
      const data = await res.json();
      if (res.ok) {
        invalidateToolRendererModules(name);
        await refreshPlugins();
        return { success: true };
      }
      return { success: false, error: readApiErrorMessage(data) ?? 'Update failed' };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : 'Update failed' };
    }
  }, [refreshPlugins]);

  const togglePlugin = useCallback(async (name: string, enabled: boolean): Promise<{ success: boolean; error: string | null }> => {
    try {
      const res = await api.plugins.toggle(name, enabled);
      if (!res.ok) {
        let errorMessage = `Toggle failed (${res.status})`;
        try {
          const data = await res.json();
          errorMessage = readApiErrorMessage(data) ?? errorMessage;
        } catch {
          // response body wasn't JSON, use status text
          errorMessage = res.statusText || errorMessage;
        }
        return { success: false, error: errorMessage };
      }
      await refreshPlugins();
      return { success: true, error: null };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : 'Toggle failed' };
    }
  }, [refreshPlugins]);

  // Built once per change: an inline object would re-render every consumer on
  // any render of this provider.
  const value = useMemo(
    () => ({ plugins, loading, pluginsError, refreshPlugins, installPlugin, uninstallPlugin, updatePlugin, togglePlugin }),
    [installPlugin, loading, plugins, pluginsError, refreshPlugins, togglePlugin, uninstallPlugin, updatePlugin],
  );

  return (
    <PluginsContext.Provider value={value}>
      {children}
    </PluginsContext.Provider>
  );
}
