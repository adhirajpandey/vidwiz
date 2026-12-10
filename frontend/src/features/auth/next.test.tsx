// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { HelmetProvider } from 'react-helmet-async';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authApi } from '../../api';
import LoginPage from './LoginPage';
import SignupPage from './SignupPage';
import { authPath, safeNext } from './next';

vi.mock('../../components/GoogleSignInButton', () => ({ default: () => null }));
vi.mock('../../hooks/useNotify', () => ({ useNotify: () => ({ error: vi.fn() }) }));
vi.mock('../../lib/authUtils', () => ({ setToken: vi.fn() }));
vi.mock('../../api', async original => ({ ...await original<typeof import('../../api')>(), authApi: { login: vi.fn(), register: vi.fn() } }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const NEXT = '/s/AbC_12-xYz9?save=1';

function Location() {
  const location = useLocation();
  return <p data-testid="location">{location.pathname + location.search}</p>;
}

function setup(entry: string) {
  render(<HelmetProvider><MemoryRouter initialEntries={[entry]}>
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/signup" element={<SignupPage />} />
      <Route path="*" element={<Location />} />
    </Routes>
  </MemoryRouter></HelmetProvider>);
}

describe('next passthrough', () => {
  it('keeps next when moving from sign-up to log in and back', () => {
    setup(`/signup?next=${encodeURIComponent(NEXT)}`);
    const login = screen.getByRole('link', { name: 'Log in' });
    expect(login.getAttribute('href')).toBe(`/login?next=${encodeURIComponent(NEXT)}`);
    fireEvent.click(login);
    expect(screen.getByRole('link', { name: 'Create an account' }).getAttribute('href'))
      .toBe(`/signup?next=${encodeURIComponent(NEXT)}`);
  });

  it('returns to next after logging in', async () => {
    vi.mocked(authApi.login).mockResolvedValue({ token: 'token' } as Awaited<ReturnType<typeof authApi.login>>);
    setup(`/login?next=${encodeURIComponent(NEXT)}`);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'someone@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect((await screen.findByTestId('location')).textContent).toBe(NEXT);
  });

  it('links plainly without a next path, or with one that leaves the app', () => {
    setup('/login?next=%2F%2Fevil.example');
    expect(screen.getByRole('link', { name: 'Create an account' }).getAttribute('href')).toBe('/signup');
  });
});

describe('safeNext', () => {
  it('accepts in-app paths only', () => {
    expect(safeNext('/s/AbC_12-xYz9?save=1')).toBe('/s/AbC_12-xYz9?save=1');
    for (const value of [null, '', 'https://evil.example', '//evil.example', '/\\evil.example', 'library']) {
      expect(safeNext(value)).toBeNull();
    }
    expect(authPath('/signup', null)).toBe('/signup');
  });
});
