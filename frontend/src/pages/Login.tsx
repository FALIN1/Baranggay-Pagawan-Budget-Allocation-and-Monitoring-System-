import React, { useState } from 'react';
import { useForm } from 'react-hook-form';
import { useNavigate, Link } from 'react-router-dom';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import Modal from '../components/Modal';
import {
  Lock,
  User as UserIcon,
  AlertCircle,
  Eye,
  EyeOff,
  Mail,
  Smartphone,
  KeyRound,
  CheckCircle2,
  ShieldAlert
} from 'lucide-react';

interface RecoveryInfo {
  username: string;
  hasEmail: boolean;
  hasPhone: boolean;
  maskedEmail: string | null;
  maskedPhone: string | null;
  isLocked?: boolean;
}

export const Login: React.FC = () => {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [serverError, setServerError] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  // Lockout & Password Reset Modal state
  const [lockedUsername, setLockedUsername] = useState<string | null>(null);
  const [isResetModalOpen, setIsResetModalOpen] = useState(false);
  const [resetStep, setResetStep] = useState<'lookup' | 'channel' | 'verify'>('lookup');
  const [resetUsername, setResetUsername] = useState('');
  const [recoveryInfo, setRecoveryInfo] = useState<RecoveryInfo | null>(null);
  const [selectedChannel, setSelectedChannel] = useState<'email' | 'sms'>('sms');
  const [otpCode, setOtpCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmNewPassword, setShowConfirmNewPassword] = useState(false);
  const [resetLoading, setResetLoading] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetStatusMsg, setResetStatusMsg] = useState<string | null>(null);
  const [demoOtpInfo, setDemoOtpInfo] = useState<{ code: string; previewUrl?: string | null; channel: 'email' | 'sms' } | null>(null);

  const { register, handleSubmit, watch, setValue, formState: { errors } } = useForm({
    defaultValues: {
      username: '',
      password: ''
    }
  });

  const watchedUsername = watch('username');
  const isAccountLocked = Boolean(lockedUsername && watchedUsername.trim() === lockedUsername);

  const openResetFlow = (prefillInfo?: RecoveryInfo | null, usernameOverride?: string) => {
    const targetUser = (usernameOverride || watchedUsername || '').trim();
    setResetError(null);
    setResetStatusMsg(null);
    setDemoOtpInfo(null);
    setOtpCode('');
    setNewPassword('');
    setConfirmNewPassword('');
    setShowNewPassword(false);
    setShowConfirmNewPassword(false);
    setResetUsername(targetUser);

    if (prefillInfo) {
      setRecoveryInfo(prefillInfo);
      setSelectedChannel(prefillInfo.hasPhone ? 'sms' : 'email');
      setResetStep('channel');
    } else {
      setRecoveryInfo(null);
      setResetStep('lookup');
    }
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
          hasPhone: Boolean(respData?.hasPhone),
          maskedEmail: respData?.maskedEmail || null,
          maskedPhone: respData?.maskedPhone || null,
          isLocked: true
        };
        setRecoveryInfo(info);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleLookupAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetUsername.trim()) {
      setResetError('Please enter your username.');
      return;
    }
    setResetLoading(true);
    setResetError(null);
    try {
      const res = await api.post('/auth/forgot-password/lookup', { username: resetUsername.trim() });
      setRecoveryInfo(res.data);
      setSelectedChannel(res.data.hasPhone ? 'sms' : 'email');
      setResetStep('channel');
    } catch (err: any) {
      setResetError(err.response?.data?.message || 'Could not locate account.');
    } finally {
      setResetLoading(false);
    }
  };

  const handleSendCode = async () => {
    if (!recoveryInfo) return;
    setResetLoading(true);
    setResetError(null);
    setResetStatusMsg(null);
    setDemoOtpInfo(null);
    try {
      const res = await api.post('/auth/forgot-password/send-code', {
        username: recoveryInfo.username,
        channel: selectedChannel
      });
      setResetStatusMsg(res.data.message);
      if (res.data.deliveryMode === 'demo' && res.data.devCode) {
        setDemoOtpInfo({
          code: String(res.data.devCode),
          previewUrl: res.data.previewUrl || null,
          channel: selectedChannel
        });
      }
      setResetStep('verify');
    } catch (err: any) {
      setResetError(err.response?.data?.message || 'Failed to send verification code.');
    } finally {
      setResetLoading(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recoveryInfo) return;

    if (!otpCode.trim()) {
      setResetError('Please enter the 6-digit verification code.');
      return;
    }
    if (newPassword.length < 6) {
      setResetError('New password must be at least 6 characters.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setResetError('Passwords do not match.');
      return;
    }

    setResetLoading(true);
    setResetError(null);
    try {
      const res = await api.post('/auth/forgot-password/reset', {
        username: recoveryInfo.username,
        code: otpCode.trim(),
        new_password: newPassword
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
        <img
          src="/pagawan_seal.png"
          alt="Barangay Pagawan Seal"
          className="w-28 h-28 sm:w-36 sm:h-36 md:w-40 md:h-40 rounded-full border-2 border-brand-primary p-1 bg-white mb-3 sm:mb-4 shadow-lg object-contain"
        />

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
                onClick={() => openResetFlow(recoveryInfo, watchedUsername)}
                className="mt-1 w-full py-2 px-3 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-lg transition-colors flex items-center justify-center gap-2"
              >
                <KeyRound size={15} />
                <span>Change Password via Verification Code</span>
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

          {/* Forgot / Change Password quick link */}
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => openResetFlow(null, watchedUsername)}
              className="text-xs font-bold text-brand-primary hover:underline focus:outline-none"
            >
              Change / Reset Password?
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
        <div className="mt-8 text-center">
          <p className="text-xs text-gray-500 font-medium">
            New resident of Pagawan?{' '}
            <Link to="/register" className="text-brand-primary font-bold hover:underline">
              Register as Resident
            </Link>
          </p>
        </div>
      </div>

      {/* Password Reset / Account Unlock Modal */}
      <Modal
        isOpen={isResetModalOpen}
        onClose={() => setIsResetModalOpen(false)}
        title="Unlock Account &amp; Change Password"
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

          {/* Step 1: Enter Username */}
          {resetStep === 'lookup' && (
            <form onSubmit={handleLookupAccount} className="space-y-4">
              <p className="text-xs text-gray-600 leading-relaxed">
                Enter your account username to choose whether to receive a verification code via your registered mobile number or email address.
              </p>
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                  Username
                </label>
                <input
                  type="text"
                  value={resetUsername}
                  onChange={(e) => setResetUsername(e.target.value)}
                  placeholder="Enter your username (e.g. captain)"
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
                />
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
                  {resetLoading ? 'Checking...' : 'Continue'}
                </button>
              </div>
            </form>
          )}

          {/* Step 2: Choose SMS or Email */}
          {resetStep === 'channel' && recoveryInfo && (
            <div className="space-y-4">
              <p className="text-xs text-gray-600 leading-relaxed">
                Choose where to send the 6-digit verification code for account{' '}
                <strong className="text-gray-900">@{recoveryInfo.username}</strong>:
              </p>

              <div className="space-y-2.5">
                {/* Mobile Number (SMS) Option */}
                <label
                  className={`flex items-center gap-3 p-3.5 rounded-xl border-2 cursor-pointer transition-all ${
                    !recoveryInfo.hasPhone
                      ? 'opacity-50 cursor-not-allowed border-gray-200 bg-gray-50'
                      : selectedChannel === 'sms'
                      ? 'border-brand-primary bg-emerald-50/50'
                      : 'border-gray-200 hover:border-gray-300'
                  }`}
                >
                  <input
                    type="radio"
                    name="otp_channel"
                    value="sms"
                    disabled={!recoveryInfo.hasPhone}
                    checked={selectedChannel === 'sms'}
                    onChange={() => setSelectedChannel('sms')}
                    className="text-brand-primary focus:ring-brand-primary"
                  />
                  <Smartphone className="w-5 h-5 text-brand-primary flex-shrink-0" />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-bold text-gray-800">Send Code to Registered Mobile Number (SMS)</p>
                    <p className="text-[11px] text-gray-500">
                      {recoveryInfo.hasPhone ? recoveryInfo.maskedPhone : 'No mobile number registered on this account'}
                    </p>
                  </div>
                </label>

                {/* Email Option */}
                <label
                  className={`flex items-center gap-3 p-3.5 rounded-xl border-2 cursor-pointer transition-all ${
                    !recoveryInfo.hasEmail
                      ? 'opacity-50 cursor-not-allowed border-gray-200 bg-gray-50'
                      : selectedChannel === 'email'
                      ? 'border-brand-primary bg-emerald-50/50'
                      : 'border-gray-200 hover:border-gray-300'
                  }`}
                >
                  <input
                    type="radio"
                    name="otp_channel"
                    value="email"
                    disabled={!recoveryInfo.hasEmail}
                    checked={selectedChannel === 'email'}
                    onChange={() => setSelectedChannel('email')}
                    className="text-brand-primary focus:ring-brand-primary"
                  />
                  <Mail className="w-5 h-5 text-brand-primary flex-shrink-0" />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-bold text-gray-800">Send Code to Registered Email</p>
                    <p className="text-[11px] text-gray-500">
                      {recoveryInfo.hasEmail ? recoveryInfo.maskedEmail : 'No email address registered on this account'}
                    </p>
                  </div>
                </label>
              </div>

              <div className="flex justify-between items-center gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setResetStep('lookup')}
                  className="px-3 py-2 text-xs font-bold text-gray-500 hover:text-gray-800"
                >
                  Change Username
                </button>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setIsResetModalOpen(false)}
                    className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={resetLoading || (!recoveryInfo.hasEmail && !recoveryInfo.hasPhone) || (selectedChannel === 'email' && !recoveryInfo.hasEmail) || (selectedChannel === 'sms' && !recoveryInfo.hasPhone)}
                    onClick={handleSendCode}
                    className="px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50"
                  >
                    {resetLoading ? 'Sending...' : 'Send Verification Code'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Step 3: Verify Code & Set New Password */}
          {resetStep === 'verify' && recoveryInfo && (
            <form onSubmit={handleResetPassword} className="space-y-4">
              {demoOtpInfo && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="font-bold">Local / Demo {demoOtpInfo.channel === 'email' ? 'Email' : 'SMS'} Delivery</p>
                      <p className="text-[11px] text-amber-800">
                        External {demoOtpInfo.channel === 'email' ? 'SMTP' : 'SMS gateway'} credentials are not set in <code>backend/.env</code> yet.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setOtpCode(demoOtpInfo.code)}
                      className="px-2.5 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-[11px] font-bold flex-shrink-0"
                    >
                      Fill Code
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-white/80 px-3 py-2 rounded-lg border border-amber-200">
                    <span className="font-mono text-sm font-extrabold tracking-widest text-gray-900">
                      Code: {demoOtpInfo.code}
                    </span>
                    {demoOtpInfo.previewUrl && (
                      <a
                        href={demoOtpInfo.previewUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[11px] font-bold text-brand-primary hover:underline"
                      >
                        Open Test Email Inbox →
                      </a>
                    )}
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                  6-Digit Verification Code
                </label>
                <input
                  type="text"
                  maxLength={6}
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value)}
                  placeholder="Enter 6-digit code"
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm tracking-widest font-mono focus:outline-none focus:ring-2 focus:ring-brand-primary"
                />
              </div>

              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                  New Password
                </label>
                <div className="relative">
                  <input
                    type={showNewPassword ? 'text' : 'password'}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="At least 6 characters"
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

              <div className="flex justify-between items-center pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setResetError(null);
                    setResetStep('channel');
                  }}
                  className="text-xs font-bold text-brand-primary hover:underline"
                >
                  Resend / Change Method
                </button>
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
                    disabled={resetLoading}
                    className="px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50"
                  >
                    {resetLoading ? 'Updating...' : 'Change Password & Unlock'}
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      </Modal>
    </div>
  );
};

export default Login;
