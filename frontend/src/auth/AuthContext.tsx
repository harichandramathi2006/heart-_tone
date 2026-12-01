import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
} from "react";
import { GoogleOAuthProvider } from "@react-oauth/google";
import { User } from "../types/user";
import * as api from "../api/backend";
import { loadNativeToken } from "../api/backend";
import { analytics } from "../services/analytics";
import { clearLocalRecentlyPlayed } from "../utils/recentHistory";

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  login: (googleCredential: string) => Promise<{ isNewUser: boolean }>;
  loginWithCredentials: (
    identifier: string,
    password: string,
  ) => Promise<{ isNewUser: boolean }>;
  loginAfterRegister: (user: User, token?: string) => Promise<void>;
  logout: () => Promise<void>;
  updateUser: (user: User) => void;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  isLoading: true,
  isAuthenticated: false,
  login: async () => ({ isNewUser: false }),
  loginWithCredentials: async () => ({ isNewUser: false }),
  loginAfterRegister: async () => {},
  logout: async () => {},
  updateUser: () => {},
});

const CACHED_USER_KEY = "ss_cached_user";

function normalizeUser(u: any): User | null {
  if (!u || typeof u !== "object") return null;
  const _id = u._id || u.id;
  if (!_id) return null;
  return { ...u, _id } as User;
}

function readCachedUser(): User | null {
  try {
    const token = localStorage.getItem("auth_token_web");
    if (!token) return null;
    const raw = localStorage.getItem(CACHED_USER_KEY);
    return raw ? normalizeUser(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

function writeCachedUser(u: User | null): void {
  try {
    if (u) localStorage.setItem(CACHED_USER_KEY, JSON.stringify(u));
    else localStorage.removeItem(CACHED_USER_KEY);
  } catch {}
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(() => readCachedUser());
  // Only block loading if we don't have a cached user AND there is a stored web token or native platform
  const [isLoading, setIsLoading] = useState<boolean>(() => {
    try {
      const hasCached = !!readCachedUser();
      if (hasCached) return false;
      const hasWebToken = !!localStorage.getItem("auth_token_web");
      return hasWebToken;
    } catch {
      return false;
    }
  });

  // Verify/refresh session in background without wiping valid cached sessions on Render cold start
  useEffect(() => {
    let cancelled = false;
    async function init() {
      try {
        await loadNativeToken();
        const rawUser = await api.getMe();
        if (cancelled) return;
        const u = normalizeUser(rawUser);
        setUser(u);
        writeCachedUser(u);
        if (u) {
          analytics.setUserId(u._id);
          analytics.setUserProperty("login_type", u.googleId ? "google" : "email");
        }
      } catch {
        // Network timeout or Render backend sleeping — keep hydrated cached user intact!
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }
    init();
    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(async (googleCredential: string) => {
    const { user: rawUser, isNewUser } =
      await api.loginWithGoogle(googleCredential);
    const loggedInUser = normalizeUser(rawUser)!;
    setUser(loggedInUser);
    writeCachedUser(loggedInUser);
    analytics.setUserId(loggedInUser._id);
    analytics.setUserProperty("login_type", "google");
    analytics.track(isNewUser ? "signup" : "login", { method: "google", user_id: loggedInUser._id });
    return { isNewUser };
  }, []);

  const loginWithCredentials = useCallback(
    async (identifier: string, password: string) => {
      const { data } = await api.loginWithCredentials({ identifier, password });
      if (data.token) await api.saveNativeToken(data.token);
      const loggedInUser = normalizeUser(data.user)!;
      setUser(loggedInUser);
      writeCachedUser(loggedInUser);
      analytics.setUserId(loggedInUser._id);
      analytics.setUserProperty("login_type", "email");
      analytics.track("login", { method: "credentials", user_id: loggedInUser._id });
      return { isNewUser: data.isNewUser ?? !loggedInUser.onboardingComplete };
    },
    [],
  );

  const loginAfterRegister = useCallback(async (rawUser: User, token?: string) => {
    if (token) await api.saveNativeToken(token);
    const loggedInUser = normalizeUser(rawUser)!;
    setUser(loggedInUser);
    writeCachedUser(loggedInUser);
    analytics.setUserId(loggedInUser._id);
    analytics.setUserProperty("login_type", "email");
    analytics.track("signup", { method: "credentials", user_id: loggedInUser._id });
  }, []);

  const logout = useCallback(async () => {
    analytics.track("logout");
    analytics.setUserId(null);
    analytics.setUserProperty("login_type", "none");
    await api.logout();
    setUser(null);
    writeCachedUser(null);
    // Clear dashboard cache and liked songs so fresh data loads on next login
    // and previous user's liked songs never bleed through after logout.
    try {
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith("ss_dashboard_")) sessionStorage.removeItem(key);
      }
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("ss_dash_swr_")) localStorage.removeItem(key);
      }
      localStorage.removeItem("ss_liked");
      clearLocalRecentlyPlayed();
    } catch {}
  }, []);

  const updateUser = useCallback((u: User) => {
    const normalized = normalizeUser(u) || u;
    setUser(normalized);
    writeCachedUser(normalized);
  }, []);

  const value: AuthContextType = {
    user,
    isLoading,
    isAuthenticated: !!user,
    login,
    loginWithCredentials,
    loginAfterRegister,
    logout,
    updateUser,
  };

  const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID || "";

  return (
    <GoogleOAuthProvider clientId={clientId}>
      <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
    </GoogleOAuthProvider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
