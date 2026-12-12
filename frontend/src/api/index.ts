const API_URL = (import.meta as any).env?.VITE_API_URL || '';

import axios from 'axios';

const api = axios.create({
  baseURL: `${API_URL}/api`,
  timeout: 15000,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Interceptor to add JWT authorization headers and generous timeout for multipart OCR uploads
api.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    if (config.data instanceof FormData) {
      config.timeout = Math.max(Number(config.timeout) || 0, 180000);
    }
    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

// Interceptor to handle global errors (e.g. token expired)
api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response && (error.response.status === 401 || error.response.status === 403)) {
      const msg = error.response.data?.message || '';
      if (msg.includes('expired') || msg.includes('token') || msg.includes('Authentication')) {
        localStorage.removeItem('token');
        localStorage.removeItem('user');
        // Redirect to login if not already on a public auth route
        const path = window.location.pathname;
        if (
          !path.includes('/login') &&
          !path.includes('/register') &&
          !path.includes('/creator-setup') &&
          !path.includes('/accept-invitation')
        ) {
          window.location.href = '/login';
        }
      }
    }
    return Promise.reject(error);
  }
);

export default api;
