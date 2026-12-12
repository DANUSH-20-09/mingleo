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
  isAuthenticated: boolean;
  googleClientId: string;
  signup: (name: string, email: string, password: string) => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  loginWithGoogle: (credential: string) => Promise<void>;
  logout: () => void;
}

const AUTH_STORAGE_KEY = 'mingleo_auth_session';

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

  const [googleClientId, setGoogleClientId] = useState<string>(() => {
    return ((import.meta as any).env?.VITE_GOOGLE_CLIENT_ID || '').trim();
  });

  const saveSession = useCallback((nextToken: string, nextUser: AuthUser) => {
    setToken(nextToken);
    setUser(nextUser);
    try {
      localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ token: nextToken, user: nextUser }));
    } catch {
      // Ignore restricted storage write errors
    }
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
    try {
      localStorage.removeItem(AUTH_STORAGE_KEY);
    } catch {
      // Ignore restricted storage errors
    }
  }, []);

  const initialTokenRef = React.useRef<string | null>(token);

  useEffect(() => {
    const apiBase = resolveApiBaseUrl();
    if (!apiBase) return;
    const controller = new AbortController();

    fetch(`${apiBase}/api/auth/config`, { signal: controller.signal })
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (data?.googleClientId) {
          setGoogleClientId(String(data.googleClientId).trim());
        }
      })
      .catch(() => {});

    const startupToken = initialTokenRef.current;
    if (startupToken) {
      fetch(`${apiBase}/api/auth/me`, {
        headers: { Authorization: `Bearer ${startupToken}` },
        signal: controller.signal,
      })
        .then(async res => {
          if (res.status === 401) {
            logout();
            return;
          }
          if (res.ok) {
            const data = await res.json().catch(() => null);
            if (data?.user) {
              setUser(data.user);
            }
          }
        })
        .catch(() => {});
    }

    return () => controller.abort();
  }, [logout]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== AUTH_STORAGE_KEY) return;
      if (!e.newValue) {
        setToken(null);
        setUser(null);
        return;
      }
      try {
        const parsed = JSON.parse(e.newValue);
        setToken(parsed?.token || null);
        setUser(parsed?.user || null);
      } catch {
        setToken(null);
        setUser(null);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const parseJsonSafe = async (res: Response): Promise<any> => {
    try {
      return await res.json();
    } catch {
      return null;
    }
  };

  const signup = useCallback(
    async (name: string, email: string, password: string) => {
      const trimmedName = name.trim();
      const trimmedEmail = email.trim();
      if (trimmedName.length < 2) {
        throw new Error('Please enter a display name (at least 2 characters).');
      }
      if (password.trim().length < 6) {
        throw new Error('Password must be at least 6 non-space characters.');
      }
      const apiBase = resolveApiBaseUrl();
      const res = await fetch(`${apiBase}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmedName, email: trimmedEmail, password }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new Error(data?.error || `Could not create account (HTTP ${res.status}).`);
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
        body: JSON.stringify({ email: email.trim(), password }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new Error(data?.error || `Invalid email or password (HTTP ${res.status}).`);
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
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new Error(data?.error || `Google Sign-In failed (HTTP ${res.status}).`);
      }
      saveSession(data.token, data.user);
    },
    [saveSession]
  );

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isAuthenticated: !!user && !!token,
        googleClientId,
        signup,
        login,
        loginWithGoogle,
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
