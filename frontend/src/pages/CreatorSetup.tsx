import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../api';
import pagawanSeal from '../assets/pagawan_seal.png';
import { ShieldCheck, KeyRound, User as UserIcon, Mail, Lock, Eye, EyeOff, AlertCircle, CheckCircle2 } from 'lucide-react';

export const CreatorSetup: React.FC = () => {
  const navigate = useNavigate();
  const [checking, setChecking] = useState(true);
  const [initialized, setInitialized] = useState(false);

  const [bootstrapSecret, setBootstrapSecret] = useState('');
  const [fullName, setFullName] = useState('');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  useEffect(() => {
    api.get('/auth/creator/status')
      .then((res) => setInitialized(Boolean(res.data?.initialized)))
      .catch(() => setError('Unable to verify system initialization status.'))
      .finally(() => setChecking(false));
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.post('/auth/creator/bootstrap', {
        bootstrap_secret: bootstrapSecret,
        full_name: fullName.trim(),
        username: username.trim(),
        email: email.trim(),
        password,
        confirm_password: confirmPassword,
      });
      setSuccess(res.data?.message || 'Creator account initialized successfully.');
      setInitialized(true);
      setTimeout(() => navigate('/login'), 2200);
    } catch (err: any) {
      setError(err.response?.data?.message || 'Failed to initialize Creator account.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center px-3 sm:px-4 py-8">
      <div className="w-full max-w-md bg-white/95 backdrop-blur-md rounded-2xl shadow-xl border border-white/20 p-6 sm:p-8 flex flex-col items-center">
        <div className="w-24 h-24 rounded-full border-2 border-brand-primary bg-black overflow-hidden mb-3 shadow-md">
          <img src={pagawanSeal} alt="Barangay Pagawan Seal" className="w-full h-full object-cover scale-[1.03]" />
        </div>

        <h1 className="text-base sm:text-lg font-bold text-brand-secondary uppercase tracking-wide text-center">
          Creator One-Time Setup
        </h1>
        <p className="text-xs text-gray-500 text-center mt-1 mb-6">
          Barangay Pagawan Budget Allocation &amp; Monitoring System
        </p>

        {checking ? (
          <div className="py-8 flex flex-col items-center gap-3 text-xs text-gray-500">
            <div className="w-8 h-8 border-4 border-brand-primary border-t-transparent rounded-full animate-spin" />
            <span>Checking initialization status...</span>
          </div>
        ) : success ? (
          <div className="w-full space-y-4 text-center">
            <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl text-sm text-emerald-800 flex flex-col items-center gap-2">
              <CheckCircle2 className="w-8 h-8 text-emerald-600" />
              <p className="font-bold">{success}</p>
              <p className="text-xs text-emerald-700">Redirecting to login...</p>
            </div>
            <Link to="/login" className="inline-block text-xs font-bold text-brand-primary hover:underline">
              Go to Login
            </Link>
          </div>
        ) : initialized ? (
          <div className="w-full space-y-4 text-center">
            <div className="p-5 bg-gray-50 border border-gray-200 rounded-xl space-y-2">
              <ShieldCheck className="w-10 h-10 text-emerald-600 mx-auto" />
              <h2 className="text-sm font-bold text-gray-800">System Already Initialized</h2>
              <p className="text-xs text-gray-600 leading-relaxed">
                The single Creator account has already been established. One-time initialization is permanently disabled.
              </p>
            </div>
            <Link
              to="/login"
              className="inline-flex items-center justify-center w-full py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95"
            >
              Return to Login
            </Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="w-full space-y-4">
            {error && (
              <div className="p-3 bg-red-50 border-l-4 border-red-500 rounded-r-lg text-xs font-semibold text-red-700 flex items-start gap-2">
                <AlertCircle size={16} className="flex-shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">
                Bootstrap Secret
              </label>
              <div className="relative">
                <KeyRound className="absolute left-3 top-2.5 h-4 w-4 text-gray-400" />
                <input
                  type={showSecret ? 'text' : 'password'}
                  required
                  value={bootstrapSecret}
                  onChange={(e) => setBootstrapSecret(e.target.value)}
                  placeholder="Enter server CREATOR_BOOTSTRAP_SECRET"
                  className="w-full pl-9 pr-10 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
                />
                <button
                  type="button"
                  onClick={() => setShowSecret((p) => !p)}
                  className="absolute right-2.5 top-2 p-1 text-gray-400 hover:text-gray-700"
                >
                  {showSecret ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">
                Creator Full Name
              </label>
              <div className="relative">
                <UserIcon className="absolute left-3 top-2.5 h-4 w-4 text-gray-400" />
                <input
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Enter full name"
                  className="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">
                Username
              </label>
              <input
                type="text"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="Choose a unique username"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
              />
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">
                Email Address (for OTP Recovery)
              </label>
              <div className="relative">
                <Mail className="absolute left-3 top-2.5 h-4 w-4 text-gray-400" />
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="creator@example.com"
                  className="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">
                Password
              </label>
              <div className="relative">
                <Lock className="absolute left-3 top-2.5 h-4 w-4 text-gray-400" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="At least 8 characters (letters & numbers)"
                  className="w-full pl-9 pr-10 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((p) => !p)}
                  className="absolute right-2.5 top-2 p-1 text-gray-400 hover:text-gray-700"
                >
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">
                Confirm Password
              </label>
              <input
                type={showPassword ? 'text' : 'password'}
                required
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter password"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-2.5 bg-brand-primary hover:bg-brand-primary/95 text-white font-bold rounded-lg text-sm shadow-md disabled:opacity-50"
            >
              {submitting ? 'Initializing Creator...' : 'Initialize Creator Account'}
            </button>

            <div className="text-center pt-1">
              <Link to="/login" className="text-xs font-semibold text-gray-500 hover:text-gray-800">
                Back to Login
              </Link>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};

export default CreatorSetup;
