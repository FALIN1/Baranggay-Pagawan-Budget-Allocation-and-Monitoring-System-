import React, { createContext, useContext, useState, useEffect } from 'react';
import api from '../api';
import { User } from '../types';
import { setCacheUserScope, clearAllCache } from '../utils/aipCache';

interface AuthContextType {
  user: User | null;
  token: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  login: (username: string, password: string) => Promise<void>;
  register: (formData: FormData) => Promise<void>;
  logout: () => void;
  updateProfile: (data: Partial<User> & { password?: string }) => Promise<void>;
  refetchUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('token'));
  const [user, setUser] = useState<User | null>(() => {
    try {
      const raw = localStorage.getItem('user');
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });
  // Only block initial render if we have a token without a cached user shell
  const [isLoading, setIsLoading] = useState<boolean>(() => {
    const hasToken = Boolean(localStorage.getItem('token'));
    const hasCachedUser = Boolean(localStorage.getItem('user'));
    return hasToken && !hasCachedUser;
  });

  const refetchUser = async () => {
    try {
      const res = await api.get('/auth/me');
      const resolvedUser = res.data?.user || res.data || null;
      if (resolvedUser && resolvedUser.id) {
        setCacheUserScope(resolvedUser.id, resolvedUser.role);
        setUser(resolvedUser);
        localStorage.setItem('user', JSON.stringify(resolvedUser));
      } else {
        logout();
      }
    } catch {
      logout();
    }
  };

  useEffect(() => {
    const initAuth = async () => {
      const storedToken = localStorage.getItem('token');
      if (!storedToken) {
        setIsLoading(false);
        return;
      }
      try {
        const res = await api.get('/auth/me');
        const resolvedUser = res.data?.user || res.data || null;
        if (resolvedUser && resolvedUser.id) {
          setUser(resolvedUser);
          setToken(storedToken);
          setCacheUserScope(resolvedUser.id, resolvedUser.role);
          localStorage.setItem('user', JSON.stringify(resolvedUser));
        } else {
          logout();
        }
      } catch (err) {
        console.error('Session restoration failed:', err);
        logout();
      } finally {
        setIsLoading(false);
      }
    };

    initAuth();
  }, []);

  // Periodic & focus-based session verification so suspended/deleted accounts are automatically logged out
  useEffect(() => {
    if (!token || !user?.id) return;
    let active = true;

    const verifySession = () => {
      if (!active || !localStorage.getItem('token')) return;
      api.get('/auth/me').catch(() => {
        // Interceptor handles suspension/deletion notice and redirect to /login
      });
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        verifySession();
      }
    };

    window.addEventListener('focus', verifySession);
    document.addEventListener('visibilitychange', handleVisibility);
    const intervalId = window.setInterval(verifySession, 15000);

    return () => {
      active = false;
      window.removeEventListener('focus', verifySession);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.clearInterval(intervalId);
    };
  }, [token, user?.id]);

  const login = async (username: string, password: string) => {
    setIsLoading(true);
    try {
      const res = await api.post('/auth/login', { username, password });
      const { token: receivedToken, user: receivedUser } = res.data;
      
      localStorage.setItem('token', receivedToken);
      localStorage.setItem('user', JSON.stringify(receivedUser));
      
      setCacheUserScope(receivedUser?.id, receivedUser?.role);
      setToken(receivedToken);
      setUser(receivedUser);
    } catch (err) {
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const register = async (formData: FormData) => {
    setIsLoading(true);
    try {
      await api.post('/auth/register', formData, {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
      });
    } catch (err) {
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const logout = () => {
    const activeToken = localStorage.getItem('token');
    if (activeToken) {
      api.post('/auth/logout').catch(() => {});
    }
    clearAllCache();
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    setToken(null);
    setUser(null);
    setIsLoading(false);
  };

  const updateProfile = async (data: Partial<User> & { password?: string }) => {
    if (!user) return;
    try {
      await api.put(`/users/${user.id}`, data);
      await refetchUser();
    } catch (err) {
      throw err;
    }
  };

  const value = {
    user,
    token,
    isAuthenticated: !!user,
    isLoading,
    login,
    register,
    logout,
    updateProfile,
    refetchUser
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
