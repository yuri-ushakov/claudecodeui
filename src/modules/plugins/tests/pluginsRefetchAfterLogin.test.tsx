import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthProvider, useAuth } from '@/modules/auth/context/AuthContext';
import { PluginsProvider, usePlugins } from '@/modules/plugins/context/PluginsContext';

/**
 * PluginsProvider is mounted outside ProtectedRoute. A page opened signed out
 * used to fetch /api/plugins once (401, empty list) and never again, so the
 * plugin tabs stayed missing after sign-in until a reload.
 */

const makeToken = () => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ userId: 1, username: 'u', iat, exp: iat + 86400 })}.sig`;
};

let requested: string[] = [];
// When set, /api/plugins waits for this gate (a slow reply of an old session).
let pluginsGate: Promise<void> | null = null;

function stubServer() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    requested.push(url);
    const hasToken = Boolean(localStorage.getItem('auth-token'));
    if (url === '/api/plugins') {
      if (pluginsGate) {
        await pluginsGate;
      }
      return hasToken
        ? new Response(JSON.stringify({ plugins: [{ name: 'hq-board', displayName: 'HQ Board' }] }), { status: 200 })
        : new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    }
    const body = url === '/api/auth/status'
      ? { needsSetup: false }
      : url === '/api/auth/login'
        ? { token: makeToken(), user: { id: 1, username: 'u' } }
        : url === '/api/user/onboarding-status'
          ? { hasCompletedOnboarding: true }
          : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
}

let authRef: ReturnType<typeof useAuth> | null = null;

function Probe() {
  authRef = useAuth();
  const { plugins } = usePlugins();
  return <div data-testid="plugins">{plugins.map((p) => p.name).join(',') || 'none'}</div>;
}

describe('PluginsProvider and sign-in', () => {
  beforeEach(() => {
    localStorage.clear();
    requested = [];
    authRef = null;
    pluginsGate = null;
    stubServer();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('does not load plugins signed out, loads them after login and clears them on logout', async () => {
    render(<AuthProvider><PluginsProvider><Probe /></PluginsProvider></AuthProvider>);

    await waitFor(() => expect(requested).toContain('/api/auth/status'));
    expect(requested).not.toContain('/api/plugins');
    expect(screen.getByTestId('plugins').textContent).toBe('none');

    await act(async () => {
      await authRef!.login('u', 'p');
    });
    await waitFor(() => expect(screen.getByTestId('plugins').textContent).toBe('hq-board'));
    expect(requested.filter((u) => u === '/api/plugins')).toHaveLength(1);

    act(() => authRef!.logout());
    await waitFor(() => expect(screen.getByTestId('plugins').textContent).toBe('none'));
  });

  it('ignores a late plugins reply that belongs to a session already signed out', async () => {
    let release!: () => void;
    pluginsGate = new Promise<void>((resolve) => { release = resolve; });
    render(<AuthProvider><PluginsProvider><Probe /></PluginsProvider></AuthProvider>);
    await waitFor(() => expect(requested).toContain('/api/auth/status'));

    await act(async () => {
      await authRef!.login('u', 'p');
    });
    await waitFor(() => expect(requested).toContain('/api/plugins'));

    // Sign out while the reply is in flight; the server still answers with
    // the old session's list (the token was read before sign-out).
    act(() => authRef!.logout());
    localStorage.setItem('auth-token', 'stale');
    await act(async () => {
      release();
      await pluginsGate;
    });
    localStorage.removeItem('auth-token');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId('plugins').textContent).toBe('none');
  });
});
