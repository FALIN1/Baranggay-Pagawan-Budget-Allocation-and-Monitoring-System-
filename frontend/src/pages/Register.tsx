import React, { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { ShieldCheck, Upload, AlertCircle, ArrowLeft, Eye, EyeOff } from 'lucide-react';
import pagawanSeal from '../assets/pagawan_seal.png';

export const Register: React.FC = () => {
  const { register: registerApi } = useAuth();
  const [serverError, setServerError] = useState<string | null>(null);
  const [isSuccess, setIsSuccess] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const { register, handleSubmit, watch, formState: { errors } } = useForm({
    defaultValues: {
      full_name: '',
      address: '',
      contact: '',
      email: '',
      username: '',
      password: '',
      confirm_password: ''
    }
  });

  const watchPassword = watch('password');

  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setSelectedFile(e.target.files[0]);
    }
  };

  const onSubmit = async (data: any) => {
    if (!selectedFile) {
      setServerError('A valid ID upload is required.');
      return;
    }

    setIsSubmitting(true);
    setServerError(null);

    const formData = new FormData();
    formData.append('full_name', data.full_name);
    formData.append('address', data.address);
    formData.append('contact', data.contact);
    formData.append('email', data.email || '');
    formData.append('username', data.username);
    formData.append('password', data.password);
    formData.append('valid_id', selectedFile);

    try {
      await registerApi(formData);
      setIsSuccess(true);
    } catch (err: any) {
      const msg = err.response?.data?.message || 'Registration failed. Please check details or upload size limit (max 10MB).';
      setServerError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isSuccess) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-md bg-white/90 backdrop-blur-md rounded-2xl shadow-xl border border-white/20 p-8 flex flex-col items-center text-center">
          <div className="w-16 h-16 bg-emerald-100 rounded-full flex items-center justify-center text-brand-primary mb-6">
            <ShieldCheck size={36} />
          </div>
          <h2 className="text-2xl font-bold text-brand-secondary mb-2">Registration Pending</h2>
          <p className="text-sm text-gray-600 mb-8 leading-relaxed">
            Your resident account registration was submitted successfully. Your credentials are now pending review and activation by the Barangay Captain or Treasurer.
          </p>
          <Link
            to="/login"
            className="w-full py-3 bg-brand-primary hover:bg-brand-primary/95 text-white font-bold rounded-lg shadow-md hover:shadow-lg transition-all duration-200 text-sm tracking-wide flex items-center justify-center gap-2"
          >
            <ArrowLeft size={16} />
            <span>Back to Login</span>
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-3 sm:px-4 py-6 sm:py-12">
      <div className="w-full max-w-lg bg-white/95 backdrop-blur-md rounded-2xl shadow-xl border border-white/20 p-4 sm:p-8">
        
        {/* Header */}
        <div className="flex flex-col items-center mb-5 sm:mb-6">
          <div className="w-36 h-36 sm:w-44 sm:h-44 rounded-full border-2 border-brand-primary bg-black overflow-hidden mb-3 shadow-md flex-shrink-0">
            <img 
              src={pagawanSeal} 
              alt="Barangay Pagawan Seal" 
              className="w-full h-full object-cover scale-[1.03] block"
            />
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-brand-secondary font-sans">Resident Registration</h2>
          <p className="text-[10px] sm:text-xs text-gray-500 font-semibold tracking-wider uppercase mt-1">Barangay Pagawan Portal</p>
        </div>

        {serverError && (
          <div className="mb-6 p-4 bg-red-50 border-l-4 border-red-500 rounded-r-lg text-sm text-red-700 flex items-start gap-3">
            <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
            <span>{serverError}</span>
          </div>
        )}

        <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
            {/* Full Name */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                Full Name
              </label>
              <input
                type="text"
                {...register('full_name', { required: 'Full name is required' })}
                placeholder="Juan Dela Cruz"
                className={`w-full px-3 py-2 bg-gray-55/50 border ${errors.full_name ? 'border-red-500' : 'border-gray-300'} rounded-lg text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary`}
              />
              {errors.full_name && <p className="text-[10px] text-red-500 mt-1 font-semibold">{errors.full_name.message}</p>}
            </div>

            {/* Contact Number */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                Contact Number
              </label>
              <input
                type="text"
                {...register('contact', { required: 'Contact number is required' })}
                placeholder="09171234567"
                className={`w-full px-3 py-2 bg-gray-55/50 border ${errors.contact ? 'border-red-500' : 'border-gray-300'} rounded-lg text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary`}
              />
              {errors.contact && <p className="text-[10px] text-red-500 mt-1 font-semibold">{errors.contact.message}</p>}
            </div>
          </div>

          {/* Address & Email */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                Barangay Address
              </label>
              <input
                type="text"
                {...register('address', { required: 'Address is required' })}
                placeholder="Purok, Street Name, Barangay Pagawan"
                className={`w-full px-3 py-2 bg-gray-55/50 border ${errors.address ? 'border-red-500' : 'border-gray-300'} rounded-lg text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary`}
              />
              {errors.address && <p className="text-[10px] text-red-500 mt-1 font-semibold">{errors.address.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                Email Address (for password recovery)
              </label>
              <input
                type="email"
                {...register('email', {
                  required: 'Email address is required',
                  pattern: { value: /^\S+@\S+\.\S+$/, message: 'Invalid email address' }
                })}
                placeholder="juan@example.com"
                className={`w-full px-3 py-2 bg-gray-55/50 border ${errors.email ? 'border-red-500' : 'border-gray-300'} rounded-lg text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary`}
              />
              {errors.email && <p className="text-[10px] text-red-500 mt-1 font-semibold">{errors.email.message}</p>}
            </div>
          </div>

          {/* Username */}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
              Desired Username
            </label>
            <input
              type="text"
              {...register('username', { 
                required: 'Username is required',
                minLength: { value: 4, message: 'Username must be at least 4 characters' }
              })}
              placeholder="juan_delacruz"
              className={`w-full px-3 py-2 bg-gray-55/50 border ${errors.username ? 'border-red-500' : 'border-gray-300'} rounded-lg text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary`}
            />
            {errors.username && <p className="text-[10px] text-red-500 mt-1 font-semibold">{errors.username.message}</p>}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
            {/* Password */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                Password
              </label>
              <div className="relative">
                <input
                  type={showPassword ? 'text' : 'password'}
                  {...register('password', { 
                    required: 'Password is required',
                    minLength: { value: 8, message: 'Password must be at least 8 characters' }
                  })}
                  placeholder="••••••"
                  className={`w-full pl-3 pr-10 py-2 bg-gray-55/50 border ${errors.password ? 'border-red-500' : 'border-gray-300'} rounded-lg text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary`}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(p => !p)}
                  className="absolute right-2.5 top-2 p-1 text-gray-400 hover:text-gray-700"
                  title={showPassword ? 'Hide password' : 'Reveal password'}
                >
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              {errors.password && <p className="text-[10px] text-red-500 mt-1 font-semibold">{errors.password.message}</p>}
            </div>

            {/* Confirm Password */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                Confirm Password
              </label>
              <div className="relative">
                <input
                  type={showConfirmPassword ? 'text' : 'password'}
                  {...register('confirm_password', { 
                    required: 'Confirm password is required',
                    validate: val => val === watchPassword || 'Passwords do not match'
                  })}
                  placeholder="••••••"
                  className={`w-full pl-3 pr-10 py-2 bg-gray-55/50 border ${errors.confirm_password ? 'border-red-500' : 'border-gray-300'} rounded-lg text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary`}
                />
                <button
                  type="button"
                  onClick={() => setShowConfirmPassword(p => !p)}
                  className="absolute right-2.5 top-2 p-1 text-gray-400 hover:text-gray-700"
                  title={showConfirmPassword ? 'Hide password' : 'Reveal password'}
                >
                  {showConfirmPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              {errors.confirm_password && <p className="text-[10px] text-red-500 mt-1 font-semibold">{errors.confirm_password.message}</p>}
            </div>
          </div>

          {/* Valid ID Upload */}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
              Upload Valid ID (Barangay ID, Voter ID, Driver License - PNG, JPG, PDF)
            </label>
            <div className="flex items-center justify-center w-full">
              <label className="flex flex-col items-center justify-center w-full h-28 border-2 border-gray-300 border-dashed rounded-lg cursor-pointer bg-gray-55/50 hover:bg-gray-100 transition-colors">
                <div className="flex flex-col items-center justify-center pt-5 pb-6">
                  <Upload className="w-8 h-8 text-gray-400 mb-2" />
                  <p className="text-xs text-gray-500 font-semibold">
                    {selectedFile ? selectedFile.name : 'Click to upload or drag & drop'}
                  </p>
                  <p className="text-[10px] text-gray-400">PNG, JPG, or PDF (Max 10MB)</p>
                </div>
                <input 
                  type="file" 
                  className="hidden" 
                  accept=".png,.jpg,.jpeg,.pdf"
                  onChange={onFileChange}
                />
              </label>
            </div>
          </div>

          {/* Submit Button */}
          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full py-3 mt-4 bg-brand-primary hover:bg-brand-primary/95 text-white font-bold rounded-lg shadow-md hover:shadow-lg transition-all duration-200 text-sm tracking-wide disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
          >
            {isSubmitting ? (
              <>
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                <span>Submitting Registration...</span>
              </>
            ) : (
              <span>Submit Registration</span>
            )}
          </button>
        </form>

        <div className="mt-6 text-center">
          <p className="text-xs text-gray-500 font-medium">
            Already have an account?{' '}
            <Link to="/login" className="text-brand-primary font-bold hover:underline">
              Sign In
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
};

export default Register;
