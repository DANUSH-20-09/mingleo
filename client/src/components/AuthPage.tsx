import React, { useState, useEffect, useRef } from 'react';
import {
  Mail,
  Lock,
  User,
  Eye,
  EyeOff,
  ArrowRight,
  AlertCircle,
  CheckCircle2,
  RefreshCw,
  KeyRound,
} from 'lucide-react';
import { MingleoLogo } from './MingleoLogo';
import { useAuth } from '../context/AuthContext';

export const AuthPage: React.FC = () => {
  const {
    googleClientId,
    isGoogleConfigLoading,
    refreshGoogleConfig,
    login,
    signup,
    requestLoginOtp,
    requestPasswordReset,
    resetPassword,
    verifyOtp,
    loginWithGoogle,
    resendVerification,
    verifyEmail,
  } = useAuth();

  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [loginMethod, setLoginMethod] = useState<'password' | 'otp' | 'forgot'>('password');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [pendingOtp, setPendingOtp] = useState<{ email: string; purpose: 'verify' | 'login' | 'reset' } | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isGoogleLoading, setIsGoogleLoading] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const [isVerifyingOtp, setIsVerifyingOtp] = useState(false);
  const [isVerifyingLink, setIsVerifyingLink] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [unverifiedEmail, setUnverifiedEmail] = useState<string | null>(null);

  const googleBtnRef = useRef<HTMLDivElement | null>(null);
  const loginWithGoogleRef = useRef(loginWithGoogle);
  loginWithGoogleRef.current = loginWithGoogle;
  const initializedGoogleClientRef = useRef<string>('');

  useEffect(() => {
    const searchParams = new URLSearchParams(window.location.search);
    const hashStr = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
    const hashParams = new URLSearchParams(hashStr);

    const verifyToken = searchParams.get('verify_token');
    const queryEmail = searchParams.get('email');
    const tokenHash = searchParams.get('token_hash');
    const queryType = searchParams.get('type') || hashParams.get('type') || undefined;
    const accessToken = hashParams.get('access_token');
    const verifiedFlag = searchParams.get('verified');
    const verifyError = searchParams.get('verify_error') || hashParams.get('error_description');

    if (verifiedFlag === '1') {
      window.history.replaceState({}, '', window.location.pathname);
      setMode('login');
      if (queryEmail) setEmail(queryEmail);
      setUnverifiedEmail(null);
      setErrorMsg(null);
      setInfoMsg('Email verified successfully! You can now log in.');
      return;
    }

    if (verifyError) {
      window.history.replaceState({}, '', window.location.pathname);
      setMode('login');
      if (queryEmail) {
        setEmail(queryEmail);
        setUnverifiedEmail(queryEmail);
      }
      setInfoMsg(null);
      setErrorMsg(verifyError);
      return;
    }

    if ((verifyToken && queryEmail) || tokenHash || accessToken) {
      window.history.replaceState({}, '', window.location.pathname);
      if (queryEmail) setEmail(queryEmail);
      setIsVerifyingLink(true);
      setErrorMsg(null);
      setInfoMsg(null);

      verifyEmail({
        token: verifyToken || undefined,
        email: queryEmail || undefined,
        accessToken: accessToken || undefined,
        tokenHash: tokenHash || undefined,
        type: queryType,
      })
        .then(res => {
          setMode('login');
          if (res.email) setEmail(res.email);
          setUnverifiedEmail(null);
          setErrorMsg(null);
          setInfoMsg(res.message || 'Email verified successfully! You can now log in.');
        })
        .catch((err: any) => {
          setMode('login');
          if (queryEmail) setUnverifiedEmail(queryEmail);
          setInfoMsg(null);
          setErrorMsg(err?.message || 'Verification link is invalid or expired.');
        })
        .finally(() => {
          setIsVerifyingLink(false);
        });
    }
  }, [verifyEmail]);

  useEffect(() => {
    if (!googleClientId || !googleBtnRef.current) return;
    let isMounted = true;
    let scriptWatchdog: ReturnType<typeof setTimeout> | null = null;

    const initGoogleButton = () => {
      if (!isMounted) return;
      if (scriptWatchdog) {
        clearTimeout(scriptWatchdog);
        scriptWatchdog = null;
      }
      const g = (window as any).google;
      if (!g?.accounts?.id || !googleBtnRef.current) return;

      if (initializedGoogleClientRef.current !== googleClientId) {
        g.accounts.id.initialize({
          client_id: googleClientId,
          callback: async (response: { credential?: string }) => {
            if (!response?.credential) return;
            setErrorMsg(null);
            setInfoMsg(null);
            setIsGoogleLoading(true);
            try {
              await loginWithGoogleRef.current(response.credential);
            } catch (err: any) {
              setErrorMsg(err?.message || 'Google Sign-In failed. Please try again.');
            } finally {
              setIsGoogleLoading(false);
            }
          },
        });
        initializedGoogleClientRef.current = googleClientId;
      }

      const containerWidth = googleBtnRef.current.parentElement?.clientWidth || 340;
      const buttonWidth = Math.max(220, Math.min(340, containerWidth));
      googleBtnRef.current.innerHTML = '';
      g.accounts.id.renderButton(googleBtnRef.current, {
        theme: 'filled_black',
        size: 'large',
        shape: 'pill',
        width: buttonWidth,
        text: mode === 'signup' ? 'signup_with' : 'continue_with',
      });
    };

    if ((window as any).google?.accounts?.id) {
      initGoogleButton();
      return () => {
        isMounted = false;
      };
    }

    scriptWatchdog = setTimeout(() => {
      if (isMounted && !(window as any).google?.accounts?.id) {
        setErrorMsg('Google Sign-In script took too long to load. Disable ad/script blockers or use Email below.');
      }
    }, 15000);

    const existingScript = document.querySelector<HTMLScriptElement>('script[src="https://accounts.google.com/gsi/client"]');
    if (existingScript) {
      existingScript.addEventListener('load', initGoogleButton);
      return () => {
        isMounted = false;
        if (scriptWatchdog) clearTimeout(scriptWatchdog);
        existingScript.removeEventListener('load', initGoogleButton);
      };
    }

    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = initGoogleButton;
    script.onerror = () => {
      if (scriptWatchdog) clearTimeout(scriptWatchdog);
      if (isMounted) {
        setErrorMsg('Google Sign-In could not load right now. Please use Email below.');
      }
    };
    document.head.appendChild(script);
    return () => {
      isMounted = false;
      if (scriptWatchdog) clearTimeout(scriptWatchdog);
      script.onload = null;
      script.onerror = null;
    };
  }, [googleClientId, mode]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setInfoMsg(null);
    if (mode === 'signup' && name.trim().length < 2) {
      setErrorMsg('Please enter a display name (at least 2 characters).');
      return;
    }
    if (mode === 'signup' && password.trim().length < 6) {
      setErrorMsg('Password must be at least 6 non-space characters.');
      return;
    }
    setIsSubmitting(true);
    try {
      if (mode === 'signup') {
        const res = await signup(name.trim(), email.trim(), password);
        setUnverifiedEmail(res.email);
        setPendingOtp({ email: res.email, purpose: 'verify' });
        setOtpCode('');
        setEmail(res.email);
        setPassword('');
        setMode('login');
        setLoginMethod('password');
        setInfoMsg(res.message);
      } else if (loginMethod === 'otp') {
        const res = await requestLoginOtp(email.trim());
        setUnverifiedEmail(res.email);
        setPendingOtp({ email: res.email, purpose: 'login' });
        setOtpCode('');
        setEmail(res.email);
        setInfoMsg(res.message);
      } else if (loginMethod === 'forgot') {
        const res = await requestPasswordReset(email.trim());
        setUnverifiedEmail(res.email);
        setPendingOtp({ email: res.email, purpose: 'reset' });
        setOtpCode('');
        setNewPassword('');
        setEmail(res.email);
        setInfoMsg(res.message);
      } else {
        await login(email.trim(), password);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Authentication failed. Please try again.');
      if (err?.requiresVerification) {
        const target = err?.email || email.trim().toLowerCase();
        setUnverifiedEmail(target);
        setPendingOtp({ email: target, purpose: 'verify' });
      } else if (err?.otpEligible) {
        setLoginMethod('otp');
        setUnverifiedEmail(null);
      } else {
        setUnverifiedEmail(null);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVerifyOtpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetEmail = (pendingOtp?.email || unverifiedEmail || email).trim().toLowerCase();
    const purpose = pendingOtp?.purpose || 'verify';
    const cleanedOtp = otpCode.trim().replace(/\s+/g, '');
    if (!targetEmail || !/^\d{6}$/.test(cleanedOtp)) {
      setErrorMsg('Please enter the 6-digit numeric OTP code sent to your email.');
      return;
    }

    setErrorMsg(null);
    setInfoMsg(null);
    setIsVerifyingOtp(true);
    try {
      if (purpose === 'reset') {
        if (newPassword.trim().length < 6) {
          setErrorMsg('New password must be at least 6 non-space characters.');
          setIsVerifyingOtp(false);
          return;
        }
        const res = await resetPassword({ email: targetEmail, otp: cleanedOtp, newPassword });
        setOtpCode('');
        setNewPassword('');
        setPassword('');
        setPendingOtp(null);
        setUnverifiedEmail(null);
        setMode('login');
        setLoginMethod('password');
        setEmail(res.email || targetEmail);
        setInfoMsg(res.message || 'Password updated successfully! You can now sign in with your new password.');
      } else {
        const res = await verifyOtp({ email: targetEmail, otp: cleanedOtp, purpose });
        setOtpCode('');
        if (purpose === 'verify') {
          setPendingOtp(null);
          setUnverifiedEmail(null);
          setMode('login');
          setLoginMethod('password');
          setEmail(res.email || targetEmail);
          setInfoMsg(res.message || 'Email verified successfully! You can now log in.');
        }
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Invalid or expired OTP code.');
    } finally {
      setIsVerifyingOtp(false);
    }
  };

  const handleResendVerification = async () => {
    const targetEmail = (pendingOtp?.email || unverifiedEmail || email).trim();
    const purpose = pendingOtp?.purpose || 'verify';
    if (!targetEmail) {
      setErrorMsg('Please enter your email address first.');
      return;
    }
    setIsResending(true);
    setErrorMsg(null);
    try {
      const res = await resendVerification(targetEmail, purpose);
      setInfoMsg(res.message);
      if (res.alreadyVerified) {
        setUnverifiedEmail(null);
        setPendingOtp(null);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not resend verification OTP.');
    } finally {
      setIsResending(false);
    }
  };

  const handleFallbackGoogleClick = async () => {
    setErrorMsg(null);
    setInfoMsg(null);
    const cid = await refreshGoogleConfig();
    if (!cid) {
      setErrorMsg(
        'Google Sign-In is still connecting or unavailable on this server. Try again in a few seconds or sign in with Email below.'
      );
    }
  };

  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100 flex items-center justify-center p-4 relative overflow-hidden">
      <div className="absolute top-0 left-1/4 w-[480px] h-[480px] rounded-full bg-purple-600/15 blur-[140px] pointer-events-none" />
      <div className="absolute bottom-0 right-1/4 w-[480px] h-[480px] rounded-full bg-cyan-600/15 blur-[140px] pointer-events-none" />

      <div className="w-full max-w-md bg-[#0c1222]/95 border border-slate-800 rounded-3xl p-6 sm:p-8 shadow-2xl space-y-6 relative z-10 backdrop-blur-xl">
        {/* Brand Header */}
        <div className="text-center space-y-2">
          <div className="flex justify-center">
            <MingleoLogo size="lg" />
          </div>
          <h1 className="text-xl font-extrabold text-white tracking-tight">
            {mode === 'login' ? 'Welcome back' : 'Create your Mingleo account'}
          </h1>
          <p className="text-xs text-slate-400">
            {mode === 'login'
              ? 'Sign in to join live random video chat worldwide.'
              : 'Sign up in seconds to start meeting people worldwide.'}
          </p>
        </div>

        {/* Mode Switcher Tabs */}
        <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[#080d1a] border border-slate-800 text-xs font-bold">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => {
              setMode('login');
              setShowPassword(false);
              setErrorMsg(null);
            }}
            className={`py-2 rounded-lg transition-all ${
              mode === 'login'
                ? 'bg-gradient-to-r from-purple-600 to-cyan-600 text-white shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            Login
          </button>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => {
              setMode('signup');
              setShowPassword(false);
              setPendingOtp(null);
              setOtpCode('');
              setErrorMsg(null);
              setInfoMsg(null);
            }}
            className={`py-2 rounded-lg transition-all ${
              mode === 'signup'
                ? 'bg-gradient-to-r from-purple-600 to-cyan-600 text-white shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            Sign Up
          </button>
        </div>

        {isVerifyingLink && (
          <div className="p-3 rounded-xl bg-cyan-500/15 border border-cyan-500/40 text-cyan-200 text-xs flex items-center gap-2">
            <RefreshCw className="w-4 h-4 text-cyan-400 animate-spin shrink-0" />
            <span>Verifying your email address...</span>
          </div>
        )}

        {infoMsg && (
          <div className="p-3 rounded-xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-200 text-xs space-y-2">
            <div className="flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <span>{infoMsg}</span>
            </div>
            {unverifiedEmail && (
              <button
                type="button"
                disabled={isResending}
                onClick={handleResendVerification}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-100 font-semibold text-[11px] transition-colors disabled:opacity-60"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isResending ? 'animate-spin' : ''}`} />
                <span>{isResending ? 'Sending...' : 'Resend Verification Email'}</span>
              </button>
            )}
          </div>
        )}

        {errorMsg && (
          <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-200 text-xs space-y-2">
            <div className="flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
            {unverifiedEmail && (
              <button
                type="button"
                disabled={isResending}
                onClick={handleResendVerification}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/40 text-rose-100 font-semibold text-[11px] transition-colors disabled:opacity-60"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isResending ? 'animate-spin' : ''}`} />
                <span>{isResending ? 'Sending...' : 'Resend Verification Email'}</span>
              </button>
            )}
          </div>
        )}

        {pendingOtp && (
          <form
            onSubmit={handleVerifyOtpSubmit}
            className="p-4 rounded-2xl bg-[#080d1a] border border-cyan-500/40 space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-cyan-400 shrink-0" />
                <span className="text-xs font-bold text-white">
                  {pendingOtp.purpose === 'login'
                    ? 'Enter Login OTP'
                    : pendingOtp.purpose === 'reset'
                    ? 'Reset Password via OTP'
                    : 'Verify Your Email OTP'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPendingOtp(null);
                  setOtpCode('');
                }}
                className="text-[11px] text-slate-400 hover:text-white"
              >
                Back
              </button>
            </div>
            <p className="text-[11px] text-slate-400">
              Enter the 6-digit code sent to <span className="text-cyan-300 font-semibold">{pendingOtp.email}</span>
            </p>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={otpCode}
              onChange={e => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              aria-label="6-digit OTP verification code"
              className="w-full py-2.5 px-3 rounded-xl bg-[#0c1222] border border-slate-700 text-center font-mono text-lg tracking-[0.4em] text-cyan-300 placeholder-slate-600 focus:outline-none focus:border-cyan-400"
            />
            {pendingOtp.purpose === 'reset' && (
              <div className="space-y-1">
                <label className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">
                  New Password
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    minLength={6}
                    value={newPassword}
                    onChange={e => setNewPassword(e.target.value)}
                    placeholder="At least 6 characters"
                    className="w-full pl-10 pr-10 py-2.5 rounded-xl bg-[#0c1222] border border-slate-700 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-cyan-400"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(s => !s)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
                    aria-label="Toggle new password visibility"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>
            )}
            <button
              type="submit"
              disabled={isVerifyingOtp || otpCode.length !== 6 || (pendingOtp.purpose === 'reset' && newPassword.trim().length < 6)}
              className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-cyan-500 to-indigo-600 hover:from-cyan-400 hover:to-indigo-500 text-white font-extrabold text-xs shadow-lg shadow-cyan-500/20 flex items-center justify-center gap-2 transition-all disabled:opacity-50"
            >
              <span>
                {isVerifyingOtp
                  ? 'Verifying...'
                  : pendingOtp.purpose === 'login'
                  ? 'Verify OTP & Sign In'
                  : pendingOtp.purpose === 'reset'
                  ? 'Reset Password'
                  : 'Verify OTP'}
              </span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </form>
        )}

        {/* Continue with Google */}
        <div className="space-y-3">
          {googleClientId ? (
            <div className="space-y-2">
              <div ref={googleBtnRef} className="flex justify-center min-h-[44px]" />
              {isGoogleLoading && (
                <div className="text-center text-[11px] text-cyan-300 flex items-center justify-center gap-1.5">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Signing in with Google...</span>
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              disabled={isSubmitting || isGoogleConfigLoading || isGoogleLoading}
              onClick={handleFallbackGoogleClick}
              className="w-full py-2.5 px-4 rounded-xl bg-white hover:bg-slate-100 text-slate-900 font-bold text-xs sm:text-sm flex items-center justify-center gap-2.5 shadow transition-colors disabled:opacity-70"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  fill="#4285F4"
                  d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17z"
                />
                <path
                  fill="#34A853"
                  d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14z"
                />
                <path
                  fill="#EA4335"
                  d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96z"
                />
              </svg>
              <span>
                {isGoogleConfigLoading
                  ? 'Connecting Google Sign-In...'
                  : mode === 'signup'
                  ? 'Sign up with Google'
                  : 'Continue with Google'}
              </span>
            </button>
          )}

          <div className="flex items-center gap-3 text-[11px] text-slate-500">
            <span className="flex-1 h-px bg-slate-800" />
            <span>or with email</span>
            <span className="flex-1 h-px bg-slate-800" />
          </div>
        </div>

        {/* Email & Password Form */}
        <form onSubmit={handleSubmit} className="space-y-3.5">
          {mode === 'signup' && (
            <div className="space-y-1">
              <label className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">
                Display Name
              </label>
              <div className="relative">
                <User className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  autoComplete="name"
                  required
                  minLength={2}
                  maxLength={32}
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder="Enter your name"
                  className="w-full pl-10 pr-3 py-2.5 rounded-xl bg-[#080d1a] border border-slate-700/80 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-cyan-400"
                />
              </div>
            </div>
          )}

          <div className="space-y-1">
            <label className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">
              Email Address
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={e => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full pl-10 pr-3 py-2.5 rounded-xl bg-[#080d1a] border border-slate-700/80 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-cyan-400"
              />
            </div>
          </div>

          {(mode === 'signup' || loginMethod === 'password') && (
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">
                  Password
                </label>
                {mode === 'login' && (
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => {
                      setLoginMethod('forgot');
                      setPendingOtp(null);
                      setErrorMsg(null);
                      setInfoMsg(null);
                    }}
                    className="text-[11px] font-semibold text-cyan-400 hover:text-cyan-300 transition-colors"
                  >
                    Forgot Password?
                  </button>
                )}
              </div>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                  required
                  minLength={mode === 'signup' ? 6 : 1}
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  placeholder={mode === 'signup' ? 'At least 6 characters' : 'Enter password'}
                  className="w-full pl-10 pr-10 py-2.5 rounded-xl bg-[#080d1a] border border-slate-700/80 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-cyan-400"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(s => !s)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
                  aria-label="Toggle password visibility"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
          )}

          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-cyan-500 to-indigo-600 hover:from-cyan-400 hover:to-indigo-500 text-white font-extrabold text-xs sm:text-sm shadow-lg shadow-cyan-500/20 flex items-center justify-center gap-2 transition-all disabled:opacity-60"
          >
            <span>
              {isSubmitting
                ? 'Please wait...'
                : mode === 'signup'
                ? 'Create Account'
                : loginMethod === 'otp'
                ? 'Send Login OTP'
                : loginMethod === 'forgot'
                ? 'Send Reset OTP'
                : 'Sign In'}
            </span>
            <ArrowRight className="w-4 h-4" />
          </button>

          {mode === 'login' && (
            <div className="flex items-center justify-center gap-4 pt-1 flex-wrap">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => {
                  setLoginMethod(m => (m === 'password' ? 'otp' : 'password'));
                  setPendingOtp(null);
                  setErrorMsg(null);
                  setInfoMsg(null);
                }}
                className="text-[11px] font-semibold text-cyan-400 hover:text-cyan-300 transition-colors"
              >
                {loginMethod === 'password' ? 'Sign in with Email OTP instead' : 'Sign in with Password instead'}
              </button>
              {loginMethod === 'otp' && (
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => {
                    setLoginMethod('forgot');
                    setPendingOtp(null);
                    setErrorMsg(null);
                    setInfoMsg(null);
                  }}
                  className="text-[11px] font-semibold text-slate-400 hover:text-cyan-300 transition-colors"
                >
                  Forgot Password?
                </button>
              )}
            </div>
          )}
        </form>
      </div>
    </div>
  );
};
