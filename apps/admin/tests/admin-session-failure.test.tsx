import { screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stubBootstrapNotFound() {
  return (url: string) => {
    if (url.includes('/api/dev/bootstrap')) return json({}, 404);
    return null;
  };
}

describe('Admin session lookup failures', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['/admin', '/admin/projects/prj_demo'])(
    'on %s shows a loading session state while session lookup is pending',
    async (path) => {
      const other = stubBootstrapNotFound();
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) return new Promise<Response>(() => {});
        const response = other(url);
        if (response) return Promise.resolve(response);
        return Promise.resolve(json({}, 404));
      });
      vi.stubGlobal('fetch', fetchMock);

      openAdmin(path);

      expect(await screen.findByText('Loading session…')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /sign in with github/i })).not.toBeInTheDocument();
      expect(screen.queryByTestId('admin-session-error')).not.toBeInTheDocument();
      expect(
        fetchMock.mock.calls.some(([input]) => String(input).includes('/api/ui/admin/projects')),
      ).toBe(false);
    },
  );

  it.each(['/admin', '/admin/projects/prj_demo'])(
    'on %s shows an accessible error with reload guidance when session lookup rejects (network failure)',
    async (path) => {
      const other = stubBootstrapNotFound();
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) return Promise.reject(new Error('Network down'));
        const response = other(url);
        if (response) return Promise.resolve(response);
        return Promise.resolve(json({}, 404));
      });
      vi.stubGlobal('fetch', fetchMock);

      openAdmin(path);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Could not confirm your session.');
      expect(screen.getByTestId('admin-session-error')).toHaveTextContent('Network down');
      expect(screen.getByTestId('admin-session-reload')).toHaveTextContent('RELOAD PAGE');
      expect(screen.getByText(/reload the page to try again/i)).toBeInTheDocument();
      expect(screen.queryByText('Loading session…')).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /sign in with github/i })).not.toBeInTheDocument();
      expect(screen.queryByTestId('admin-sign-in')).not.toBeInTheDocument();
      expect(
        fetchMock.mock.calls.some(([input]) => String(input).includes('/api/ui/admin/projects')),
      ).toBe(false);
      expect(
        fetchMock.mock.calls.some(([input]) => String(input).includes('/api/dev/bootstrap')),
      ).toBe(false);
    },
  );

  it.each(['/admin', '/admin/projects/prj_demo'])(
    'on %s shows an accessible error with reload guidance when session lookup returns malformed success',
    async (path) => {
      const other = stubBootstrapNotFound();
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) return Promise.resolve(json({ nope: true }));
        const response = other(url);
        if (response) return Promise.resolve(response);
        return Promise.resolve(json({}, 404));
      });
      vi.stubGlobal('fetch', fetchMock);

      openAdmin(path);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Could not confirm your session.');
      expect(screen.getByTestId('admin-session-error')).toHaveTextContent(
        'Invalid session response',
      );
      expect(screen.getByRole('button', { name: /reload page/i })).toBeInTheDocument();
      expect(screen.queryByText('Loading session…')).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /sign in with github/i })).not.toBeInTheDocument();
      expect(screen.queryByTestId('admin-sign-in')).not.toBeInTheDocument();
      await waitFor(() => {
        expect(
          fetchMock.mock.calls.some(([input]) => String(input).includes('/api/ui/admin/projects')),
        ).toBe(false);
      });
      expect(
        fetchMock.mock.calls.some(([input]) => String(input).includes('/api/dev/bootstrap')),
      ).toBe(false);
    },
  );

  it('keeps normal signed-out rendering for a valid signed-out session', async () => {
    const other = stubBootstrapNotFound();
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ui/session')) {
        return Promise.resolve(
          json({ authenticated: false, dogfood: false, oauth_configured: true }),
        );
      }
      const response = other(url);
      if (response) return Promise.resolve(response);
      return Promise.resolve(json({}, 404));
    });
    vi.stubGlobal('fetch', fetchMock);

    openAdmin('/admin');

    const signIn = await screen.findByTestId('admin-sign-in');
    expect(signIn).toHaveTextContent('SIGN IN WITH GITHUB');
    expect(signIn).toHaveAttribute('href', '/api/auth/github?redirect=%2Fadmin');
    expect(screen.queryByTestId('admin-session-error')).not.toBeInTheDocument();
    expect(screen.queryByText('Loading session…')).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([input]) => String(input).includes('/api/ui/admin/projects')),
    ).toBe(false);
  });
});
