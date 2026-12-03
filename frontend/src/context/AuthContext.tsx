import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  ReactNode,
} from "react";
import {
  ApiClient,
  AuthCredentials,
  UserClaims,
  ExpirationInfo,
  TenantItem,
  UnauthorizedError,
} from "../lib/api";

interface AuthContextType {
  activeEnv: string;
  setActiveEnv: (env: string) => void;
  masterToken: string | null;
  impersonatedToken: string | null;
  activeToken: string | null;
  masterTenantId: string;
  impersonatedTenantId: string | null;
  activeTenantId: string;
  targetOrgCode: string | null;
  userClaims: UserClaims | null;
  expiration: ExpirationInfo | null;
  tenantsList: TenantItem[];
  isLoadingTenants: boolean;
  refreshTenants: () => Promise<void>;
  isLoggedIn: boolean;
  isImpersonated: boolean;
  canAutoRefresh: boolean;
  authMode: "password" | "client_credentials" | "sso" | "unknown";
  isRefreshingToken: boolean;
  sessionExpired: boolean;
  refreshError: string | null;
  lastRefreshAt: string | null;
  masterExpiration: ExpirationInfo | null;
  impersonatedExpiration: ExpirationInfo | null;
  refreshSession: (force?: boolean) => Promise<string | null>;
  authModalOpen: boolean;
  setAuthModalOpen: (open: boolean) => void;
  impersonate: (targetTenantId: string, orgCode?: string) => Promise<{ success: boolean; log: string }>;
  clearImpersonation: () => void;
  login: (creds: AuthCredentials) => Promise<void>;
  logout: () => void;
  theme: "light" | "dark";
  toggleTheme: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const REFRESH_BUFFER_SECONDS = 120; // 2 minutes before expiration (AVA tokens are typically 10 min)
const AUTO_REFRESH_FAILURE_COOLDOWN_MS = 30_000; // 30s cooldown on failed background refresh

function decodeJwtPayload(token: string | null): Record<string, any> | null {
  if (!token) return null;
  try {
    const clean = token.replace(/^Bearer\s+/i, "").trim();
    const parts = clean.split(".");
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const jsonStr = decodeURIComponent(
      atob(padded)
        .split("")
        .map((c) => "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2))
        .join("")
    );
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

function getTokenExp(token: string | null, fallbackExp?: number): number | null {
  const payload = decodeJwtPayload(token);
  if (payload && payload.exp !== undefined && payload.exp !== null) {
    const num = Number(payload.exp);
    if (!Number.isNaN(num) && num > 0) return num;
  }
  return typeof fallbackExp === "number" && fallbackExp > 0 ? fallbackExp : null;
}

function computeExpiration(exp: number | null): ExpirationInfo | null {
  if (!exp) return null;
  const now = Math.floor(Date.now() / 1000);
  const rem = exp - now;
  let fmt = "Vypršel";
  if (rem > 3600) {
    fmt = `${Math.floor(rem / 3600)} h ${Math.floor((rem % 3600) / 60)} min`;
  } else if (rem > 60) {
    fmt = `${Math.floor(rem / 60)} min`;
  } else if (rem > 0) {
    fmt = `${rem} s`;
  }
  return {
    exp_timestamp: exp,
    remaining_seconds: Math.max(0, rem),
    is_expired: rem <= 0,
    is_expiring: rem > 0 && rem < REFRESH_BUFFER_SECONDS,
    formatted: fmt,
  };
}

function getSavedAuthMode(): "password" | "client_credentials" | "sso" | "unknown" {
  try {
    const saved = localStorage.getItem("ava_creds");
    if (!saved) return "unknown";
    const creds: AuthCredentials = JSON.parse(saved);
    if (creds.auth_mode === "password" || creds.auth_mode === "client_credentials" || creds.auth_mode === "sso") {
      return creds.auth_mode;
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

function getRefreshableCreds(expectedEnv: string): AuthCredentials | null {
  try {
    const saved = localStorage.getItem("ava_creds");
    if (!saved) return null;
    const creds: AuthCredentials = JSON.parse(saved);
    if (!creds || creds.auth_mode === "sso") return null;
    if (creds.environment && creds.environment !== expectedEnv) return null;
    if (creds.auth_mode === "password") {
      return creds.username && creds.password
        ? { ...creds, environment: expectedEnv, sso_token: "" }
        : null;
    }
    if (creds.auth_mode === "client_credentials") {
      return { ...creds, environment: expectedEnv, sso_token: "" };
    }
    return null;
  } catch {
    return null;
  }
}

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [activeEnv, setActiveEnvState] = useState<string>(() => {
    return localStorage.getItem("ava_active_env") || "Produkce";
  });

  const [masterToken, setMasterToken] = useState<string | null>(() => {
    return localStorage.getItem("ava_master_token") || null;
  });

  const [impersonatedToken, setImpersonatedToken] = useState<string | null>(() => {
    return localStorage.getItem("ava_imp_token") || null;
  });

  const [masterTenantId, setMasterTenantId] = useState<string>(() => {
    return localStorage.getItem("ava_master_tenant_id") || "ASOLEU";
  });

  const [impersonatedTenantId, setImpersonatedTenantId] = useState<string | null>(() => {
    return localStorage.getItem("ava_imp_tenant_id") || null;
  });

  const [targetOrgCode, setTargetOrgCode] = useState<string | null>(() => {
    return localStorage.getItem("ava_imp_org_code") || null;
  });

  const [userClaims, setUserClaims] = useState<UserClaims | null>(() => {
    try {
      const saved = localStorage.getItem("ava_user_claims");
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  const activeToken = impersonatedToken || masterToken;
  const activeTenantId = impersonatedTenantId || masterTenantId;
  const isLoggedIn = Boolean(masterToken);
  const isImpersonated = Boolean(impersonatedTenantId);

  const [expiration, setExpiration] = useState<ExpirationInfo | null>(() => {
    const initialToken = localStorage.getItem("ava_imp_token") || localStorage.getItem("ava_master_token");
    const exp = getTokenExp(initialToken);
    if (exp) return computeExpiration(exp);
    try {
      const saved = localStorage.getItem("ava_token_exp");
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  const [canAutoRefresh, setCanAutoRefresh] = useState<boolean>(() => {
    const env = localStorage.getItem("ava_active_env") || "Produkce";
    return Boolean(getRefreshableCreds(env));
  });

  const [authMode, setAuthMode] = useState<"password" | "client_credentials" | "sso" | "unknown">(() =>
    getSavedAuthMode()
  );

  const [masterExpiration, setMasterExpiration] = useState<ExpirationInfo | null>(() => {
    const exp = getTokenExp(localStorage.getItem("ava_master_token"));
    return computeExpiration(exp);
  });

  const [impersonatedExpiration, setImpersonatedExpiration] = useState<ExpirationInfo | null>(() => {
    const exp = getTokenExp(localStorage.getItem("ava_imp_token"));
    return computeExpiration(exp);
  });

  const [lastRefreshAt, setLastRefreshAt] = useState<string | null>(null);
  const [isRefreshingToken, setIsRefreshingToken] = useState<boolean>(false);
  const [sessionExpired, setSessionExpired] = useState<boolean>(() => {
    const initialToken = localStorage.getItem("ava_imp_token") || localStorage.getItem("ava_master_token");
    const exp = getTokenExp(initialToken);
    return exp ? exp <= Math.floor(Date.now() / 1000) : false;
  });
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState<boolean>(false);

  const [tenantsList, setTenantsList] = useState<TenantItem[]>([]);
  const [isLoadingTenants, setIsLoadingTenants] = useState<boolean>(false);

  const [theme, setTheme] = useState<"light" | "dark">(() => {
    return (localStorage.getItem("ava_theme") as "light" | "dark") || "light";
  });

  // Always-fresh ref for async refresh / 401 handler without stale closures
  const stateRef = useRef({
    activeEnv,
    masterToken,
    impersonatedToken,
    impersonatedTenantId,
    targetOrgCode,
    userClaims,
  });
  stateRef.current = {
    activeEnv,
    masterToken,
    impersonatedToken,
    impersonatedTenantId,
    targetOrgCode,
    userClaims,
  };

  const refreshPromiseRef = useRef<Promise<string | null> | null>(null);
  const lastAutoFailRef = useRef<number>(0);

  // Apply theme to document
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "dark") {
      root.classList.add("dark");
    } else {
      root.classList.remove("dark");
    }
    localStorage.setItem("ava_theme", theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme((prev) => (prev === "light" ? "dark" : "light"));
  };

  const updateExpirationFromToken = useCallback((token: string | null, fallbackExp?: number) => {
    const exp = getTokenExp(token, fallbackExp);
    const info = computeExpiration(exp);
    setExpiration(info);
    if (info) {
      localStorage.setItem("ava_token_exp", JSON.stringify(info));
    } else {
      localStorage.removeItem("ava_token_exp");
    }

    const mExp = getTokenExp(stateRef.current.masterToken, stateRef.current.userClaims?.exp);
    setMasterExpiration(computeExpiration(mExp));
    const iExp = stateRef.current.impersonatedToken
      ? getTokenExp(stateRef.current.impersonatedToken)
      : null;
    setImpersonatedExpiration(computeExpiration(iExp));

    return info;
  }, []);

  // Single-flight token refresh (handles both master token & active impersonation token)
  const refreshSession = useCallback(
    async (force: boolean = false): Promise<string | null> => {
      if (refreshPromiseRef.current) {
        return refreshPromiseRef.current;
      }

      if (!force && Date.now() - lastAutoFailRef.current < AUTO_REFRESH_FAILURE_COOLDOWN_MS) {
        return null;
      }

      const task = (async (): Promise<string | null> => {
        const {
          activeEnv: env,
          masterToken: curMaster,
          impersonatedToken: curImp,
          impersonatedTenantId: impTenant,
          targetOrgCode: impOrg,
          userClaims: curClaims,
        } = stateRef.current;

        if (!curMaster) return null;

        const now = Math.floor(Date.now() / 1000);
        const masterExp = getTokenExp(curMaster, curClaims?.exp);
        const masterRem = masterExp !== null ? masterExp - now : null;
        const impExp = curImp ? getTokenExp(curImp) : null;
        const impRem = impExp !== null ? impExp - now : null;

        const needsMasterRefresh =
          force || (masterRem !== null && masterRem < REFRESH_BUFFER_SECONDS);
        const needsImpRefresh =
          Boolean(impTenant) &&
          (force || !curImp || (impRem !== null && impRem < REFRESH_BUFFER_SECONDS));

        if (!needsMasterRefresh && !needsImpRefresh) {
          return curImp || curMaster;
        }

        const creds = getRefreshableCreds(env);
        setCanAutoRefresh(Boolean(creds));

        if (needsMasterRefresh && !creds) {
          const isMasterAlreadyExpired = masterRem !== null && masterRem <= 0;
          if (force || isMasterAlreadyExpired) {
            setSessionExpired(true);
            setRefreshError(
              "Přihlášení přímým Bearer (SSO) tokenem nelze automaticky obnovit. Vložte prosím nový token v Nastavení."
            );
          }
          lastAutoFailRef.current = Date.now();
          return null;
        }

        setIsRefreshingToken(true);
        try {
          let freshMaster = curMaster;
          let masterWasRefreshed = false;

          if (needsMasterRefresh && creds) {
            const data = await ApiClient.login(creds);
            if (!data?.access_token) {
              throw new Error("Server nevrátil nový přístupový token.");
            }
            freshMaster = data.access_token;
            masterWasRefreshed = true;

            stateRef.current.masterToken = freshMaster;
            setMasterToken(freshMaster);
            localStorage.setItem("ava_master_token", freshMaster);

            if (data.user_claims) {
              stateRef.current.userClaims = data.user_claims;
              setUserClaims(data.user_claims);
              localStorage.setItem("ava_user_claims", JSON.stringify(data.user_claims));
            }
          }

          let finalToken = freshMaster;

          if (impTenant && (needsImpRefresh || masterWasRefreshed)) {
            try {
              const impRes = await ApiClient.impersonate(
                env,
                freshMaster,
                impTenant,
                impOrg || undefined
              );
              if (impRes.success && impRes.access_token) {
                finalToken = impRes.access_token;
                stateRef.current.impersonatedToken = impRes.access_token;
                setImpersonatedToken(impRes.access_token);
                localStorage.setItem("ava_imp_token", impRes.access_token);
              } else {
                throw new Error(impRes.log || "Obnovení impersonačního tokenu selhalo.");
              }
            } catch (impErr: any) {
              // If impersonation failed with 401 and we haven't refreshed master yet, refresh master & retry once
              if (impErr instanceof UnauthorizedError && !masterWasRefreshed && creds) {
                const data = await ApiClient.login(creds);
                freshMaster = data.access_token;
                stateRef.current.masterToken = freshMaster;
                setMasterToken(freshMaster);
                localStorage.setItem("ava_master_token", freshMaster);
                if (data.user_claims) {
                  stateRef.current.userClaims = data.user_claims;
                  setUserClaims(data.user_claims);
                  localStorage.setItem("ava_user_claims", JSON.stringify(data.user_claims));
                }
                const retryRes = await ApiClient.impersonate(
                  env,
                  freshMaster,
                  impTenant,
                  impOrg || undefined
                );
                if (retryRes.success && retryRes.access_token) {
                  finalToken = retryRes.access_token;
                  stateRef.current.impersonatedToken = retryRes.access_token;
                  setImpersonatedToken(retryRes.access_token);
                  localStorage.setItem("ava_imp_token", retryRes.access_token);
                } else {
                  throw new Error(retryRes.log || "Obnovení impersonačního tokenu selhalo.");
                }
              } else {
                throw impErr;
              }
            }
          }

          const newInfo = updateExpirationFromToken(finalToken);
          if (newInfo?.is_expired) {
            throw new Error("Obnovený token ze serveru je již vypršelý (zkontrolujte hodiny systému nebo nastavení IDP).");
          }
          setLastRefreshAt(new Date().toLocaleTimeString("cs-CZ"));
          setSessionExpired(false);
          setRefreshError(null);
          lastAutoFailRef.current = 0;
          console.info("[Auth] Token úspěšně obnoven, platnost:", newInfo?.formatted);
          return finalToken;
        } catch (err: any) {
          console.error("Token refresh failed:", err);
          lastAutoFailRef.current = Date.now();
          const msg = err?.message || "Automatická obnova tokenu selhala.";
          setRefreshError(msg);

          const activeExp = getTokenExp(curImp || curMaster, curClaims?.exp);
          if (force || (activeExp !== null && activeExp <= Math.floor(Date.now() / 1000))) {
            setSessionExpired(true);
          }
          return null;
        } finally {
          setIsRefreshingToken(false);
          refreshPromiseRef.current = null;
        }
      })();

      refreshPromiseRef.current = task;
      return task;
    },
    [updateExpirationFromToken]
  );

  // Register global 401 unauthorized handler & live token provider on ApiClient
  useEffect(() => {
    ApiClient.setTokenProvider(() => stateRef.current.impersonatedToken || stateRef.current.masterToken);
    ApiClient.setUnauthorizedHandler(async () => {
      const refreshed = await refreshSession(true);
      if (!refreshed) {
        setSessionExpired(true);
      }
      return refreshed;
    });
    return () => {
      ApiClient.setTokenProvider(null);
      ApiClient.setUnauthorizedHandler(null);
    };
  }, [refreshSession]);

  // Real-time expiration ticker + silent refresh + wake-up check on tab focus/visibility
  useEffect(() => {
    if (!activeToken) {
      setExpiration(null);
      setSessionExpired(false);
      return;
    }

    const checkExpirationAndRefresh = () => {
      const token = stateRef.current.impersonatedToken || stateRef.current.masterToken;
      if (!token) return;

      const fallbackExp = stateRef.current.impersonatedToken
        ? undefined
        : stateRef.current.userClaims?.exp;
      const info = updateExpirationFromToken(token, fallbackExp);

      const refreshable = Boolean(getRefreshableCreds(stateRef.current.activeEnv));
      setCanAutoRefresh(refreshable);

      if (info) {
        if (info.is_expired) {
          if (refreshable) {
            // Token expired while tab was sleeping — try to recover immediately!
            refreshSession(false).then((res) => {
              if (!res) setSessionExpired(true);
            });
          } else {
            setSessionExpired(true);
          }
        } else if (info.is_expiring && refreshable) {
          refreshSession(false);
        } else if (!info.is_expired && !info.is_expiring) {
          // Also check if master token is expiring underneath an active impersonation
          if (stateRef.current.impersonatedToken && stateRef.current.masterToken && refreshable) {
            const masterExp = getTokenExp(
              stateRef.current.masterToken,
              stateRef.current.userClaims?.exp
            );
            if (masterExp && masterExp - Math.floor(Date.now() / 1000) < REFRESH_BUFFER_SECONDS) {
              refreshSession(false);
            }
          }
        }
      }
    };

    checkExpirationAndRefresh();
    const interval = setInterval(checkExpirationAndRefresh, 1000);

    const handleWakeUp = () => {
      if (document.visibilityState === "visible") {
        checkExpirationAndRefresh();
      }
    };
    document.addEventListener("visibilitychange", handleWakeUp);
    window.addEventListener("focus", checkExpirationAndRefresh);

    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", handleWakeUp);
      window.removeEventListener("focus", checkExpirationAndRefresh);
    };
  }, [activeToken, activeEnv, updateExpirationFromToken, refreshSession]);

  // Fetch tenants list using masterToken (only on login / env / masterTenant change, not on silent token rotation)
  const refreshTenants = useCallback(async () => {
    const curMaster = stateRef.current.masterToken;
    if (!curMaster) return;
    const exp = getTokenExp(curMaster, stateRef.current.userClaims?.exp);
    if (exp && exp <= Math.floor(Date.now() / 1000)) return;

    setIsLoadingTenants(true);
    try {
      const items = await ApiClient.getTenants(activeEnv, curMaster, masterTenantId);
      setTenantsList(items);
    } catch (err) {
      console.warn("Failed to load user tenants:", err);
    } finally {
      setIsLoadingTenants(false);
    }
  }, [activeEnv, masterTenantId]);

  useEffect(() => {
    if (isLoggedIn) {
      refreshTenants();
    } else {
      setTenantsList([]);
    }
  }, [isLoggedIn, refreshTenants]);

  const clearImpersonation = useCallback(() => {
    stateRef.current.impersonatedToken = null;
    stateRef.current.impersonatedTenantId = null;
    stateRef.current.targetOrgCode = null;
    setImpersonatedToken(null);
    setImpersonatedTenantId(null);
    setTargetOrgCode(null);
    localStorage.removeItem("ava_imp_token");
    localStorage.removeItem("ava_imp_tenant_id");
    localStorage.removeItem("ava_imp_org_code");

    const curMaster = stateRef.current.masterToken;
    if (curMaster) {
      const info = updateExpirationFromToken(curMaster, stateRef.current.userClaims?.exp);
      setSessionExpired(Boolean(info?.is_expired));
    }
  }, [updateExpirationFromToken]);

  const logout = useCallback(() => {
    stateRef.current.masterToken = null;
    stateRef.current.impersonatedToken = null;
    stateRef.current.impersonatedTenantId = null;
    stateRef.current.targetOrgCode = null;
    stateRef.current.userClaims = null;
    setMasterToken(null);
    setImpersonatedToken(null);
    setImpersonatedTenantId(null);
    setTargetOrgCode(null);
    setUserClaims(null);
    setExpiration(null);
    setMasterExpiration(null);
    setImpersonatedExpiration(null);
    setLastRefreshAt(null);
    setTenantsList([]);
    setSessionExpired(false);
    setRefreshError(null);
    lastAutoFailRef.current = 0;

    localStorage.removeItem("ava_master_token");
    localStorage.removeItem("ava_imp_token");
    localStorage.removeItem("ava_imp_tenant_id");
    localStorage.removeItem("ava_imp_org_code");
    localStorage.removeItem("ava_user_claims");
    localStorage.removeItem("ava_token_exp");
  }, []);

  const setActiveEnv = (env: string) => {
    setActiveEnvState(env);
    localStorage.setItem("ava_active_env", env);
    // Clearing tokens on environment switch to prevent stale queries
    logout();
  };

  const login = async (creds: AuthCredentials) => {
    const cleanCreds: AuthCredentials = {
      ...creds,
      sso_token: creds.auth_mode === "sso" ? creds.sso_token : "",
    };
    const data = await ApiClient.login(cleanCreds);

    stateRef.current.activeEnv = cleanCreds.environment || activeEnv;
    stateRef.current.masterToken = data.access_token;
    stateRef.current.impersonatedToken = null;
    stateRef.current.impersonatedTenantId = null;
    stateRef.current.targetOrgCode = null;
    if (data.user_claims) {
      stateRef.current.userClaims = data.user_claims;
    }

    setMasterToken(data.access_token);
    localStorage.setItem("ava_master_token", data.access_token);
    localStorage.setItem("ava_creds", JSON.stringify(cleanCreds));

    const tId = cleanCreds.tenant_id || data.tenant_id || "ASOLEU";
    setMasterTenantId(tId);
    localStorage.setItem("ava_master_tenant_id", tId);

    if (data.user_claims) {
      setUserClaims(data.user_claims);
      localStorage.setItem("ava_user_claims", JSON.stringify(data.user_claims));
    }

    const info = updateExpirationFromToken(data.access_token, data.user_claims?.exp);
    setAuthMode(cleanCreds.auth_mode);
    setCanAutoRefresh(cleanCreds.auth_mode !== "sso");
    setSessionExpired(Boolean(info?.is_expired));
    setRefreshError(null);
    setLastRefreshAt(new Date().toLocaleTimeString("cs-CZ"));
    lastAutoFailRef.current = 0;

    // Reset any impersonation on new login
    setImpersonatedToken(null);
    setImpersonatedTenantId(null);
    setTargetOrgCode(null);
    localStorage.removeItem("ava_imp_token");
    localStorage.removeItem("ava_imp_tenant_id");
    localStorage.removeItem("ava_imp_org_code");
  };

  const impersonate = async (targetTenantId: string, orgCode?: string) => {
    let tokenForImp = stateRef.current.masterToken;
    if (!tokenForImp) throw new Error("Nelze provést impersonaci bez přihlášení.");

    // Ensure master token is fresh before impersonating
    const masterExp = getTokenExp(tokenForImp, stateRef.current.userClaims?.exp);
    if (masterExp && masterExp - Math.floor(Date.now() / 1000) < 60) {
      const creds = getRefreshableCreds(activeEnv);
      if (creds) {
        try {
          const data = await ApiClient.login(creds);
          tokenForImp = data.access_token;
          setMasterToken(data.access_token);
          localStorage.setItem("ava_master_token", data.access_token);
          if (data.user_claims) {
            setUserClaims(data.user_claims);
            localStorage.setItem("ava_user_claims", JSON.stringify(data.user_claims));
          }
        } catch (err) {
          console.warn("Pre-impersonate master refresh failed:", err);
        }
      }
    }

    const executeImpersonate = async (mToken: string) =>
      ApiClient.impersonate(activeEnv, mToken, targetTenantId, orgCode);

    let res;
    try {
      res = await executeImpersonate(tokenForImp!);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        const creds = getRefreshableCreds(activeEnv);
        if (creds) {
          const data = await ApiClient.login(creds);
          setMasterToken(data.access_token);
          localStorage.setItem("ava_master_token", data.access_token);
          if (data.user_claims) {
            setUserClaims(data.user_claims);
            localStorage.setItem("ava_user_claims", JSON.stringify(data.user_claims));
          }
          res = await executeImpersonate(data.access_token);
        } else {
          setSessionExpired(true);
          setRefreshError("Platnost Master tokenu vypršela. Prosím znovu se přihlaste.");
          throw err;
        }
      } else {
        throw err;
      }
    }

    if (res.success && res.access_token) {
      stateRef.current.impersonatedToken = res.access_token;
      stateRef.current.impersonatedTenantId = targetTenantId;
      stateRef.current.targetOrgCode = orgCode || null;

      setImpersonatedToken(res.access_token);
      setImpersonatedTenantId(targetTenantId);
      setTargetOrgCode(orgCode || null);

      localStorage.setItem("ava_imp_token", res.access_token);
      localStorage.setItem("ava_imp_tenant_id", targetTenantId);
      if (orgCode) localStorage.setItem("ava_imp_org_code", orgCode);
      else localStorage.removeItem("ava_imp_org_code");

      const info = updateExpirationFromToken(res.access_token, res.claims?.exp);
      setSessionExpired(Boolean(info?.is_expired));
      setRefreshError(null);

      return { success: true, log: res.log };
    } else {
      return { success: false, log: res.log || "Impersonace selhala" };
    }
  };

  return (
    <AuthContext.Provider
      value={{
        activeEnv,
        setActiveEnv,
        masterToken,
        impersonatedToken,
        activeToken,
        masterTenantId,
        impersonatedTenantId,
        activeTenantId,
        targetOrgCode,
        userClaims,
        expiration,
        tenantsList,
        isLoadingTenants,
        refreshTenants,
        isLoggedIn,
        isImpersonated,
        canAutoRefresh,
        authMode,
        isRefreshingToken,
        sessionExpired,
        refreshError,
        lastRefreshAt,
        masterExpiration,
        impersonatedExpiration,
        refreshSession,
        authModalOpen,
        setAuthModalOpen,
        impersonate,
        clearImpersonation,
        login,
        logout,
        theme,
        toggleTheme,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
};
