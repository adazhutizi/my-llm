'use client';

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  type ReactNode,
} from 'react';

const TOKEN_KEY = 'admin_jwt_token';
const USER_KEY = 'admin_user';

// Decode a JWT's `exp` claim without verifying. Used only to drop tokens that
// are *already* expired client-side on page load, so the user is bounced to
// login immediately on refresh instead of rendering then 401-ing on the first
// request. Authoritative expiry is still enforced by the server.
function decodeJwtExp(token: string): number | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const payload = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

export interface AuthUser {
  id: number;
  username: string;
  role: 'admin' | 'super_admin' | 'group_admin' | 'user';
  /** 密钥登录（role='user'）时的网关用户标识（唯一锚点）。 */
  identifier?: string;
  /** 分组管理员（role='group_admin'）辖管的分组 id 列表。 */
  groupIds?: number[];
}

/**
 * 受限查看者（与后端 middleware/admin-auth.ts isScopedViewerRole 同口径）：
 * 密钥登录 user（只读自己）与分组管理员 group_admin（只读所辖分组成员）。
 * 两者的可见页面与只读 UI 完全一致，仅数据范围不同（后端收口）。
 */
export function isScopedViewer(role: string | undefined): boolean {
  return role === 'user' || role === 'group_admin';
}

interface AuthContextValue {
  user: AuthUser | null;
  token: string | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  /** 管理员密码与用户密钥登录共用：后端按密码是否带密钥前缀智能识别。 */
  login: (username: string, password: string) => Promise<AuthUser>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

// Detect dev mode for direct backend access
const isDev =
  typeof window !== 'undefined' && window.location.port === '3001';
const API_BASE = isDev ? 'http://localhost:3000' : '';

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  // Initialize from localStorage on mount
  useEffect(() => {
    const storedToken = localStorage.getItem(TOKEN_KEY);
    const storedUser = localStorage.getItem(USER_KEY);
    if (storedToken && storedUser) {
      // Drop already-expired tokens so the layout guard redirects to login
      // immediately on load/refresh, instead of rendering then failing.
      const exp = decodeJwtExp(storedToken);
      const now = Math.floor(Date.now() / 1000);
      if (exp !== null && exp <= now) {
        localStorage.removeItem(TOKEN_KEY);
        localStorage.removeItem(USER_KEY);
      } else {
        try {
          setUser(JSON.parse(storedUser));
          setToken(storedToken);
        } catch {
          localStorage.removeItem(TOKEN_KEY);
          localStorage.removeItem(USER_KEY);
        }
      }
    }
    setIsLoading(false);
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    const res = await fetch(`${API_BASE}/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error?.message || '登录失败');
    }

    const { data } = await res.json();
    localStorage.setItem(TOKEN_KEY, data.token);
    localStorage.setItem(USER_KEY, JSON.stringify(data.user));
    setToken(data.token);
    setUser(data.user);
    return data.user as AuthUser;
  }, []);

  const logout = useCallback(() => {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem('admin_api_key'); // clean up legacy key
    setToken(null);
    setUser(null);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isLoading,
        isAuthenticated: !!token && !!user,
        login,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
