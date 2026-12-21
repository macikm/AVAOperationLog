import React, { useState, useEffect } from "react";
import { Key, Globe, Lock, User, Eye, EyeOff, LogOut, RefreshCw, AlertTriangle } from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { AuthCredentials, ApiClient } from "../lib/api";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "./ui/dialog";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Badge } from "./ui/badge";

interface AuthModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const AuthModal: React.FC<AuthModalProps> = ({ open, onOpenChange }) => {
  const {
    activeEnv,
    setActiveEnv,
    login,
    logout,
    isLoggedIn,
    isImpersonated,
    expiration,
    masterExpiration,
    impersonatedExpiration,
    canAutoRefresh,
    isRefreshingToken,
    sessionExpired,
    refreshError,
    lastRefreshAt,
    refreshSession,
  } = useAuth();

  const [environments, setEnvironments] = useState<Record<string, string>>({
    Produkce: "avaplace.com",
    Beta: "beta.avaplace.com",
    Alpha: "alpha.avaplace.com",
    Dev: "dev.avaplace.com",
    Demo: "demo.avaplace.com",
  });

  const [selectedEnv, setSelectedEnv] = useState<string>(activeEnv);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [tenantId, setTenantId] = useState("ASOLEU");
  const [clientId, setClientId] = useState("");
  const [scope, setScope] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Load environments from API on open
  useEffect(() => {
    if (open) {
      ApiClient.getEnvironments().then((data) => {
        if (data.environments) setEnvironments(data.environments);
      }).catch(console.error);

      // Load saved creds from localStorage if available
      const saved = localStorage.getItem("ava_creds");
      if (saved) {
        try {
          const creds: AuthCredentials = JSON.parse(saved);
          setUsername(creds.username || "");
          setPassword(creds.password || "");
          setTenantId(creds.tenant_id || "ASOLEU");
          setClientId(creds.client_id || "");
          setScope(creds.scope || "");
        } catch {}
      }
      setSelectedEnv(activeEnv);
      setErrorMsg(null);
    }
  }, [open, activeEnv]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!username.trim() || !password) {
      setErrorMsg("Zadejte uživatelské jméno a heslo.");
      return;
    }

    setLoading(true);
    try {
      if (selectedEnv !== activeEnv) {
        setActiveEnv(selectedEnv);
      }

      await login({
        environment: selectedEnv,
        username: username.trim(),
        password,
        tenant_id: tenantId || "ASOLEU",
        client_id: clientId,
        scope,
      });

      onOpenChange(false);
    } catch (err: any) {
      setErrorMsg(err.message || "Přihlášení selhalo");
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-2 text-teal-700 dark:text-teal-400">
            <Key className="w-5 h-5 shrink-0" />
            <DialogTitle>Autentikace & Nastavení prostředí</DialogTitle>
          </div>
          <DialogDescription>
            Zvolte cílové prostředí Avaplace a zadejte přihlašovací údaje (uživatelské jméno a heslo).
          </DialogDescription>
        </DialogHeader>

        {isLoggedIn && (
          <div
            className={`p-2.5 rounded-lg border text-xs space-y-1.5 ${
              sessionExpired || expiration?.is_expired
                ? "bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-200"
                : "bg-teal-50 dark:bg-teal-950/40 border-teal-200 dark:border-teal-800 text-teal-900 dark:text-teal-200"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {sessionExpired || expiration?.is_expired ? (
                  <>
                    <AlertTriangle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
                    <span>Relace vypršela: <b>Token již není platný</b></span>
                  </>
                ) : (
                  <>
                    <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                    <span>Aktivní relace: Token platný ještě <b>{expiration?.formatted || "Online"}</b></span>
                  </>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {canAutoRefresh ? (
                  <>
                    <Badge variant={sessionExpired || expiration?.is_expired ? "error" : "success"}>
                      Auto-refresh aktivní
                    </Badge>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isRefreshingToken}
                      onClick={() => refreshSession(true)}
                      className="h-6 text-[11px] px-2 gap-1 bg-white dark:bg-slate-900"
                    >
                      <RefreshCw className={`w-3 h-3 ${isRefreshingToken ? "animate-spin" : ""}`} />
                      <span>{isRefreshingToken ? "Obnovuji..." : "Obnovit"}</span>
                    </Button>
                  </>
                ) : (
                  <Badge variant={sessionExpired || expiration?.is_expired ? "error" : "warning"}>
                    Bez auto-obnovy
                  </Badge>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] opacity-80 font-mono">
              <span>Master: {masterExpiration?.formatted || "-"}</span>
              {isImpersonated && <span>Impersonace: {impersonatedExpiration?.formatted || "-"}</span>}
              {lastRefreshAt && <span>Poslední obnova: {lastRefreshAt}</span>}
            </div>

            {refreshError && (
              <div className="text-[11px] text-rose-700 dark:text-rose-300 font-medium pt-1 border-t border-rose-200/60 dark:border-rose-800/60">
                Chyba obnovy: {refreshError}
              </div>
            )}
          </div>
        )}

        {errorMsg && (
          <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300">
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4 py-1">
          {/* Environment selection */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1">
              <Globe className="w-3.5 h-3.5 text-slate-400" />
              Prostředí (API Base URL):
            </label>
            <select
              value={selectedEnv}
              onChange={(e) => setSelectedEnv(e.target.value)}
              className="w-full h-9 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1 text-xs text-slate-900 dark:text-slate-100 shadow-sm focus:outline-none focus:ring-1 focus:ring-teal-500"
            >
              {Object.entries(environments).map(([name, domain]) => (
                <option key={name} value={name}>
                  {name} (https://{domain})
                </option>
              ))}
            </select>
          </div>

          {/* Username & Password */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1">
                <User className="w-3.5 h-3.5 text-slate-400" />
                Uživatelské jméno:
              </label>
              <Input
                type="text"
                placeholder="jan.novak@firma.cz"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1">
                <Lock className="w-3.5 h-3.5 text-slate-400" />
                Heslo:
              </label>
              <div className="relative">
                <Input
                  type={showPassword ? "text" : "password"}
                  placeholder="••••••••"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="pr-8"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                >
                  {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>
          </div>

          {/* Advanced accordion */}
          <div>
            <button
              type="button"
              onClick={() => setShowAdvanced(!showAdvanced)}
              className="text-[11px] font-semibold text-teal-600 dark:text-teal-400 hover:underline flex items-center gap-1"
            >
              <span>{showAdvanced ? "▼ Skrýt pokročilé parametry (Tenant ID, Client ID, Scope)" : "▶ Upřesnit Tenant ID a pokročilé parametry (volitelné)"}</span>
            </button>

            {showAdvanced && (
              <div className="mt-2 space-y-2 p-3 bg-slate-50 dark:bg-slate-900/60 rounded-lg border border-slate-200 dark:border-slate-800 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <label className="font-semibold text-slate-600 dark:text-slate-300">Tenant ID (tid):</label>
                    <Input
                      type="text"
                      value={tenantId}
                      onChange={(e) => setTenantId(e.target.value)}
                      placeholder="ASOLEU"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="font-semibold text-slate-600 dark:text-slate-300">Client ID:</label>
                    <Input
                      type="text"
                      value={clientId}
                      onChange={(e) => setClientId(e.target.value)}
                      placeholder="plaza-pass (výchozí)"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="font-semibold text-slate-600 dark:text-slate-300">Scope:</label>
                  <Input
                    type="text"
                    value={scope}
                    onChange={(e) => setScope(e.target.value)}
                    placeholder="např. offline_access"
                  />
                </div>
              </div>
            )}
          </div>

          <DialogFooter className="pt-2 gap-2 flex-col-reverse sm:flex-row">
            {isLoggedIn && (
              <Button
                type="button"
                variant="destructive"
                className="gap-1 sm:mr-auto"
                onClick={() => {
                  logout();
                  onOpenChange(false);
                }}
              >
                <LogOut className="w-3.5 h-3.5" />
                Odhlásit
              </Button>
            )}

            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              Zavřít
            </Button>

            <Button
              type="submit"
              variant="primary"
              disabled={loading}
              className="gap-1"
            >
              {loading ? (
                <>Připojuji...</>
              ) : (
                <>
                  <Key className="w-3.5 h-3.5" />
                  Přihlásit & Načíst
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
