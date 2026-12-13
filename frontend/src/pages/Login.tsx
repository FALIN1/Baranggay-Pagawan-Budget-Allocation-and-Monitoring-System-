import React, { useState, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { useNavigate, Link } from 'react-router-dom';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import Modal from '../components/Modal';
import pagawanSeal from '../assets/pagawan_seal.png';
import {
  Lock,
  User as UserIcon,
  AlertCircle,
  Eye,
  EyeOff,
  Mail,
  KeyRound,
  CheckCircle2,
  ShieldAlert
} from 'lucide-react';

interface RecoveryInfo {
  username: string;
  hasEmail: boolean;
  maskedEmail: string | null;
  isLocked?: boolean;
}

export const Login: React.FC = () => {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [serverError, setServerError] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  // Lockout & Email OTP Password Reset Modal state
  const [lockedUsername, setLockedUsername] = useState<string | null>(null);
  const [isResetModalOpen, setIsResetModalOpen] = useState(false);
  const [resetStep, setResetStep] = useState<'email' | 'verify' | 'reset'>('email');
  const [resetEmail, setResetEmail] = useState('');
  const [recoveryInfo, setRecoveryInfo] = useState<RecoveryInfo | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  const [creatorInitialized, setCreatorInitialized] = useState<boolean>(true);
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmNewPassword, setShowConfirmNewPassword] = useState(false);
  const [resetLoading, setResetLoading] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetStatusMsg, setResetStatusMsg] = useState<string | null>(null);

  useEffect(() => {
    api.get('/auth/creator/status')
      .then((res) => setCreatorInitialized(Boolean(res.data?.initialized)))
      .catch(() => setCreatorInitialized(true));
  }, []);

  useEffect(() => {
    const notice = sessionStorage.getItem('auth_status_notice');
    if (notice) {
      sessionStorage.removeItem('auth_status_notice');
      setServerError(notice);
    }
  }, []);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => {
      setResendCooldown(prev => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  const { register, handleSubmit, watch, setValue, formState: { errors } } = useForm({
    defaultValues: {
      username: '',
      password: ''
    }
  });

  const watchedUsername = watch('username');
  const isAccountLocked = Boolean(lockedUsername && watchedUsername.trim() === lockedUsername);

  const openResetFlow = (prefillInfo?: RecoveryInfo | null) => {
    setResetError(null);
    setResetStatusMsg(null);
    setResetEmail('');
    setOtpCode('');
    setResetToken('');
    setNewPassword('');
    setConfirmNewPassword('');
    setShowNewPassword(false);
    setShowConfirmNewPassword(false);
    setRecoveryInfo(prefillInfo || null);
    setResetStep('email');
    setIsResetModalOpen(true);
  };

  const onSubmit = async (data: any) => {
    setIsSubmitting(true);
    setServerError(null);
    setSuccessBanner(null);

    try {
      await login(data.username, data.password);
      setLockedUsername(null);

      // Route based on role
      const storedUser = localStorage.getItem('user');
      if (storedUser) {
        const u = JSON.parse(storedUser);
        if (u.role === 'resident') {
          navigate('/portal');
        } else {
          navigate('/admin/dashboard');
        }
      }
    } catch (err: any) {
      const respData = err.response?.data;
      const msg = respData?.message || 'Login failed. Please check your network or credentials.';
      setServerError(msg);

      if (err.response?.status === 423 || respData?.locked) {
        const uname = data.username.trim();
        setLockedUsername(uname);
        const info: RecoveryInfo = {
          username: uname,
          hasEmail: Boolean(respData?.hasEmail),
          maskedEmail: respData?.maskedEmail || null,
          isLocked: true
        };
        setRecoveryInfo(info);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRequestEmailOtp = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const cleanedEmail = resetEmail.trim();
    if (!cleanedEmail || !/^\S+@\S+\.\S+$/.test(cleanedEmail)) {
      setResetError('Please enter a valid registered email address.');
      return;
    }

    setResetLoading(true);
    setResetError(null);
    setResetStatusMsg(null);
    try {
      const res = await api.post('/auth/forgot-password', { email: cleanedEmail });
      setResetStatusMsg(res.data.message);
      setResendCooldown(res.data.cooldownSeconds || 60);
      setResetStep('verify');
    } catch (err: any) {
      const retryAfter = err.response?.data?.retryAfterSeconds || err.response?.data?.retryAfter;
      if (retryAfter) {
        setResendCooldown(retryAfter);
      }
      setResetError(err.response?.data?.message || 'Failed to send verification code.');
    } finally {
      setResetLoading(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedOtp = otpCode.trim();
    if (!/^\d{6}$/.test(cleanedOtp)) {
      setResetError('Please enter the 6-digit verification code sent to your email.');
      return;
    }

    setResetLoading(true);
    setResetError(null);
    try {
      const res = await api.post('/auth/verify-otp', {
        email: resetEmail.trim(),
        code: cleanedOtp
      });
      setResetToken(res.data.resetToken || '');
      setResetStatusMsg(res.data.message);
      setResetStep('reset');
    } catch (err: any) {
      setResetError(err.response?.data?.message || 'Invalid or expired verification code.');
    } finally {
      setResetLoading(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 8 || !/[A-Za-z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
      setResetError('Password must be at least 8 characters with letters and numbers.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setResetError('Passwords do not match.');
      return;
    }

    setResetLoading(true);
    setResetError(null);
    try {
      const res = await api.post('/auth/reset-password', {
        email: resetEmail.trim(),
        resetToken,
        newPassword,
        confirmPassword: confirmNewPassword
      });
      setIsResetModalOpen(false);
      setLockedUsername(null);
      setServerError(null);
      setValue('password', '');
      setSuccessBanner(res.data.message || 'Password updated! You can now log in.');
    } catch (err: any) {
      setResetError(err.response?.data?.message || 'Failed to reset password.');
    } finally {
      setResetLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center px-3 sm:px-4 py-6 sm:py-12">
      <div className="w-full max-w-md bg-white/95 backdrop-blur-md rounded-2xl shadow-xl border border-white/20 p-5 sm:p-8 flex flex-col items-center">
        {/* Barangay Seal */}
        <div className="w-40 h-40 sm:w-48 sm:h-48 md:w-52 md:h-52 rounded-full border-2 border-brand-primary bg-black overflow-hidden mb-3 sm:mb-4 shadow-lg flex-shrink-0">
          <img
            src={pagawanSeal}
            alt="Barangay Pagawan Seal"
            className="w-full h-full object-cover scale-[1.03] block"
          />
        </div>

        {/* Title */}
        <h2 className="text-base sm:text-lg font-bold text-brand-secondary text-center tracking-wide font-sans uppercase">
          BARANGAY PAGAWAN
        </h2>
        <p className="text-[11px] sm:text-xs font-semibold text-gray-500 mb-6 sm:mb-8 tracking-wider font-sans text-center">
          Budget Allocation &amp; Monitoring System
        </p>

        {/* Password Reset Success Banner */}
        {successBanner && (
          <div className="w-full mb-5 p-4 bg-emerald-50 border-l-4 border-emerald-500 rounded-r-lg text-sm text-emerald-800 flex items-start gap-3">
            <CheckCircle2 className="w-5 h-5 flex-shrink-0 mt-0.5 text-emerald-600" />
            <span>{successBanner}</span>
          </div>
        )}

        {/* Server Error / Lockout Alert */}
        {serverError && (
          <div className={`w-full mb-5 p-4 border-l-4 rounded-r-lg text-sm flex flex-col gap-2 ${
            isAccountLocked
              ? 'bg-amber-50 border-amber-500 text-amber-900'
              : 'bg-red-50 border-red-500 text-red-700'
          }`}>
            <div className="flex items-start gap-3">
              {isAccountLocked ? (
                <ShieldAlert className="w-5 h-5 flex-shrink-0 mt-0.5 text-amber-600" />
              ) : (
                <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
              )}
              <span>{serverError}</span>
            </div>
            {isAccountLocked && (
              <button
                type="button"
                onClick={() => openResetFlow(recoveryInfo)}
                className="mt-1 w-full py-2 px-3 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-lg transition-colors flex items-center justify-center gap-2"
              >
                <KeyRound size={15} />
                <span>Reset Password via Registered Email</span>
              </button>
            )}
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit(onSubmit)} className="w-full space-y-4 sm:space-y-5">
          {/* Username */}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5 sm:mb-2">
              Username
            </label>
            <div className="relative">
              <UserIcon className="absolute left-3 top-3 h-5 w-5 text-gray-400" />
              <input
                type="text"
                {...register('username', { required: 'Username is required' })}
                placeholder="Enter username"
                className={`w-full pl-10 pr-4 py-2.5 bg-gray-55/50 border ${errors.username ? 'border-red-500 ring-2 ring-red-100' : 'border-gray-300'} rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-primary focus:border-brand-primary text-base sm:text-sm`}
              />
            </div>
            {errors.username && (
              <p className="text-xs text-red-500 mt-1.5 font-semibold">{errors.username.message}</p>
            )}
          </div>

          {/* Password with Reveal/Hide Toggle */}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5 sm:mb-2">
              Password
            </label>
            <div className="relative">
              <Lock className="absolute left-3 top-3 h-5 w-5 text-gray-400" />
              <input
                type={showPassword ? 'text' : 'password'}
                {...register('password', { required: 'Password is required' })}
                disabled={isAccountLocked}
                placeholder="Enter password"
                className={`w-full pl-10 pr-11 py-2.5 bg-gray-55/50 border ${errors.password ? 'border-red-500 ring-2 ring-red-100' : 'border-gray-300'} rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-primary focus:border-brand-primary text-base sm:text-sm disabled:bg-gray-100 disabled:cursor-not-allowed`}
              />
              <button
                type="button"
                onClick={() => setShowPassword(prev => !prev)}
                className="absolute right-2.5 top-2.5 p-1 text-gray-400 hover:text-gray-700 focus:outline-none rounded"
                title={showPassword ? 'Hide password' : 'Reveal password'}
                aria-label={showPassword ? 'Hide password' : 'Reveal password'}
              >
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
            {errors.password && (
              <p className="text-xs text-red-500 mt-1.5 font-semibold">{errors.password.message}</p>
            )}
          </div>

          {/* Forgot Password quick link */}
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => openResetFlow(null)}
              className="text-xs font-bold text-brand-primary hover:underline focus:outline-none"
            >
              Forgot Password?
            </button>
          </div>

          {/* Submit Button */}
          <button
            type="submit"
            disabled={isSubmitting || isAccountLocked}
            className="w-full py-3 bg-brand-primary hover:bg-brand-primary/95 text-white font-bold rounded-lg shadow-md hover:shadow-lg transition-all duration-200 text-sm tracking-wide disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 min-h-[44px]"
          >
            {isSubmitting ? (
              <>
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                <span>Logging in...</span>
              </>
            ) : isAccountLocked ? (
              <span>Account Locked — Change Password Required</span>
            ) : (
              <span>Login</span>
            )}
          </button>
        </form>

        {/* Links */}
        <div className="mt-8 text-center space-y-2">
          <p className="text-xs text-gray-500 font-medium">
            New resident of Pagawan?{' '}
            <Link to="/register" className="text-brand-primary font-bold hover:underline">
              Register as Resident
            </Link>
          </p>
          {!creatorInitialized && (
            <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 font-medium">
              System awaiting first-time setup.{' '}
              <Link to="/creator-setup" className="font-bold underline hover:text-amber-900">
                Initialize Creator Account
              </Link>
            </p>
          )}
        </div>
      </div>

      {/* Email OTP Password Reset Modal */}
      <Modal
        isOpen={isResetModalOpen}
        onClose={() => setIsResetModalOpen(false)}
        title="Forgot Password — Email Verification"
        size="md"
      >
        <div className="space-y-4">
          {resetError && (
            <div className="p-3 bg-red-50 border-l-4 border-red-500 rounded-r-lg text-xs font-semibold text-red-700 flex items-start gap-2">
              <AlertCircle size={16} className="flex-shrink-0 mt-0.5" />
              <span>{resetError}</span>
            </div>
          )}

          {resetStatusMsg && (
            <div className="p-3 bg-emerald-50 border-l-4 border-emerald-500 rounded-r-lg text-xs font-semibold text-emerald-800 flex items-start gap-2">
              <CheckCircle2 size={16} className="flex-shrink-0 mt-0.5 text-emerald-600" />
              <span>{resetStatusMsg}</span>
            </div>
          )}

          {/* Step 1: Enter Registered Email Address */}
          {resetStep === 'email' && (
            <form onSubmit={handleRequestEmailOtp} className="space-y-4">
              <p className="text-xs text-gray-600 leading-relaxed">
                Enter your registered Gmail / email address to receive a 6-digit One-Time Password (OTP). The code expires in <strong>5 minutes</strong>.
              </p>
              {recoveryInfo?.isLocked && recoveryInfo.maskedEmail && (
                <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-[11px] text-amber-800 font-medium">
                  Locked account <strong>@{recoveryInfo.username}</strong> has registered email{' '}
                  <strong>{recoveryInfo.maskedEmail}</strong>. Enter that email address below.
                </div>
              )}
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                  Registered Email Address
                </label>
                <div className="relative">
                  <Mail className="absolute left-3 top-2.5 h-4 w-4 text-gray-400" />
                  <input
                    type="email"
                    required
                    value={resetEmail}
                    onChange={(e) => setResetEmail(e.target.value)}
                    placeholder="Enter your registered Gmail (e.g. name@gmail.com)"
                    className="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsResetModalOpen(false)}
                  className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={resetLoading || resendCooldown > 0}
                  className="px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50"
                >
                  {resetLoading
                    ? 'Sending OTP...'
                    : resendCooldown > 0
                    ? `Wait ${resendCooldown}s`
                    : 'Send Verification Code'}
                </button>
              </div>
            </form>
          )}

          {/* Step 2: Enter & Verify 6-Digit OTP */}
          {resetStep === 'verify' && (
            <form onSubmit={handleVerifyOtp} className="space-y-4">
              <p className="text-xs text-gray-600 leading-relaxed">
                Enter the 6-digit OTP sent to <strong>{resetEmail.trim()}</strong>. Check your Spam/Junk folder if it does not appear in your inbox within a minute.
              </p>

              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                  6-Digit Verification Code (OTP)
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="000000"
                  className="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-base tracking-[0.35em] font-mono text-center focus:outline-none focus:ring-2 focus:ring-brand-primary"
                />
              </div>

              <div className="flex flex-wrap justify-between items-center gap-2 pt-2">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    disabled={resetLoading || resendCooldown > 0}
                    onClick={() => handleRequestEmailOtp()}
                    className="text-xs font-bold text-brand-primary hover:underline disabled:text-gray-400 disabled:no-underline"
                  >
                    {resendCooldown > 0 ? `Resend Code (${resendCooldown}s)` : 'Resend Code'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setResetError(null);
                      setResetStatusMsg(null);
                      setResetStep('email');
                    }}
                    className="text-xs font-semibold text-gray-500 hover:text-gray-800"
                  >
                    Change Email
                  </button>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setIsResetModalOpen(false)}
                    className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={resetLoading || otpCode.trim().length !== 6}
                    className="px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50"
                  >
                    {resetLoading ? 'Verifying...' : 'Verify OTP'}
                  </button>
                </div>
              </div>
            </form>
          )}

          {/* Step 3: Create New Password */}
          {resetStep === 'reset' && (
            <form onSubmit={handleResetPassword} className="space-y-4">
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                  New Password
                </label>
                <div className="relative">
                  <input
                    type={showNewPassword ? 'text' : 'password'}
                    required
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="At least 8 chars (letters & numbers)"
                    className="w-full pl-3 pr-10 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
                  />
                  <button
                    type="button"
                    onClick={() => setShowNewPassword(p => !p)}
                    className="absolute right-2.5 top-2 p-1 text-gray-400 hover:text-gray-700"
                    title={showNewPassword ? 'Hide password' : 'Reveal password'}
                  >
                    {showNewPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                  Confirm New Password
                </label>
                <div className="relative">
                  <input
                    type={showConfirmNewPassword ? 'text' : 'password'}
                    required
                    value={confirmNewPassword}
                    onChange={(e) => setConfirmNewPassword(e.target.value)}
                    placeholder="Re-enter new password"
                    className="w-full pl-3 pr-10 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmNewPassword(p => !p)}
                    className="absolute right-2.5 top-2 p-1 text-gray-400 hover:text-gray-700"
                    title={showConfirmNewPassword ? 'Hide password' : 'Reveal password'}
                  >
                    {showConfirmNewPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsResetModalOpen(false)}
                  className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={resetLoading}
                  className="px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50"
                >
                  {resetLoading ? 'Saving...' : 'Save New Password'}
                </button>
              </div>
            </form>
          )}
        </div>
      </Modal>
    </div>
  );
};

export default Login;
