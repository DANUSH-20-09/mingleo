import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { resolveApiBaseUrl } from '../config/constants';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  avatar?: string;
  provider: 'email' | 'google';
  emailVerified?: boolean;
}

export interface SignupResult {
  requiresVerification: boolean;
  email: string;
  message: string;
}

export class AuthRequestError extends Error {
  requiresVerification?: boolean;
  otpEligible?: boolean;
  email?: string;

  constructor(
    message: string,
    opts?: { requiresVerification?: boolean; otpEligible?: boolean; email?: string }
  ) {
    super(message);
    this.name = 'AuthRequestError';
    this.requiresVerification = opts?.requiresVerification;
    this.otpEligible = opts?.otpEligible;
    this.email = opts?.email;
  }
}

interface AuthContextType {
  user: AuthUser | null;
  token: string | null;
  isAuthenticated: boolean;
  googleClientId: string;
  isGoogleConfigLoading: boolean;
  refreshGoogleConfig: () => Promise<string>;
  signup: (name: string, email: string, password: string) => Promise<SignupResult>;
  login: (email: string, password: string) => Promise<void>;
  requestLoginOtp: (email: string) => Promise<{ sent: boolean; email: string; message: string }>;
  requestPasswordReset: (email: string) => Promise<{ sent: boolean; email: string; message: string }>;
  resetPassword: (params: {
    email: string;
    otp: string;
    newPassword: string;
  }) => Promise<{ reset: boolean; email: string; message: string }>;
  verifyOtp: (params: {
    email: string;
    otp: string;
    purpose?: 'verify' | 'login';
  }) => Promise<{ verified: boolean; email?: string; message: string }>;
  loginWithGoogle: (credential: string) => Promise<void>;
  resendVerification: (
    email: string,
    purpose?: 'verify' | 'login' | 'reset'
  ) => Promise<{ sent?: boolean; alreadyVerified?: boolean; email?: string; message: string }>;
  verifyEmail: (params: {
    token?: string;
    email?: string;
    accessToken?: string;
    tokenHash?: string;
    type?: string;
  }) => Promise<{ verified: boolean; email?: string; message: string }>;
  logout: () => void;
}

const AUTH_STORAGE_KEY = 'mingleo_auth_session';
const UNVERIFIED_LOGIN_ERROR = 'Please verify your email before logging in.';

const AuthContext = createContext<AuthContextType | null>(null);
const inFlightVerifyRequests = new Map<string, Promise<{ verified: boolean; email?: string; message: string }>>();

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs: number = 20000
): Promise<Response> {
  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort);
    }
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err: any) {
    if (timedOut) {
      throw new Error('Server is taking longer than expected to respond. Please try again in a moment.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

function readStoredVerifiedSession(): { token: string; user: AuthUser } | null {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.token && parsed?.user && parsed.user.emailVerified === true) {
      return { token: parsed.token, user: parsed.user };
    }
    localStorage.removeItem(AUTH_STORAGE_KEY);
  } catch {}
  return null;
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AuthUser | null>(() => readStoredVerifiedSession()?.user || null);

  const [token, setToken] = useState<string | null>(() => readStoredVerifiedSession()?.token || null);

  const [googleClientId, setGoogleClientId] = useState<string>(() => {
    return ((import.meta as any).env?.VITE_GOOGLE_CLIENT_ID || '').trim();
  });
  const [isGoogleConfigLoading, setIsGoogleConfigLoading] = useState<boolean>(() => {
    return !((import.meta as any).env?.VITE_GOOGLE_CLIENT_ID || '').trim();
  });

  const refreshGoogleConfig = useCallback(async (signal?: AbortSignal): Promise<string> => {
    const apiBase = resolveApiBaseUrl();
    if (!apiBase) {
      setIsGoogleConfigLoading(false);
      return '';
    }
    setIsGoogleConfigLoading(true);
    try {
      const res = await fetchWithTimeout(`${apiBase}/api/auth/config`, { signal }, 15000);
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const cid = String(data?.googleClientId || '').trim();
        if (cid) {
          setGoogleClientId(cid);
          return cid;
        }
      }
      return '';
    } catch {
      return '';
    } finally {
      setIsGoogleConfigLoading(false);
    }
  }, []);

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
    if (!apiBase) {
      setIsGoogleConfigLoading(false);
      return;
    }
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    refreshGoogleConfig(controller.signal).then(cid => {
      if (!cid && !controller.signal.aborted) {
        retryTimer = setTimeout(() => {
          void refreshGoogleConfig(controller.signal);
        }, 2500);
      }
    });

    const startupToken = initialTokenRef.current;
    if (startupToken) {
      fetchWithTimeout(
        `${apiBase}/api/auth/me`,
        {
          headers: { Authorization: `Bearer ${startupToken}` },
          signal: controller.signal,
        },
        15000
      )
        .then(async res => {
          if (res.status === 401 || res.status === 403) {
            logout();
            return;
          }
          if (res.ok) {
            const data = await res.json().catch(() => null);
            if (data?.user && data.user.emailVerified === true) {
              saveSession(startupToken, data.user);
            } else {
              logout();
            }
          }
        })
        .catch(() => {});
    }

    return () => {
      controller.abort();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [logout, refreshGoogleConfig, saveSession]);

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
        if (parsed?.token && parsed?.user && parsed.user.emailVerified === true) {
          setToken(parsed.token);
          setUser(parsed.user);
        } else {
          setToken(null);
          setUser(null);
        }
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
    async (name: string, email: string, password: string): Promise<SignupResult> => {
      const trimmedName = name.trim();
      const trimmedEmail = email.trim().toLowerCase();
      if (trimmedName.length < 2) {
        throw new Error('Please enter a display name (at least 2 characters).');
      }
      if (password.trim().length < 6) {
        throw new Error('Password must be at least 6 non-space characters.');
      }
      const apiBase = resolveApiBaseUrl();
      const res = await fetchWithTimeout(
        `${apiBase}/api/auth/signup`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: trimmedName, email: trimmedEmail, password }),
        },
        30000
      );
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new AuthRequestError(data?.error || `Could not create account (HTTP ${res.status}).`, {
          requiresVerification: Boolean(data?.requiresVerification),
          email: data?.email || trimmedEmail,
        });
      }
      if (!data?.requiresVerification || data?.verificationMethod !== 'otp') {
        throw new Error(data?.error || 'Server did not confirm OTP dispatch. Please try again.');
      }
      return {
        requiresVerification: true,
        email: data?.email || trimmedEmail,
        message:
          data?.message ||
          'Verification OTP sent! Enter the 6-digit code sent to your email before logging in.',
      };
    },
    []
  );

  const login = useCallback(
    async (email: string, password: string) => {
      const normalizedEmail = email.trim().toLowerCase();
      const apiBase = resolveApiBaseUrl();
      const res = await fetchWithTimeout(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: normalizedEmail, password }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new AuthRequestError(data?.error || `Invalid email or password (HTTP ${res.status}).`, {
          requiresVerification: Boolean(data?.requiresVerification) || res.status === 403,
          otpEligible: Boolean(data?.otpEligible),
          email: data?.email || normalizedEmail,
        });
      }
      if (!data?.token || data?.user?.emailVerified !== true) {
        throw new AuthRequestError(UNVERIFIED_LOGIN_ERROR, {
          requiresVerification: true,
          email: data?.user?.email || normalizedEmail,
        });
      }
      saveSession(data.token, data.user);
    },
    [saveSession]
  );

  const requestLoginOtp = useCallback(async (email: string) => {
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) {
      throw new Error('Please enter your email address.');
    }
    const apiBase = resolveApiBaseUrl();
    const res = await fetchWithTimeout(`${apiBase}/api/auth/request-login-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: normalizedEmail }),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok) {
      throw new Error(data?.error || `Could not send login OTP (HTTP ${res.status}).`);
    }
    return {
      sent: Boolean(data?.sent),
      email: data?.email || normalizedEmail,
      message: data?.message || 'Login OTP sent! Enter the 6-digit code sent to your email.',
    };
  }, []);

  const verifyOtp = useCallback(
    async ({ email, otp, purpose = 'verify' }: { email: string; otp: string; purpose?: 'verify' | 'login' }) => {
      const normalizedEmail = email.trim().toLowerCase();
      const cleanedOtp = otp.trim().replace(/\s+/g, '');
      const apiBase = resolveApiBaseUrl();
      const res = await fetchWithTimeout(
        `${apiBase}/api/auth/verify-otp`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: normalizedEmail, otp: cleanedOtp, purpose }),
        },
        30000
      );
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new Error(data?.error || `Invalid or expired OTP code (HTTP ${res.status}).`);
      }
      if (data?.token && data?.user?.emailVerified === true) {
        saveSession(data.token, data.user);
      }
      return {
        verified: Boolean(data?.verified),
        email: data?.email || normalizedEmail,
        message: data?.message || 'Email verified successfully! Signing you in...',
      };
    },
    [saveSession]
  );

  const loginWithGoogle = useCallback(
    async (credential: string) => {
      const apiBase = resolveApiBaseUrl();
      const res = await fetchWithTimeout(
        `${apiBase}/api/auth/google`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ credential }),
        },
        20000
      );
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new Error(data?.error || `Google Sign-In failed (HTTP ${res.status}).`);
      }
      if (!data?.token || !data?.user) {
        throw new Error('Google Sign-In did not return a valid session.');
      }
      saveSession(data.token, { ...data.user, emailVerified: true });
    },
    [saveSession]
  );

  const resendVerification = useCallback(async (email: string, purpose: 'verify' | 'login' | 'reset' = 'verify') => {
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) {
      throw new Error('Please enter your email address first.');
    }
    const apiBase = resolveApiBaseUrl();
    const res = await fetchWithTimeout(
      `${apiBase}/api/auth/resend-verification`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: normalizedEmail, purpose }),
      },
      30000
    );
    const data = await parseJsonSafe(res);
    if (!res.ok) {
      throw new Error(data?.error || `Could not resend verification email (HTTP ${res.status}).`);
    }
    if (!data?.sent && !data?.alreadyVerified) {
      throw new Error(data?.error || 'Email provider did not confirm OTP delivery.');
    }
    return {
      sent: Boolean(data?.sent),
      alreadyVerified: Boolean(data?.alreadyVerified),
      email: data?.email || normalizedEmail,
      message: data?.message || 'Verification OTP resent! Check your email for the 6-digit code.',
    };
  }, []);

  const verifyEmail = useCallback(
    async (params: {
      token?: string;
      email?: string;
      accessToken?: string;
      tokenHash?: string;
      type?: string;
    }) => {
      const key = JSON.stringify(params);
      const existingPromise = inFlightVerifyRequests.get(key);
      if (existingPromise) {
        return existingPromise;
      }

      const promise = (async () => {
        const apiBase = resolveApiBaseUrl();
        const res = await fetchWithTimeout(`${apiBase}/api/auth/verify-email`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
        const data = await parseJsonSafe(res);
        if (!res.ok) {
          throw new Error(data?.error || `Email verification failed (HTTP ${res.status}).`);
        }
        if (data?.token && data?.user?.emailVerified === true) {
          saveSession(data.token, data.user);
        }
        return {
          verified: Boolean(data?.verified),
          email: data?.email,
          message: data?.message || 'Email verified successfully!',
        };
      })();

      inFlightVerifyRequests.set(key, promise);
      try {
        return await promise;
      } finally {
        setTimeout(() => inFlightVerifyRequests.delete(key), 30_000);
      }
    },
    [saveSession]
  );

  const requestPasswordReset = useCallback(async (email: string) => {
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) {
      throw new Error('Please enter your email address.');
    }
    const apiBase = resolveApiBaseUrl();
    const res = await fetchWithTimeout(
      `${apiBase}/api/auth/forgot-password`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: normalizedEmail }),
      },
      30000
    );
    const data = await parseJsonSafe(res);
    if (!res.ok) {
      throw new Error(data?.error || `Could not send reset OTP (HTTP ${res.status}).`);
    }
    return {
      sent: Boolean(data?.sent),
      email: data?.email || normalizedEmail,
      message: data?.message || 'Password reset OTP sent! Check your email for the 6-digit code.',
    };
  }, []);

  const resetPassword = useCallback(
    async ({ email, otp, newPassword }: { email: string; otp: string; newPassword: string }) => {
      const normalizedEmail = email.trim().toLowerCase();
      const cleanedOtp = otp.trim().replace(/\s+/g, '');
      if (newPassword.trim().length < 6) {
        throw new Error('New password must be at least 6 non-space characters.');
      }
      const apiBase = resolveApiBaseUrl();
      const res = await fetchWithTimeout(`${apiBase}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: normalizedEmail, otp: cleanedOtp, newPassword }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new Error(data?.error || `Password reset failed (HTTP ${res.status}).`);
      }
      return {
        reset: Boolean(data?.reset),
        email: data?.email || normalizedEmail,
        message: data?.message || 'Password updated successfully! You can now sign in with your new password.',
      };
    },
    []
  );

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isAuthenticated: Boolean(user && token && user.emailVerified === true),
        googleClientId,
        isGoogleConfigLoading,
        refreshGoogleConfig,
        signup,
        login,
        requestLoginOtp,
        requestPasswordReset,
        resetPassword,
        verifyOtp,
        loginWithGoogle,
        resendVerification,
        verifyEmail,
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
