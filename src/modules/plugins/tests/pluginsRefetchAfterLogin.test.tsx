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

function stubServer() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    requested.push(url);
    const hasToken = Boolean(localStorage.getItem('auth-token'));
    if (url === '/api/plugins') {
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
});
