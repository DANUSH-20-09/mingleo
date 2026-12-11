import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { resolveApiBaseUrl } from '../config/constants';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  avatar?: string;
  provider: 'email' | 'google';
}

interface AuthContextType {
  user: AuthUser | null;
  token: string | null;
  isGuest: boolean;
  isAuthenticated: boolean;
  googleClientId: string;
  signup: (name: string, email: string, password: string) => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  loginWithGoogle: (credential: string) => Promise<void>;
  continueAsGuest: () => void;
  logout: () => void;
}

const AUTH_STORAGE_KEY = 'mingleo_auth_session';
const GUEST_DISMISSED_KEY = 'mingleo_auth_guest';

const AuthContext = createContext<AuthContextType | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AuthUser | null>(() => {
    try {
      const raw = localStorage.getItem(AUTH_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return parsed?.user || null;
      }
    } catch {}
    return null;
  });

  const [token, setToken] = useState<string | null>(() => {
    try {
      const raw = localStorage.getItem(AUTH_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return parsed?.token || null;
      }
    } catch {}
    return null;
  });

  const [isGuest, setIsGuest] = useState<boolean>(() => {
    return sessionStorage.getItem(GUEST_DISMISSED_KEY) === 'true';
  });

  const [googleClientId, setGoogleClientId] = useState<string>(() => {
    return ((import.meta as any).env?.VITE_GOOGLE_CLIENT_ID || '').trim();
  });

  const saveSession = useCallback((nextToken: string, nextUser: AuthUser) => {
    setToken(nextToken);
    setUser(nextUser);
    setIsGuest(false);
    sessionStorage.removeItem(GUEST_DISMISSED_KEY);
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ token: nextToken, user: nextUser }));
  }, []);

  useEffect(() => {
    const apiBase = resolveApiBaseUrl();
    if (!apiBase) return;

    fetch(`${apiBase}/api/auth/config`)
      .then(res => res.json())
      .then(data => {
        if (data?.googleClientId) {
          setGoogleClientId(String(data.googleClientId).trim());
        }
      })
      .catch(() => {});
  }, []);

  const signup = useCallback(
    async (name: string, email: string, password: string) => {
      const apiBase = resolveApiBaseUrl();
      const res = await fetch(`${apiBase}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Could not create account.');
      }
      saveSession(data.token, data.user);
    },
    [saveSession]
  );

  const login = useCallback(
    async (email: string, password: string) => {
      const apiBase = resolveApiBaseUrl();
      const res = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Invalid email or password.');
      }
      saveSession(data.token, data.user);
    },
    [saveSession]
  );

  const loginWithGoogle = useCallback(
    async (credential: string) => {
      const apiBase = resolveApiBaseUrl();
      const res = await fetch(`${apiBase}/api/auth/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Google Sign-In failed.');
      }
      saveSession(data.token, data.user);
    },
    [saveSession]
  );

  const continueAsGuest = useCallback(() => {
    setIsGuest(true);
    sessionStorage.setItem(GUEST_DISMISSED_KEY, 'true');
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
    setIsGuest(false);
    localStorage.removeItem(AUTH_STORAGE_KEY);
    sessionStorage.removeItem(GUEST_DISMISSED_KEY);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isGuest,
        isAuthenticated: !!user || isGuest,
        googleClientId,
        signup,
        login,
        loginWithGoogle,
        continueAsGuest,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
};
