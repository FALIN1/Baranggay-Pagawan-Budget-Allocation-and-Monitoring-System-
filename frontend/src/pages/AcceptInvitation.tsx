import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import api from '../api';
import pagawanSeal from '../assets/pagawan_seal.png';
import { formatDate } from '../utils/formatters';
import { ShieldCheck, Lock, User as UserIcon, Eye, EyeOff, AlertCircle, CheckCircle2 } from 'lucide-react';

interface VerifiedInvite {
  role: string;
  role_label: string;
  full_name: string;
  email: string;
  expires_at: string;
}

export const AcceptInvitation: React.FC = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const token = searchParams.get('token') || '';

  const [verifying, setVerifying] = useState(true);
  const [invite, setInvite] = useState<VerifiedInvite | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setVerifyError('Missing invitation token in link.');
      setVerifying(false);
      return;
    }

    api.get(`/invitations/verify`, { params: { token } })
      .then((res) => {
        if (res.data?.valid) {
          setInvite(res.data);
        } else {
          setVerifyError(res.data?.message || 'Invitation is no longer valid.');
        }
      })
      .catch((err) => {
        setVerifyError(err.response?.data?.message || 'This invitation link is invalid, expired, or already used.');
      })
      .finally(() => setVerifying(false));
  }, [token]);

  const handleAccept = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);

    if (password !== confirmPassword) {
      setSubmitError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.post('/invitations/accept', {
        token,
        username: username.trim(),
        password,
        confirm_password: confirmPassword,
      });
      setSuccessMsg(res.data?.message || 'Account activated! Redirecting to login...');
      setTimeout(() => navigate('/login'), 2200);
    } catch (err: any) {
      setSubmitError(err.response?.data?.message || 'Failed to accept invitation.');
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
          Administrative Account Activation
        </h1>
        <p className="text-xs text-gray-500 text-center mt-1 mb-6">
          Barangay Pagawan Budget Allocation &amp; Monitoring System
        </p>

        {verifying ? (
          <div className="py-8 flex flex-col items-center gap-3 text-xs text-gray-500">
            <div className="w-8 h-8 border-4 border-brand-primary border-t-transparent rounded-full animate-spin" />
            <span>Verifying invitation link...</span>
          </div>
        ) : successMsg ? (
          <div className="w-full space-y-4 text-center">
            <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl text-sm text-emerald-800 flex flex-col items-center gap-2">
              <CheckCircle2 className="w-8 h-8 text-emerald-600" />
              <p className="font-bold">{successMsg}</p>
              <p className="text-xs text-emerald-700">Redirecting to login...</p>
            </div>
            <Link to="/login" className="inline-block text-xs font-bold text-brand-primary hover:underline">
              Proceed to Login
            </Link>
          </div>
        ) : verifyError || !invite ? (
          <div className="w-full space-y-4 text-center">
            <div className="p-5 bg-red-50 border border-red-200 rounded-xl space-y-2">
              <AlertCircle className="w-10 h-10 text-red-500 mx-auto" />
              <h2 className="text-sm font-bold text-red-800">Invitation Unavailable</h2>
              <p className="text-xs text-red-700 leading-relaxed">{verifyError}</p>
            </div>
            <Link
              to="/login"
              className="inline-flex items-center justify-center w-full py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95"
            >
              Go to Login
            </Link>
          </div>
        ) : (
          <form onSubmit={handleAccept} className="w-full space-y-4">
            <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl text-xs space-y-1">
              <div className="flex items-center gap-2 text-emerald-900 font-bold">
                <ShieldCheck size={16} className="text-emerald-700" />
                <span>Position: {invite.role_label}</span>
              </div>
              <p className="text-emerald-800">Official Name: <strong>{invite.full_name}</strong></p>
              <p className="text-emerald-800">Email: <strong>{invite.email}</strong></p>
              <p className="text-[11px] text-emerald-700">Expires: {formatDate(invite.expires_at)}</p>
            </div>

            {submitError && (
              <div className="p-3 bg-red-50 border-l-4 border-red-500 rounded-r-lg text-xs font-semibold text-red-700 flex items-start gap-2">
                <AlertCircle size={16} className="flex-shrink-0 mt-0.5" />
                <span>{submitError}</span>
              </div>
            )}

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">
                Choose Username
              </label>
              <div className="relative">
                <UserIcon className="absolute left-3 top-2.5 h-4 w-4 text-gray-400" />
                <input
                  type="text"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="Enter your preferred username"
                  className="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">
                Set Password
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
              {submitting ? 'Activating Account...' : 'Activate Administrator Account'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

export default AcceptInvitation;
