import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import {
  Radio,
  Search,
  RefreshCw,
  Activity,
  CheckCircle2,
  XCircle,
  Copy,
  Check,
  X,
  ExternalLink,
  SlidersHorizontal,
  FileText,
  FileJson,
  Layers,
  HelpCircle,
  Zap,
  ArrowUpDown,
  ArrowDown,
  ArrowUp,
  Square,
  Bot,
  Mail,
  Settings,
  Plus,
} from "lucide-react";
import { useAuth } from "../../context/AuthContext";
import { ApiClient } from "../../lib/api";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Badge } from "../ui/badge";
import { Card } from "../ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "../ui/dialog";
import { SortableTh, useTableSort } from "../ui/sortable-th";
import { formatDateTime } from "../../lib/utils";

type ConnectionStatus = "connected" | "disconnected" | "unverified";
type QueueFilter = "all" | "with_messages" | "ready" | "unacked" | "unprocessable";
type QueueSort = "none" | "desc" | "asc";

interface QueueMetrics {
  ready: number | null;
  total: number | null;
  unacked: number | null;
  unprocessable: number | null;
  health: string | null;
  hasMetrics: boolean;
}

function toNumberOrNull(val: any): number | null {
  if (typeof val === "number" && !Number.isNaN(val)) return val;
  if (typeof val === "string" && val.trim() !== "" && !Number.isNaN(Number(val))) {
    return Number(val);
  }
  return null;
}

function extractQueueMetrics(stat: any): QueueMetrics {
  if (!stat || typeof stat !== "object") {
    return { ready: null, total: null, unacked: null, unprocessable: null, health: null, hasMetrics: false };
  }
  const ready = toNumberOrNull(
    stat.readyMessages ?? stat.ReadyMessages ?? stat.messagesReady ?? stat.queueLength ?? stat.totalMessages ?? stat.TotalMessages
  );
  const total = toNumberOrNull(stat.totalMessages ?? stat.TotalMessages);
  const unacked = toNumberOrNull(stat.unacknowledgedMessages ?? stat.UnacknowledgedMessages ?? stat.messagesUnacknowledged);
  const unprocessable = toNumberOrNull(stat.unprocessableMessages ?? stat.UnprocessableMessages ?? stat.deadLetterMessages);
  const health = stat.status || stat.health || stat.healthStatus || null;
  const hasMetrics = ready !== null || total !== null || unacked !== null || unprocessable !== null;
  return { ready, total, unacked, unprocessable, health: health ? String(health) : null, hasMetrics };
}

interface ParsedCustomProperty {
  key: string;
  value: string;
}

function parseAgentCustomProperties(raw: any): ParsedCustomProperty[] {
  if (!raw) return [];
  let data = raw;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return [{ key: "value", value: data }];
    }
  }
  if (Array.isArray(data)) {
    return data.map((item, idx) => {
      if (item && typeof item === "object") {
        const k = item.key ?? item.Key ?? item.name ?? item.Name ?? item.code ?? item.Code;
        const v = item.value ?? item.Value;
        if (k !== undefined) {
          const valStr =
            v === null || v === undefined
              ? ""
              : typeof v === "object"
                ? JSON.stringify(v, null, 2)
                : String(v);
          return { key: String(k), value: valStr };
        }
        return { key: `#${idx + 1}`, value: JSON.stringify(item, null, 2) };
      }
      return { key: `#${idx + 1}`, value: String(item ?? "") };
    });
  }
  if (typeof data === "object") {
    return Object.entries(data).map(([k, v]) => ({
      key: k,
      value: v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v, null, 2) : String(v),
    }));
  }
  return [];
}

function formatAgentSimpleValue(val: any): string {
  if (val === null || val === undefined || val === "") return "-";
  if (Array.isArray(val)) {
    if (val.length === 0) return "-";
    if (val.every((item) => item === null || typeof item !== "object")) {
      return val.join(", ");
    }
    return JSON.stringify(val, null, 2);
  }
  if (typeof val === "object") {
    return JSON.stringify(val, null, 2);
  }
  return String(val);
}

export const TabGrpcConsumers: React.FC = () => {
  const { activeEnv, activeToken, masterToken, activeTenantId, isLoggedIn, loggedInUsername } = useAuth();

  const [loading, setLoading] = useState(false);
  const [consumers, setConsumers] = useState<any[]>([]);
  const [allStatuses, setAllStatuses] = useState<Record<string, any>>({});
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | ConnectionStatus>("all");
  const [queueFilter, setQueueFilter] = useState<QueueFilter>("all");
  const [queueSort, setQueueSort] = useState<QueueSort>("none");

  // Selected consumer live metrics inspection
  const [selectedConsumer, setSelectedConsumer] = useState<any | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [consumerStatusData, setConsumerStatusData] = useState<{ status: any; log: string } | null>(null);
  const [loadingAgentDetail, setLoadingAgentDetail] = useState(false);
  const [agentDetailData, setAgentDetailData] = useState<{
    agent: any | null;
    tenantId?: string;
    impersonated?: boolean;
    error?: string;
  } | null>(null);
  const agentCacheRef = useRef<Record<string, { agent: any | null; tenantId?: string; impersonated?: boolean }>>({});
  const [modalTab, setModalTab] = useState<"metrics" | "log" | "json">("metrics");

  // Manual code entry
  const [manualCode, setManualCode] = useState("");
  const [showManualInput, setShowManualInput] = useState(false);

  // Copied indicator
  const [copiedText, setCopiedText] = useState<string | null>(null);

  // Background batch verification
  const [isVerifyingBatch, setIsVerifyingBatch] = useState(false);
  const [verifyProgress, setVerifyProgress] = useState<{ current: number; total: number } | null>(null);
  const abortBatchRef = useRef(false);

  // Background gRPC Monitor worker state
  const [monitorStatus, setMonitorStatus] = useState<any | null>(null);
  const [isRunningMonitor, setIsRunningMonitor] = useState(false);
  const [monitorNotice, setMonitorNotice] = useState<{ type: "ok" | "error"; text: string } | null>(null);

  // Admin-only monitor config dialog
  const [monitorConfigOpen, setMonitorConfigOpen] = useState(false);
  const [cfgRecipients, setCfgRecipients] = useState<string[]>([]);
  const [cfgNewEmail, setCfgNewEmail] = useState("");
  const [cfgThreshold, setCfgThreshold] = useState<number>(5);
  const [cfgInterval, setCfgInterval] = useState<number>(30);
  const [cfgEnabled, setCfgEnabled] = useState<boolean>(false);
  const [cfgError, setCfgError] = useState<string | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);

  const authTokenForAdmin = masterToken || activeToken || "";
  const isMonitorAdmin =
    Boolean(monitorStatus?.can_edit_config) &&
    (!loggedInUsername || loggedInUsername.toLowerCase() === "martin.macko@assecosol.com");

  const fetchMonitorStatus = useCallback(async () => {
    if (!isLoggedIn || !authTokenForAdmin) return;
    try {
      const res = await ApiClient.getGrpcMonitorStatus(authTokenForAdmin);
      setMonitorStatus(res);
    } catch {
      // Neobtěžujeme uživatele při běžném načtení statusu monitoru
    }
  }, [isLoggedIn, authTokenForAdmin]);

  useEffect(() => {
    fetchMonitorStatus();
  }, [fetchMonitorStatus]);

  const openMonitorConfig = () => {
    if (!isMonitorAdmin || !monitorStatus) return;
    setCfgRecipients(Array.isArray(monitorStatus.recipients) ? [...monitorStatus.recipients] : []);
    setCfgNewEmail("");
    setCfgThreshold(typeof monitorStatus.threshold === "number" ? monitorStatus.threshold : 5);
    setCfgInterval(typeof monitorStatus.interval_minutes === "number" ? monitorStatus.interval_minutes : 30);
    setCfgEnabled(Boolean(monitorStatus.enabled));
    setCfgError(null);
    setMonitorConfigOpen(true);
  };

  const handleAddRecipient = () => {
    const email = cfgNewEmail.trim();
    if (!email) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setCfgError(`Neplatná e-mailová adresa: ${email}`);
      return;
    }
    if (cfgRecipients.some((r) => r.toLowerCase() === email.toLowerCase())) {
      setCfgError("Tato e-mailová adresa už v seznamu je.");
      return;
    }
    setCfgError(null);
    setCfgRecipients([...cfgRecipients, email]);
    setCfgNewEmail("");
  };

  const handleSaveMonitorConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isMonitorAdmin || savingConfig) return;
    if (cfgRecipients.length === 0) {
      setCfgError("Musí zůstat alespoň jeden e-mail příjemce.");
      return;
    }
    setSavingConfig(true);
    setCfgError(null);
    try {
      const res = await ApiClient.updateGrpcMonitorConfig(authTokenForAdmin, {
        recipients: cfgRecipients,
        threshold: cfgThreshold,
        interval_minutes: cfgInterval,
        enabled: cfgEnabled,
      });
      if (res?.monitor) setMonitorStatus(res.monitor);
      setMonitorConfigOpen(false);
      setMonitorNotice({
        type: "ok",
        text: `Konfigurace monitoru uložena (${cfgRecipients.length} příjemců, práh > ${cfgThreshold}, interval ${cfgInterval} min, worker ${cfgEnabled ? "zapnut" : "vypnut"}).`,
      });
    } catch (err: any) {
      setCfgError(err?.message || "Uložení konfigurace selhalo.");
    } finally {
      setSavingConfig(false);
    }
  };

  const handleRunMonitorNow = async () => {
    if (!isLoggedIn || !activeToken || isRunningMonitor) return;
    setIsRunningMonitor(true);
    setMonitorNotice(null);
    try {
      const res = await ApiClient.runGrpcMonitorNow(activeEnv, activeToken, activeTenantId, true);
      const run = res?.run;
      if (res?.monitor) setMonitorStatus(res.monitor);
      if (run) {
        const incidentsTotal = (run.new_count || 0) + (run.persisting_count || 0);
        const mailInfo = run.email_sent
          ? "E-mail odeslán."
          : run.email_error
          ? `Chyba e-mailu: ${run.email_error}`
          : incidentsTotal === 0 && (run.resolved_count || 0) === 0
          ? "Žádné fronty nad prahem (e-mail nebyl potřeba)."
          : "E-mail neodeslán.";
        setMonitorNotice({
          type: run.email_error ? "error" : "ok",
          text: `Kontrola hotova (${run.checked_consumers}/${run.total_consumers}): ${run.new_count} nových, ${run.persisting_count} trvajících, ${run.resolved_count} vyřešených. ${mailInfo}`,
        });
      }
    } catch (err: any) {
      setMonitorNotice({
        type: "error",
        text: err?.message || "Spuštění kontroly monitoru selhalo.",
      });
    } finally {
      setIsRunningMonitor(false);
    }
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedText(text);
    setTimeout(() => setCopiedText(null), 2000);
  };

  const fetchConsumers = useCallback(async () => {
    if (!isLoggedIn) return;
    setLoading(true);
    try {
      const res = await ApiClient.getGrpcConsumers(activeEnv, activeToken || "", activeTenantId);
      setConsumers(res.grpc_consumers || []);
      setAllStatuses(res.all_statuses || {});
    } catch (err) {
      console.error(err);
      setConsumers([]);
      setAllStatuses({});
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeEnv, activeTenantId, isLoggedIn]);

  useEffect(() => {
    agentCacheRef.current = {};
    if (isLoggedIn) {
      fetchConsumers();
    }
  }, [isLoggedIn, fetchConsumers]);

  // Helper to determine accurate connectivity status
  const getConsumerStatus = useCallback(
    (c: any): ConnectionStatus => {
      const code = c.code || "";
      const id = c.id || "";
      const stat = allStatuses[code] || allStatuses[id];

      if (stat) {
        if (
          stat.connected === true ||
          stat.isConnected === true ||
          stat.status === "Healthy" ||
          stat.healthy === true
        ) {
          return "connected";
        }
        if (
          stat.connected === false ||
          stat.isConnected === false ||
          stat.status === "Degraded" ||
          stat.status === "Unhealthy" ||
          stat.healthy === false
        ) {
          return "disconnected";
        }
      }

      if (c.connected === true || c.isConnected === true || c.status === "Healthy" || c.healthy === true) {
        return "connected";
      }
      if (c.connected === false || c.isConnected === false || c.status === "Degraded" || c.status === "Unhealthy") {
        return "disconnected";
      }

      return "unverified";
    },
    [allStatuses]
  );

  // Inspect live status by consumer code or id (+ parallel Data Agent lookup by code)
  const inspectConsumer = async (c: any, forceRefreshAgent: boolean = false) => {
    const code = c.code || "";
    const cid = c.id || "";
    const clientId = c.clientId || "";
    if ((!code && !cid) || !isLoggedIn) return;

    setSelectedConsumer(c);
    setModalTab("metrics");
    setLoadingStatus(true);
    setConsumerStatusData(null);

    // 1. Paralelní dohledání detailu Data Agenta podle kódu konzumera
    const lookupCode = code || clientId || cid;
    const cacheKey = `${activeEnv}::${activeTenantId}::${lookupCode.toLowerCase()}`;
    if (!forceRefreshAgent && agentCacheRef.current[cacheKey]) {
      setAgentDetailData(agentCacheRef.current[cacheKey]);
      setLoadingAgentDetail(false);
    } else if (lookupCode) {
      setLoadingAgentDetail(true);
      setAgentDetailData(null);
      ApiClient.getDataAgentByCode(activeEnv, activeToken || "", activeTenantId, lookupCode, clientId || undefined)
        .then((agentRes) => {
          const entry = {
            agent: agentRes?.agent || null,
            tenantId: agentRes?.tenant_id,
            impersonated: Boolean(agentRes?.impersonated),
          };
          agentCacheRef.current[cacheKey] = entry;
          setAgentDetailData(entry);
        })
        .catch((err: any) => {
          setAgentDetailData({
            agent: null,
            error: String(err?.message || err || "Nepodařilo se načíst detail Data Agenta."),
          });
        })
        .finally(() => {
          setLoadingAgentDetail(false);
        });
    } else {
      setAgentDetailData(null);
      setLoadingAgentDetail(false);
    }

    // 2. Načtení live stavu a metrik z Message Gateway
    try {
      const res = await ApiClient.getGrpcConsumerStatus(activeEnv, activeToken || "", activeTenantId, code || undefined, cid || undefined);
      setConsumerStatusData({ status: res.status, log: res.log || "" });

      // Update live status map so the row in table updates dynamically
      if (res.status) {
        setAllStatuses((prev) => ({
          ...prev,
          ...(code ? { [code]: res.status } : {}),
          ...(cid ? { [cid]: res.status } : {}),
        }));
      }
    } catch (err: any) {
      setConsumerStatusData({
        status: null,
        log: String(err?.message || err || "Chyba při komunikaci s Message Gateway."),
      });
    } finally {
      setLoadingStatus(false);
    }
  };

  // Inspect manual custom code
  const inspectManualCode = () => {
    if (!manualCode.trim()) return;
    inspectConsumer({ code: manualCode.trim(), id: manualCode.trim() });
  };

  // Filtered & optionally sorted consumers list
  const filteredConsumers = useMemo(() => {
    const q = search.toLowerCase().trim();

    const filtered = consumers.filter((c: any) => {
      const status = getConsumerStatus(c);

      // Status filter
      if (statusFilter !== "all" && status !== statusFilter) {
        return false;
      }

      // Queue filter
      if (queueFilter !== "all") {
        const liveStat = allStatuses[c.code || ""] || allStatuses[c.id || ""] || c;
        const qm = extractQueueMetrics(liveStat);
        const ready = qm.ready ?? 0;
        const unacked = qm.unacked ?? 0;
        const unproc = qm.unprocessable ?? 0;

        if (queueFilter === "with_messages" && ready + unacked + unproc <= 0) return false;
        if (queueFilter === "ready" && ready <= 0) return false;
        if (queueFilter === "unacked" && unacked <= 0) return false;
        if (queueFilter === "unprocessable" && unproc <= 0) return false;
      }

      // Text search
      if (!q) return true;
      return (
        String(c.code || "").toLowerCase().includes(q) ||
        String(c.id || "").toLowerCase().includes(q) ||
        String(c.clientId || "").toLowerCase().includes(q)
      );
    });

    const effectiveSort: QueueSort =
      queueSort !== "none" ? queueSort : queueFilter !== "all" ? "desc" : "none";

    if (effectiveSort === "none") {
      return filtered;
    }

    const scoreFor = (c: any): number => {
      const liveStat = allStatuses[c.code || ""] || allStatuses[c.id || ""] || c;
      const qm = extractQueueMetrics(liveStat);
      if (!qm.hasMetrics) return -1;
      if (queueFilter === "ready") return qm.ready ?? 0;
      if (queueFilter === "unacked") return qm.unacked ?? 0;
      if (queueFilter === "unprocessable") return qm.unprocessable ?? 0;
      return (qm.ready ?? 0) + (qm.unacked ?? 0) + (qm.unprocessable ?? 0);
    };

    return [...filtered].sort((a, b) => {
      const sa = scoreFor(a);
      const sb = scoreFor(b);
      if (sa === -1 && sb === -1) return 0;
      if (sa === -1) return 1;
      if (sb === -1) return -1;
      return effectiveSort === "desc" ? sb - sa : sa - sb;
    });
  }, [consumers, getConsumerStatus, allStatuses, search, statusFilter, queueFilter, queueSort]);

  const consumerSortAccessors = useMemo(
    () => ({
      status: (c: any) => {
        const s = getConsumerStatus(c);
        return s === "connected" ? "Připojen" : s === "disconnected" ? "Odpojen" : "Neověřeno";
      },
      queue: (c: any) => {
        const liveStat = allStatuses[c.code || ""] || allStatuses[c.id || ""] || c;
        const qm = extractQueueMetrics(liveStat);
        if (!qm.hasMetrics) return null;
        if (queueFilter === "ready") return qm.ready ?? 0;
        if (queueFilter === "unacked") return qm.unacked ?? 0;
        if (queueFilter === "unprocessable") return qm.unprocessable ?? 0;
        return (qm.ready ?? 0) + (qm.unacked ?? 0) + (qm.unprocessable ?? 0);
      },
      code: (c: any) => c.code || "",
      id: (c: any) => c.id || "",
      clientId: (c: any) => c.clientId || "",
    }),
    [getConsumerStatus, allStatuses, queueFilter]
  );

  const {
    sortedItems: sortedConsumers,
    sortConfig: consumerSortConfig,
    requestSort: requestConsumerSort,
    setSortConfig: setConsumerSortConfig,
  } = useTableSort(filteredConsumers, consumerSortAccessors);

  // Sync manual "Seřadit podle fronty" button with table sort
  const handleConsumerHeaderSort = (key: "status" | "queue" | "code" | "id" | "clientId") => {
    if (key !== "queue" && queueSort !== "none") {
      setQueueSort("none");
    }
    requestConsumerSort(key);
  };

  // KPIs
  const stats = useMemo(() => {
    let connected = 0;
    let disconnected = 0;
    let unverified = 0;
    let totalReady = 0;
    let totalUnacked = 0;
    let totalUnprocessable = 0;
    let withQueueMetrics = 0;
    let consumersWithAny = 0;
    let consumersWithReady = 0;
    let consumersWithUnacked = 0;
    let consumersWithUnprocessable = 0;

    for (const c of consumers) {
      const status = getConsumerStatus(c);
      if (status === "connected") connected++;
      else if (status === "disconnected") disconnected++;
      else unverified++;

      const stat = allStatuses[c.code || ""] || allStatuses[c.id || ""] || c;
      const qm = extractQueueMetrics(stat);
      if (qm.hasMetrics) {
        withQueueMetrics++;
        const r = qm.ready ?? 0;
        const u = qm.unacked ?? 0;
        const p = qm.unprocessable ?? 0;
        totalReady += r;
        totalUnacked += u;
        totalUnprocessable += p;
        if (r + u + p > 0) consumersWithAny++;
        if (r > 0) consumersWithReady++;
        if (u > 0) consumersWithUnacked++;
        if (p > 0) consumersWithUnprocessable++;
      }
    }

    return {
      total: consumers.length,
      connected,
      disconnected,
      unverified,
      totalReady,
      totalUnacked,
      totalUnprocessable,
      withQueueMetrics,
      consumersWithAny,
      consumersWithReady,
      consumersWithUnacked,
      consumersWithUnprocessable,
    };
  }, [consumers, getConsumerStatus, allStatuses]);

  // Is list currently filtered (by text search, status tab, or queue filter)?
  const hasActiveFilters = statusFilter !== "all" || queueFilter !== "all" || search.trim() !== "";
  const isFiltered = filteredConsumers.length < consumers.length;

  const toggleQueueSort = () => {
    setConsumerSortConfig({ key: null, direction: "asc" });
    setQueueSort((prev) => (prev === "none" ? "desc" : prev === "desc" ? "asc" : "none"));
  };

  // Background verification of only currently visible / selected consumers
  const verifyVisibleInBackground = async () => {
    if (!activeToken || !isLoggedIn || isVerifyingBatch) return;

    // Seznam consumerů k ověření: ověřujeme pouze viditelné / vyfiltrované consumery
    const targetList = filteredConsumers;
    const itemsToCheck = targetList
      .map((c) => ({ code: c.code, id: c.id }))
      .filter((c) => Boolean(c.code || c.id));

    if (itemsToCheck.length === 0) return;

    abortBatchRef.current = false;
    setIsVerifyingBatch(true);
    setVerifyProgress({ current: 0, total: itemsToCheck.length });

    // Dávkování po 25 kusech pro rychlé a plynulé aktualizace stavů v UI
    const batchSize = 25;
    for (let i = 0; i < itemsToCheck.length; i += batchSize) {
      if (abortBatchRef.current) break;
      const chunk = itemsToCheck.slice(i, i + batchSize);
      try {
        const res = await ApiClient.verifyGrpcConsumersBatch(
          activeEnv,
          activeToken,
          activeTenantId,
          chunk
        );
        if (res.statuses) {
          setAllStatuses((prev) => ({
            ...prev,
            ...res.statuses,
          }));
        }
      } catch (err) {
        console.error("Chyba při hromadném ověřování:", err);
      }
      setVerifyProgress({
        current: Math.min(i + batchSize, itemsToCheck.length),
        total: itemsToCheck.length,
      });
    }

    setIsVerifyingBatch(false);
    setTimeout(() => setVerifyProgress(null), 3000);
  };

  return (
    <div className="space-y-4">
      {/* --- TOP BAR: FILTRY & STRÁNKOVÁNÍ --- */}
      <Card className="border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
        <div className="p-3 bg-slate-50/70 dark:bg-slate-900/70 border-b border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Radio className="w-4 h-4 text-teal-600" />
            <span className="text-xs font-bold text-slate-800 dark:text-slate-200 uppercase tracking-wider">
              Registrované gRPC Consumery (Message Gateway)
            </span>
            <Badge variant="info">{filteredConsumers.length} z {consumers.length}</Badge>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {/* Status Filter Pill buttons */}
            <div className="flex items-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setStatusFilter("all")}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  statusFilter === "all"
                    ? "bg-teal-500 text-white font-medium shadow-sm"
                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                }`}
              >
                Všechny ({consumers.length})
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter("connected")}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  statusFilter === "connected"
                    ? "bg-emerald-600 text-white font-medium shadow-sm"
                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                }`}
              >
                🟢 Připojeno ({stats.connected})
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter("disconnected")}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  statusFilter === "disconnected"
                    ? "bg-rose-600 text-white font-medium shadow-sm"
                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                }`}
              >
                🔴 Odpojeno ({stats.disconnected})
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter("unverified")}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  statusFilter === "unverified"
                    ? "bg-slate-600 text-white font-medium shadow-sm"
                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                }`}
              >
                ⚪ Neověřeno ({stats.unverified})
              </button>
            </div>

            {/* Fulltext Search input */}
            <div className="relative w-64">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <Input
                placeholder="Filtrovat kód, ID, client ID..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-8 pr-8 h-8 text-xs bg-white dark:bg-slate-900"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                  title="Vymazat filtr"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Manual Code Entry Toggle */}
            <Button
              variant={showManualInput ? "secondary" : "outline"}
              size="sm"
              onClick={() => setShowManualInput(!showManualInput)}
              className="h-8 text-xs gap-1"
              title="Ruční zadání kódu consumera"
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-slate-500" />
              <span>Ruční zadání</span>
            </Button>

            {/* Batch Background Verification Button */}
            <Button
              variant="primary"
              size="sm"
              onClick={verifyVisibleInBackground}
              disabled={isVerifyingBatch || loading || filteredConsumers.length === 0}
              className="gap-1.5 h-8 text-xs bg-emerald-600 hover:bg-emerald-700 text-white"
              title={
                isFiltered
                  ? `Ověří stavy ${filteredConsumers.length} aktuálně vyfiltrovaných konzumentů na pozadí`
                  : "Ověří stavy všech gRPC konzumentů na pozadí přes Message Gateway"
              }
            >
              {isVerifyingBatch ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Zap className="w-3.5 h-3.5 text-amber-300" />
              )}
              <span>
                {isVerifyingBatch
                  ? `Ověřuji (${verifyProgress?.current}/${verifyProgress?.total})...`
                  : isFiltered
                  ? `Ověřit výběr (${filteredConsumers.length})`
                  : `Ověřit vše na pozadí (${consumers.length})`}
              </span>
            </Button>

            <Button
              variant="outline"
              size="sm"
              onClick={handleRunMonitorNow}
              disabled={isRunningMonitor || loading}
              className="gap-1.5 h-8 text-xs border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40"
              title={
                monitorStatus?.last_run?.display_time
                  ? `Poslední běh: ${monitorStatus.last_run.display_time} (práh > ${monitorStatus.threshold}, interval ${monitorStatus.interval_minutes} min)`
                  : "Spustit kontrolu všech front a odeslat souhrnný e-mail"
              }
            >
              {isRunningMonitor ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Mail className="w-3.5 h-3.5" />
              )}
              <span>{isRunningMonitor ? "Monitoruji..." : "Monitoring & Mail"}</span>
            </Button>

            {isMonitorAdmin && (
              <Button
                variant="outline"
                size="sm"
                onClick={openMonitorConfig}
                className="gap-1.5 h-8 text-xs border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40"
                title="Nastavení příjemců a parametrů gRPC monitoru (pouze správce)"
              >
                <Settings className="w-3.5 h-3.5" />
                <span>Nastavení monitoru</span>
              </Button>
            )}

            <Button
              variant="outline"
              size="sm"
              onClick={fetchConsumers}
              disabled={loading}
              className="gap-1 h-8 text-xs"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>Obnovit stav</span>
            </Button>
          </div>
        </div>

        {/* Monitor Status / Result Banner */}
        {(monitorNotice || monitorStatus?.last_run) && (
          <div
            className={`px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-xs ${
              monitorNotice?.type === "error"
                ? "bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300"
                : "bg-indigo-50/70 dark:bg-indigo-950/30 border-indigo-200 dark:border-indigo-800 text-indigo-800 dark:text-indigo-300"
            }`}
          >
            <div className="flex items-center gap-2">
              <Mail className="w-3.5 h-3.5 shrink-0" />
              {monitorNotice ? (
                <span>{monitorNotice.text}</span>
              ) : (
                <span>
                  Poslední monitoring: <strong>{monitorStatus.last_run.display_time}</strong> · Nad prahem (&gt;{monitorStatus.threshold}):{" "}
                  <strong>{monitorStatus.last_run.active_incidents_count}</strong>
                  {monitorStatus.last_run.email_sent ? " · Souhrnný e-mail odeslán" : ""}
                  {monitorStatus.last_run.email_error ? ` · Chyba SMTP: ${monitorStatus.last_run.email_error}` : ""}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 text-[11px] opacity-80">
              <span>
                Auto-worker: {monitorStatus?.enabled ? `Zapnut (${monitorStatus.interval_minutes} min)` : "Vypnut (.env)"}
              </span>
              {monitorNotice && (
                <button
                  type="button"
                  onClick={() => setMonitorNotice(null)}
                  className="hover:opacity-100"
                  title="Zavřít oznámení"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Live Progress Bar for Background Batch Check */}
        {verifyProgress && (
          <div className="px-3 py-1.5 bg-emerald-50 dark:bg-emerald-950/40 border-b border-emerald-200 dark:border-emerald-800 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-800 dark:text-emerald-300">
            <div className="flex items-center gap-2">
              <RefreshCw className="w-3 h-3 animate-spin text-emerald-600" />
              <span className="font-medium">
                Probíhá hromadné ověřování konektivity a front gRPC konzumentů na pozadí:
              </span>
              <span className="font-bold">
                {verifyProgress.current} z {verifyProgress.total} hotovo
              </span>
              {stats.consumersWithAny > 0 && (
                <Badge variant="warning" className="ml-1">
                  📬 Nalezeno {stats.consumersWithAny} se zprávami ve frontě
                </Badge>
              )}
            </div>
            <div className="flex items-center gap-2">
              <div className="w-36 bg-emerald-200 dark:bg-emerald-900 rounded-full h-2 overflow-hidden">
                <div
                  className="bg-emerald-600 h-2 transition-all duration-300"
                  style={{ width: `${(verifyProgress.current / verifyProgress.total) * 100}%` }}
                />
              </div>
              {isVerifyingBatch && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    abortBatchRef.current = true;
                  }}
                  className="h-6 px-2 text-[11px] gap-1 border-rose-300 text-rose-700 hover:bg-rose-50 dark:border-rose-800 dark:text-rose-300"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  <span>Zastavit</span>
                </Button>
              )}
            </div>
          </div>
        )}

        {/* Queue Filter & Sort Strip */}
        <div className="px-3 py-2 bg-white dark:bg-slate-900/80 border-b border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-semibold text-slate-600 dark:text-slate-400">Filtr fronty:</span>
            <div className="flex items-center bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setQueueFilter("all")}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  queueFilter === "all"
                    ? "bg-teal-500 text-white font-medium shadow-sm"
                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                }`}
              >
                Všechny fronty
              </button>
              <button
                type="button"
                onClick={() => setQueueFilter("with_messages")}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  queueFilter === "with_messages"
                    ? "bg-amber-600 text-white font-medium shadow-sm"
                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                }`}
                title="Zobrazí konzumenty, kteří mají jakékoli zprávy ve frontě (ready + unacked + unprocessable > 0)"
              >
                📬 Mají zprávy ({stats.consumersWithAny})
              </button>
              <button
                type="button"
                onClick={() => setQueueFilter("ready")}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  queueFilter === "ready"
                    ? "bg-amber-500 text-white font-medium shadow-sm"
                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                }`}
                title="Pouze konzumenti s readyMessages > 0"
              >
                📥 Ready ({stats.consumersWithReady})
              </button>
              <button
                type="button"
                onClick={() => setQueueFilter("unacked")}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  queueFilter === "unacked"
                    ? "bg-orange-600 text-white font-medium shadow-sm"
                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                }`}
                title="Pouze konzumenti s unacknowledgedMessages > 0"
              >
                ⏳ Unacked ({stats.consumersWithUnacked})
              </button>
              <button
                type="button"
                onClick={() => setQueueFilter("unprocessable")}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  queueFilter === "unprocessable"
                    ? "bg-rose-600 text-white font-medium shadow-sm"
                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                }`}
                title="Pouze konzumenti s unprocessableMessages > 0"
              >
                ❌ Chybné ({stats.consumersWithUnprocessable})
              </button>
            </div>

            {hasActiveFilters && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setStatusFilter("all");
                  setQueueFilter("all");
                  setSearch("");
                }}
                className="h-7 px-2 text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 gap-1"
              >
                <X className="w-3 h-3" />
                <span>Zrušit filtry</span>
              </Button>
            )}
          </div>

          <Button
            variant={queueSort !== "none" ? "secondary" : "outline"}
            size="sm"
            onClick={toggleQueueSort}
            className="h-7 text-xs gap-1.5"
            title="Seřadit konzumenty podle počtu zpráv ve frontě"
          >
            {queueSort === "desc" ? (
              <ArrowDown className="w-3.5 h-3.5 text-amber-600" />
            ) : queueSort === "asc" ? (
              <ArrowUp className="w-3.5 h-3.5 text-teal-600" />
            ) : (
              <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
            )}
            <span>
              {queueSort === "desc"
                ? "Řazení: Nejvíce zpráv nahoře"
                : queueSort === "asc"
                ? "Řazení: Nejméně zpráv nahoře"
                : "Seřadit podle fronty"}
            </span>
          </Button>
        </div>

        {/* Collapsible Manual Code Input */}
        {showManualInput && (
          <div className="p-3 bg-teal-50/40 dark:bg-teal-950/20 border-b border-teal-100 dark:border-teal-900/30 flex items-center gap-2 text-xs">
            <span className="font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap">
              Test libovolného kódu consumera:
            </span>
            <div className="relative flex-grow max-w-md">
              <Input
                placeholder="Zadejte kód consumera (např. PURTEX_s_r-f66c1e8d-...)..."
                value={manualCode}
                onChange={(e) => setManualCode(e.target.value)}
                className="h-8 text-xs bg-white dark:bg-slate-900 font-mono"
                onKeyDown={(e) => e.key === "Enter" && inspectManualCode()}
              />
            </div>
            <Button
              variant="primary"
              size="sm"
              onClick={inspectManualCode}
              disabled={!manualCode.trim() || loadingStatus}
              className="h-8 text-xs gap-1"
            >
              <Activity className="w-3.5 h-3.5" />
              <span>Načíst stav ze serveru</span>
            </Button>
          </div>
        )}

        {/* KPI Strip */}
        <div className="px-3 py-2 bg-slate-50/50 dark:bg-slate-900/50 flex flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold text-slate-700 dark:text-slate-300">Souhrn:</span>
          <Badge variant="neutral">{stats.total} celkem</Badge>
          <Badge variant="success">🟢 {stats.connected} připojeno (online)</Badge>
          <Badge variant="error">🔴 {stats.disconnected} odpojeno (offline)</Badge>
          <Badge variant="neutral">⚪ {stats.unverified} neověřeno</Badge>
          {stats.withQueueMetrics > 0 && (
            <>
              <span className="text-slate-300 dark:text-slate-700">|</span>
              <button
                type="button"
                onClick={() => setQueueFilter(queueFilter === "ready" ? "all" : "ready")}
                className="focus:outline-none"
                title="Kliknutím vyfiltrujete konzumenty s readyMessages > 0"
              >
                <Badge
                  variant={stats.totalReady > 0 ? "warning" : "neutral"}
                  className="cursor-pointer hover:opacity-85"
                >
                  📬 {stats.totalReady} ve frontě ({stats.consumersWithReady} konz.)
                </Badge>
              </button>
              {stats.totalUnacked > 0 && (
                <button
                  type="button"
                  onClick={() => setQueueFilter(queueFilter === "unacked" ? "all" : "unacked")}
                  className="focus:outline-none"
                  title="Kliknutím vyfiltrujete konzumenty s unacknowledgedMessages > 0"
                >
                  <Badge variant="warning" className="cursor-pointer hover:opacity-85">
                    ⏳ {stats.totalUnacked} unacked ({stats.consumersWithUnacked})
                  </Badge>
                </button>
              )}
              {stats.totalUnprocessable > 0 && (
                <button
                  type="button"
                  onClick={() => setQueueFilter(queueFilter === "unprocessable" ? "all" : "unprocessable")}
                  className="focus:outline-none"
                  title="Kliknutím vyfiltrujete konzumenty s unprocessableMessages > 0"
                >
                  <Badge variant="error" className="cursor-pointer hover:opacity-85">
                    ❌ {stats.totalUnprocessable} nezpracovatelných ({stats.consumersWithUnprocessable})
                  </Badge>
                </button>
              )}
            </>
          )}
          <span className="text-slate-400 text-[11px] ml-auto">
            Data z Message Gateway: <code>/api/v1/Consumer/gRPC/code/&#123;code&#125;/status</code>
          </span>
        </div>

        {/* --- TABLE OF CONSUMERS --- */}
        <div className="overflow-x-auto overflow-y-auto max-h-[600px] border-t border-slate-100 dark:border-slate-800">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800 shadow-sm border-b border-slate-200 dark:border-slate-700">
              <tr className="text-slate-600 dark:text-slate-300 font-semibold">
                <SortableTh sortKey="status" sortConfig={consumerSortConfig} onSort={handleConsumerHeaderSort} className="py-2.5 px-3 w-36">Stav konektivity</SortableTh>
                <SortableTh sortKey="queue" sortConfig={consumerSortConfig} onSort={handleConsumerHeaderSort} className="py-2.5 px-3 min-w-[170px]">Fronta zpráv (MSGGW)</SortableTh>
                <SortableTh sortKey="code" sortConfig={consumerSortConfig} onSort={handleConsumerHeaderSort} className="py-2.5 px-3">Kód Consumera (code)</SortableTh>
                <SortableTh sortKey="id" sortConfig={consumerSortConfig} onSort={handleConsumerHeaderSort} className="py-2.5 px-3">Consumer ID</SortableTh>
                <SortableTh sortKey="clientId" sortConfig={consumerSortConfig} onSort={handleConsumerHeaderSort} className="py-2.5 px-3">Client ID</SortableTh>
                <th className="py-2.5 px-3 text-right">Akce</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {sortedConsumers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-slate-400">
                    {loading ? "Načítám gRPC consumery..." : "Nebyly nalezeny žádné záznamy odpovídající zadaným filtrům."}
                  </td>
                </tr>
              ) : (
                sortedConsumers.map((c: any, idx: number) => {
                  const status = getConsumerStatus(c);
                  const code = c.code || c.id || `grpc-${idx}`;
                  const liveStat = allStatuses[c.code || ""] || allStatuses[c.id || ""] || c;
                  const qm = extractQueueMetrics(liveStat);

                  return (
                    <tr key={code} className="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors">
                      <td className="py-2.5 px-3">
                        {status === "connected" ? (
                          <Badge variant="success" className="gap-1.5">
                            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                            <span>Připojen</span>
                          </Badge>
                        ) : status === "disconnected" ? (
                          <Badge variant="error" className="gap-1.5">
                            <span className="w-2 h-2 rounded-full bg-rose-500"></span>
                            <span>Odpojen</span>
                          </Badge>
                        ) : (
                          <Badge variant="neutral" className="gap-1.5 text-slate-500" title="Konektivita nebyla hromadným dotazem ověřena. Klikněte na 'Zobrazit stav & metriky'.">
                            <span className="w-2 h-2 rounded-full bg-slate-400"></span>
                            <span>Neověřeno</span>
                          </Badge>
                        )}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        {qm.hasMetrics ? (
                          <div
                            className="flex items-center gap-1.5 flex-wrap"
                            title={`Ve frontě (readyMessages): ${qm.ready ?? "-"} | Neakceptované (unacknowledgedMessages): ${qm.unacked ?? 0} | Nezpracovatelné (unprocessableMessages): ${qm.unprocessable ?? 0}${qm.total !== null ? ` | Celkem (totalMessages): ${qm.total}` : ""}`}
                          >
                            <Badge variant={qm.ready && qm.ready > 0 ? "warning" : "neutral"} className="font-mono">
                              📬 {qm.ready ?? 0}
                            </Badge>
                            {qm.unacked !== null && qm.unacked > 0 && (
                              <Badge variant="warning" className="font-mono" title="Neakceptované zprávy (unacknowledgedMessages)">
                                ⏳ {qm.unacked}
                              </Badge>
                            )}
                            {qm.unprocessable !== null && qm.unprocessable > 0 && (
                              <Badge variant="error" className="font-mono" title="Nezpracovatelné zprávy (unprocessableMessages)">
                                ❌ {qm.unprocessable}
                              </Badge>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-400" title="Klikněte na 'Ověřit výběr' nebo 'Zobrazit stav & metriky' pro načtení fronty z Message Gateway">-</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-semibold font-mono text-slate-800 dark:text-slate-100">
                        <div className="flex items-center gap-1.5">
                          <span>{c.code || "-"}</span>
                          {c.code && (
                            <button
                              type="button"
                              onClick={() => copyToClipboard(c.code)}
                              className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                              title="Kopírovat kód"
                            >
                              {copiedText === c.code ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-500">
                        <div className="flex items-center gap-1.5">
                          <span>{c.id || "-"}</span>
                          {c.id && (
                            <button
                              type="button"
                              onClick={() => copyToClipboard(c.id)}
                              className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                              title="Kopírovat ID"
                            >
                              {copiedText === c.id ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-teal-600 dark:text-teal-400">
                        {c.clientId || "-"}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs gap-1 border-teal-300 dark:border-teal-700 text-teal-700 dark:text-teal-300 hover:bg-teal-50"
                          onClick={() => inspectConsumer(c)}
                        >
                          <Activity className="w-3 h-3 text-teal-600" />
                          <span>Zobrazit stav & metriky</span>
                        </Button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </Card>

      {/* --- DETAIL / INSPECTION MODAL --- */}
      {selectedConsumer && (
        <Dialog open={Boolean(selectedConsumer)} onOpenChange={(open) => !open && setSelectedConsumer(null)}>
          <DialogContent className="max-w-4xl max-h-[90vh] flex flex-col p-0 overflow-hidden">
            <DialogHeader className="p-4 pb-3 border-b border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/50">
              <div className="flex items-center justify-between pr-6">
                <div className="flex items-center gap-2">
                  <Activity className="w-5 h-5 text-teal-600 shrink-0" />
                  <div>
                    <DialogTitle className="text-base font-bold text-slate-900 dark:text-slate-100">
                      Live stav a metriky gRPC consumera
                    </DialogTitle>
                    <DialogDescription className="text-xs text-slate-500 font-mono break-all">
                      {selectedConsumer.code || selectedConsumer.id}
                    </DialogDescription>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {consumerStatusData?.status && (
                    consumerStatusData.status.connected ||
                    consumerStatusData.status.isConnected ||
                    consumerStatusData.status.status === "Healthy" ? (
                      <Badge variant="success" className="gap-1">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Online</span>
                      </Badge>
                    ) : (
                      <Badge variant="error" className="gap-1">
                        <XCircle className="w-3.5 h-3.5" />
                        <span>Offline</span>
                      </Badge>
                    )
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => inspectConsumer(selectedConsumer, true)}
                    disabled={loadingStatus || loadingAgentDetail}
                    className="h-7 text-xs gap-1"
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingStatus || loadingAgentDetail ? "animate-spin" : ""}`} />
                    <span>Obnovit</span>
                  </Button>
                </div>
              </div>

              {/* Modal Tabs */}
              <div className="flex items-center gap-2 mt-3 pt-2 border-t border-slate-200 dark:border-slate-800 text-xs">
                <button
                  type="button"
                  onClick={() => setModalTab("metrics")}
                  className={`flex items-center gap-1.5 px-3 py-1.5 font-medium rounded-md transition-colors ${
                    modalTab === "metrics"
                      ? "bg-teal-500 text-white"
                      : "text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                  }`}
                >
                  <Activity className="w-3.5 h-3.5" />
                  <span>Stav & Metriky</span>
                </button>
                <button
                  type="button"
                  onClick={() => setModalTab("log")}
                  className={`flex items-center gap-1.5 px-3 py-1.5 font-medium rounded-md transition-colors ${
                    modalTab === "log"
                      ? "bg-teal-500 text-white"
                      : "text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                  }`}
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>Protokol zprávy</span>
                </button>
                <button
                  type="button"
                  onClick={() => setModalTab("json")}
                  className={`flex items-center gap-1.5 px-3 py-1.5 font-medium rounded-md transition-colors ${
                    modalTab === "json"
                      ? "bg-teal-500 text-white"
                      : "text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                  }`}
                >
                  <FileJson className="w-3.5 h-3.5" />
                  <span>Surový JSON</span>
                </button>
              </div>
            </DialogHeader>

            <div className="p-4 flex-grow overflow-y-auto max-h-[68vh] text-xs">
              {loadingStatus ? (
                <div className="py-12 flex flex-col items-center justify-center gap-2 text-slate-400">
                  <RefreshCw className="w-6 h-6 animate-spin text-teal-600" />
                  <span>Dotazuji Message Gateway na stav consumera...</span>
                </div>
              ) : modalTab === "metrics" ? (
                (() => {
                  const st = consumerStatusData?.status;
                  const qm = extractQueueMetrics(st);
                  const isConnected = Boolean(
                    st?.connected === true || st?.isConnected === true || st?.status === "Healthy" || st?.healthy === true
                  );
                  const healthVal = qm.health || (isConnected ? "Healthy" : "Odpojen");
                  const statusEntries = st && typeof st === "object" && !Array.isArray(st) ? Object.entries(st) : [];

                  return (
                    <div className="space-y-4">
                      {/* 4 hlavní KPI karty fronty & konektivity (parita s původní Streamlit verzí) */}
                      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                        <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                          <div className="text-[10px] text-slate-500 uppercase font-semibold">Stav konektivity</div>
                          <div className={`text-sm font-bold mt-1 ${isConnected ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"}`}>
                            {isConnected ? "🟢 Připojen" : "🔴 Odpojen"}
                          </div>
                        </div>

                        <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                          <div className="text-[10px] text-slate-500 uppercase font-semibold">Health Status</div>
                          <div className="text-sm font-bold text-slate-800 dark:text-slate-200 mt-1">
                            {healthVal}
                          </div>
                        </div>

                        <div className={`p-3 rounded-lg border ${qm.ready && qm.ready > 0 ? "bg-amber-50/70 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800" : "bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-800"}`}>
                          <div className="text-[10px] text-slate-500 uppercase font-semibold" title="readyMessages / totalMessages">
                            Zprávy ve frontě (Ready)
                          </div>
                          <div className={`text-lg font-extrabold font-mono mt-0.5 ${qm.ready && qm.ready > 0 ? "text-amber-700 dark:text-amber-300" : "text-slate-800 dark:text-slate-100"}`}>
                            {qm.ready !== null ? qm.ready : "-"}
                          </div>
                          {qm.total !== null && qm.total !== qm.ready && (
                            <div className="text-[10px] text-slate-500 font-mono">Celkem (totalMessages): {qm.total}</div>
                          )}
                        </div>

                        <div className={`p-3 rounded-lg border ${(qm.unprocessable && qm.unprocessable > 0) || (qm.unacked && qm.unacked > 0) ? "bg-rose-50/70 dark:bg-rose-950/30 border-rose-300 dark:border-rose-800" : "bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-800"}`}>
                          <div className="text-[10px] text-slate-500 uppercase font-semibold" title="unacknowledgedMessages / unprocessableMessages">
                            Nedoručené / Nezpracovatelné
                          </div>
                          <div className={`text-lg font-extrabold font-mono mt-0.5 ${qm.unprocessable && qm.unprocessable > 0 ? "text-rose-700 dark:text-rose-300" : qm.unacked && qm.unacked > 0 ? "text-amber-700 dark:text-amber-300" : "text-slate-800 dark:text-slate-100"}`}>
                            {qm.unacked ?? 0} / {qm.unprocessable ?? 0}
                          </div>
                          <div className="text-[10px] text-slate-500">unacked / unprocessable</div>
                        </div>
                      </div>

                      {/* Identifikátory consumera */}
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                          <div className="text-[10px] text-slate-500 uppercase font-semibold">Kód consumera</div>
                          <div className="font-mono font-bold text-slate-800 dark:text-slate-200 break-all mt-0.5">
                            {selectedConsumer.code || "-"}
                          </div>
                        </div>
                        <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                          <div className="text-[10px] text-slate-500 uppercase font-semibold">Consumer ID</div>
                          <div className="font-mono text-slate-600 dark:text-slate-400 break-all mt-0.5">
                            {selectedConsumer.id || "-"}
                          </div>
                        </div>
                        <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                          <div className="text-[10px] text-slate-500 uppercase font-semibold">Client ID</div>
                          <div className="font-mono text-teal-600 dark:text-teal-400 break-all mt-0.5">
                            {selectedConsumer.clientId || "-"}
                          </div>
                        </div>
                      </div>

                      {/* Detail spárovaného Data Agenta (včetně customProperties jako MachineName, Version, ...) */}
                      <div className="rounded-lg border border-teal-200/80 dark:border-teal-900/60 bg-teal-50/20 dark:bg-teal-950/15 overflow-hidden">
                        <div className="px-3 py-2 bg-teal-50/80 dark:bg-teal-950/40 border-b border-teal-200/60 dark:border-teal-900/60 flex flex-wrap items-center justify-between gap-2">
                          <span className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                            <Bot className="w-4 h-4 text-teal-600" />
                            <span>Detail Data Agenta (podle kódu konzumera)</span>
                          </span>
                          <div className="flex items-center gap-1.5">
                            {loadingAgentDetail && (
                              <span className="text-[11px] text-teal-600 flex items-center gap-1">
                                <RefreshCw className="w-3 h-3 animate-spin" /> Dohledávám agenta...
                              </span>
                            )}
                            {!loadingAgentDetail && agentDetailData?.agent && (
                              <>
                                {agentDetailData.impersonated && agentDetailData.tenantId && (
                                  <Badge variant="info" className="font-mono text-[10px]">
                                    Tenant: {agentDetailData.tenantId}
                                  </Badge>
                                )}
                                {agentDetailData.agent.deleted || agentDetailData.agent.isDeleted ? (
                                  <Badge variant="error">Smazáno</Badge>
                                ) : agentDetailData.agent.enabled === false ? (
                                  <Badge variant="warning">Zakázáno</Badge>
                                ) : (
                                  <Badge variant="success">Aktivní</Badge>
                                )}
                              </>
                            )}
                          </div>
                        </div>

                        {loadingAgentDetail ? (
                          <div className="p-4 text-slate-400 flex items-center gap-2">
                            <RefreshCw className="w-3.5 h-3.5 animate-spin text-teal-600" />
                            <span>Načítám parametry Data Agenta z API...</span>
                          </div>
                        ) : agentDetailData?.agent ? (() => {
                          const ag = agentDetailData.agent;
                          const customProps = parseAgentCustomProperties(ag.customProperties);
                          const scalarEntries = Object.entries(ag).filter(([k, v]) => {
                            if (k === "customProperties") return false;
                            if (v !== null && typeof v === "object" && !Array.isArray(v)) return false;
                            if (Array.isArray(v) && v.some((x) => x !== null && typeof x === "object")) return false;
                            return true;
                          });
                          const complexEntries = Object.entries(ag).filter(([k, v]) => {
                            if (k === "customProperties") return false;
                            if (v !== null && typeof v === "object" && !Array.isArray(v)) return true;
                            if (Array.isArray(v) && v.some((x) => x !== null && typeof x === "object")) return true;
                            return false;
                          });

                          return (
                            <div className="p-3 space-y-3 bg-white dark:bg-slate-950/40">
                              {/* Vlastní parametry agenta (customProperties: MachineName, Version, AutoRefreshStatusInterval...) */}
                              <div className="rounded-lg border border-teal-200/70 dark:border-teal-900/50 overflow-hidden">
                                <div className="px-3 py-1.5 bg-teal-50/60 dark:bg-teal-950/30 border-b border-teal-200/50 dark:border-teal-900/50 flex items-center justify-between">
                                  <span className="font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                                    <SlidersHorizontal className="w-3.5 h-3.5 text-teal-600" />
                                    <span>Vlastní parametry (customProperties)</span>
                                  </span>
                                  <Badge variant={customProps.length > 0 ? "info" : "neutral"}>
                                    {customProps.length}{" "}
                                    {customProps.length === 1
                                      ? "položka"
                                      : customProps.length >= 2 && customProps.length <= 4
                                      ? "položky"
                                      : "položek"}
                                  </Badge>
                                </div>
                                {customProps.length === 0 ? (
                                  <div className="px-3 py-2 text-slate-400 italic">
                                    Agent nemá definovány žádné customProperties.
                                  </div>
                                ) : (
                                  <table className="w-full text-left border-collapse text-xs">
                                    <thead>
                                      <tr className="border-b border-teal-100 dark:border-teal-950 text-[11px] text-slate-500 bg-slate-50/50 dark:bg-slate-900/40">
                                        <th className="py-1.5 px-3 font-semibold w-2/5">Klíč (Key)</th>
                                        <th className="py-1.5 px-3 font-semibold">Hodnota (Value)</th>
                                        <th className="py-1.5 px-2 w-8"></th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-teal-100/70 dark:divide-teal-950/60">
                                      {customProps.map((cp, idx) => (
                                        <tr key={`${cp.key}-${idx}`} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                                          <td className="py-1.5 px-3 font-mono font-semibold text-teal-800 dark:text-teal-300 align-top break-all">
                                            {cp.key}
                                          </td>
                                          <td className="py-1.5 px-3 font-mono text-slate-800 dark:text-slate-200 align-top whitespace-pre-wrap break-all select-text">
                                            {cp.value !== "" ? cp.value : <span className="text-slate-400 italic">(prázdné)</span>}
                                          </td>
                                          <td className="py-1.5 px-2 text-right align-top">
                                            {cp.value !== "" && (
                                              <button
                                                type="button"
                                                onClick={() => copyToClipboard(cp.value)}
                                                className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5"
                                                title="Kopírovat hodnotu"
                                              >
                                                {copiedText === cp.value ? (
                                                  <Check className="w-3.5 h-3.5 text-emerald-500" />
                                                ) : (
                                                  <Copy className="w-3.5 h-3.5" />
                                                )}
                                              </button>
                                            )}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                )}
                              </div>

                              {/* Standardní parametry agenta */}
                              <div className="rounded-lg border border-slate-200 dark:border-slate-800 overflow-hidden">
                                <table className="w-full text-left border-collapse text-xs">
                                  <thead>
                                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 text-[11px] text-slate-500 font-semibold">
                                      <th className="py-1.5 px-3 w-2/5">Parametr agenta</th>
                                      <th className="py-1.5 px-3">Hodnota</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                                    {scalarEntries.map(([k, v]) => {
                                      const isDateKey = k === "utcCreatedOn" || k === "utcModifiedOn";
                                      const isBool = typeof v === "boolean";
                                      const displayVal = isDateKey && v ? formatDateTime(String(v)) : formatAgentSimpleValue(v);

                                      return (
                                        <tr key={k} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/30">
                                          <td className="py-1.5 px-3 font-semibold text-slate-500 dark:text-slate-400 align-top">
                                            {k}
                                          </td>
                                          <td className="py-1.5 px-3 font-mono text-[11px] text-slate-800 dark:text-slate-200 break-all align-top">
                                            {isBool ? (
                                              <Badge variant={k === "deleted" ? (v ? "error" : "neutral") : v ? "success" : "neutral"}>
                                                {String(v)}
                                              </Badge>
                                            ) : (
                                              <div className="flex items-start justify-between gap-2">
                                                <span className="select-text">{displayVal}</span>
                                                {(k === "id" || k === "code") && v && (
                                                  <button
                                                    type="button"
                                                    onClick={() => copyToClipboard(String(v))}
                                                    className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 shrink-0"
                                                    title={`Kopírovat ${k}`}
                                                  >
                                                    {copiedText === String(v) ? (
                                                      <Check className="w-3.5 h-3.5 text-emerald-500" />
                                                    ) : (
                                                      <Copy className="w-3.5 h-3.5" />
                                                    )}
                                                  </button>
                                                )}
                                              </div>
                                            )}
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>

                              {/* Případné další vnořené objekty agenta */}
                              {complexEntries.length > 0 && (
                                <div className="space-y-2">
                                  {complexEntries.map(([k, v]) => (
                                    <div key={k} className="rounded-lg border border-slate-200 dark:border-slate-800 overflow-hidden">
                                      <div className="px-3 py-1 bg-slate-50 dark:bg-slate-900/60 border-b border-slate-200 dark:border-slate-800 font-semibold text-slate-600 dark:text-slate-300">
                                        {k}
                                      </div>
                                      <pre className="p-2.5 bg-slate-950 text-emerald-400 font-mono text-[11px] max-h-40 overflow-auto whitespace-pre-wrap break-all">
                                        {JSON.stringify(v, null, 2)}
                                      </pre>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })() : (
                          <div className="px-3 py-2.5 text-slate-500 dark:text-slate-400 bg-white dark:bg-slate-950/30">
                            {agentDetailData?.error
                              ? `Nepodařilo se načíst detail agenta: ${agentDetailData.error}`
                              : `Pro kód '${selectedConsumer.code || selectedConsumer.id}' nebyl nalezen odpovídající Data Agent.`}
                          </div>
                        )}
                      </div>

                      {/* Kompletní přehledová tabulka všech vrácených metrik z Message Gateway */}
                      {statusEntries.length > 0 && (
                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 overflow-hidden">
                          <div className="px-3 py-2 bg-slate-50 dark:bg-slate-900/70 border-b border-slate-200 dark:border-slate-800 font-bold text-slate-700 dark:text-slate-200 flex items-center justify-between">
                            <span>Přehled všech vlastností a metrik z Message Gateway</span>
                            <Badge variant="neutral">{statusEntries.length} položek</Badge>
                          </div>
                          <table className="w-full text-left border-collapse text-xs">
                            <thead>
                              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/40 text-[11px] text-slate-500">
                                <th className="py-1.5 px-3 font-semibold w-2/5">Vlastnost / Metrika</th>
                                <th className="py-1.5 px-3 font-semibold">Hodnota</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                              {statusEntries.map(([k, v]) => {
                                const valStr =
                                  v === null || v === undefined
                                    ? "-"
                                    : typeof v === "object"
                                      ? JSON.stringify(v, null, 2)
                                      : String(v);
                                return (
                                  <tr key={k} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/30">
                                    <td className="py-1.5 px-3 font-mono font-semibold text-slate-600 dark:text-slate-400 align-top">
                                      {k}
                                    </td>
                                    <td className="py-1.5 px-3 font-mono text-slate-800 dark:text-slate-200 whitespace-pre-wrap break-all select-text align-top">
                                      {valStr}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}

                      {/* Additional info or errors */}
                      {st?.error && (
                        <div className="p-3 bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 rounded-lg text-rose-700 dark:text-rose-300">
                          <div className="font-bold flex items-center gap-1.5">
                            <XCircle className="w-4 h-4" />
                            <span>Hlášení chyby ze serveru:</span>
                          </div>
                          <p className="mt-1 font-mono text-[11px]">{st.error}</p>
                        </div>
                      )}

                      {/* Summary tip */}
                      <div className="p-3 bg-teal-50 dark:bg-teal-950/20 border border-teal-200 dark:border-teal-900 rounded-lg text-teal-800 dark:text-teal-300 flex items-start gap-2">
                        <HelpCircle className="w-4 h-4 text-teal-600 mt-0.5 flex-shrink-0" />
                        <div>
                          <p className="font-semibold">Informace o gRPC kanálu:</p>
                          <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                            gRPC spojení je drženo oboustranným streamem mezi on-premise agentem a Message Gateway. V případě offline stavu ověřte, zda proces agenta na hostitelském serveru běží a má povolen odchozí port na Message Gateway.
                          </p>
                        </div>
                      </div>
                    </div>
                  );
                })()
              ) : modalTab === "log" ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">
                      Protokol komunikace z Message Gateway:
                    </span>
                    {consumerStatusData?.log && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => copyToClipboard(consumerStatusData.log)}
                        className="h-6 text-[10px] gap-1"
                      >
                        <Copy className="w-3 h-3" />
                        <span>Kopírovat protokol</span>
                      </Button>
                    )}
                  </div>
                  <pre className="p-3 bg-slate-950 text-emerald-400 font-mono text-[11px] rounded-lg overflow-x-auto whitespace-pre-wrap leading-relaxed max-h-[45vh]">
                    {consumerStatusData?.log || "Žádný doplňující protokol není k dispozici."}
                  </pre>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-700 dark:text-slate-300">
                        JSON odpověď ze serveru (Message Gateway):
                      </span>
                      {consumerStatusData?.status && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => copyToClipboard(JSON.stringify(consumerStatusData.status, null, 2))}
                          className="h-6 text-[10px] gap-1"
                        >
                          <Copy className="w-3 h-3" />
                          <span>Kopírovat JSON</span>
                        </Button>
                      )}
                    </div>
                    <pre className="p-3 bg-slate-950 text-cyan-300 font-mono text-[11px] rounded-lg overflow-x-auto whitespace-pre-wrap leading-relaxed max-h-[35vh]">
                      {JSON.stringify(consumerStatusData?.status || selectedConsumer, null, 2)}
                    </pre>
                  </div>

                  {agentDetailData?.agent && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                          <Bot className="w-3.5 h-3.5 text-teal-600" />
                          <span>JSON definice Data Agenta:</span>
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => copyToClipboard(JSON.stringify(agentDetailData.agent, null, 2))}
                          className="h-6 text-[10px] gap-1"
                        >
                          <Copy className="w-3 h-3" />
                          <span>Kopírovat JSON agenta</span>
                        </Button>
                      </div>
                      <pre className="p-3 bg-slate-950 text-emerald-400 font-mono text-[11px] rounded-lg overflow-x-auto whitespace-pre-wrap leading-relaxed max-h-[35vh]">
                        {JSON.stringify(agentDetailData.agent, null, 2)}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}

      {/* Admin-Only Monitor Configuration Modal */}
      {isMonitorAdmin && (
        <Dialog open={monitorConfigOpen} onOpenChange={setMonitorConfigOpen}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-base">
                <Settings className="w-4 h-4 text-indigo-600" />
                <span>Nastavení gRPC monitoru &amp; e-mailů</span>
              </DialogTitle>
              <DialogDescription className="text-xs">
                Viditelné a upravitelné pouze pro účet <code>martin.macko@assecosol.com</code>. Změny se ihned uloží do
                stavového souboru bez nutnosti restartovat kontejner.
              </DialogDescription>
            </DialogHeader>

            <form onSubmit={handleSaveMonitorConfig} className="space-y-4 mt-1">
              {cfgError && (
                <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                  {cfgError}
                </div>
              )}

              {/* Recipients */}
              <div className="space-y-2">
                <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">
                  Příjemci souhrnného reportu ({cfgRecipients.length})
                </label>
                <div className="flex flex-wrap gap-1.5 p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900/50 min-h-[42px]">
                  {cfgRecipients.length === 0 ? (
                    <span className="text-xs text-slate-400">Žádní příjemci nejsou vybráni</span>
                  ) : (
                    cfgRecipients.map((email) => (
                      <span
                        key={email}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-mono bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800"
                      >
                        <span>{email}</span>
                        <button
                          type="button"
                          onClick={() => setCfgRecipients(cfgRecipients.filter((r) => r !== email))}
                          className="text-indigo-400 hover:text-red-600 dark:hover:text-red-400"
                          title={`Odebrat ${email}`}
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))
                  )}
                </div>
                <div className="flex gap-2">
                  <Input
                    type="email"
                    placeholder="Přidat e-mailovou adresu..."
                    value={cfgNewEmail}
                    onChange={(e) => setCfgNewEmail(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddRecipient();
                      }
                    }}
                    className="h-8 text-xs font-mono"
                  />
                  <Button type="button" variant="outline" size="sm" onClick={handleAddRecipient} className="h-8 text-xs gap-1">
                    <Plus className="w-3.5 h-3.5" />
                    <span>Přidat</span>
                  </Button>
                </div>
              </div>

              {/* Threshold & Interval */}
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">
                    Práh zpráv (totalMessages &gt;)
                  </label>
                  <Input
                    type="number"
                    min={0}
                    value={cfgThreshold}
                    onChange={(e) => setCfgThreshold(Math.max(0, Number(e.target.value) || 0))}
                    className="h-8 text-xs font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">
                    Interval kontroly (minuty)
                  </label>
                  <Input
                    type="number"
                    min={1}
                    value={cfgInterval}
                    onChange={(e) => setCfgInterval(Math.max(1, Number(e.target.value) || 1))}
                    className="h-8 text-xs font-mono"
                  />
                </div>
              </div>

              {/* Enable / Disable Auto Worker */}
              <div className="flex items-center justify-between p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900/50">
                <div>
                  <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Automatický worker na pozadí
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Pravidelná kontrola každých {cfgInterval} min a odesílání e-mailů přes {monitorStatus?.smtp_host || "SMTP"}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={cfgEnabled}
                  onClick={() => setCfgEnabled(!cfgEnabled)}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                    cfgEnabled ? "bg-emerald-600" : "bg-slate-300 dark:bg-slate-600"
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                      cfgEnabled ? "translate-x-4" : "translate-x-0"
                    }`}
                  />
                </button>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <Button type="button" variant="outline" size="sm" onClick={() => setMonitorConfigOpen(false)} className="h-8 text-xs">
                  Zrušit
                </Button>
                <Button type="submit" size="sm" disabled={savingConfig} className="h-8 text-xs bg-indigo-600 hover:bg-indigo-700 text-white">
                  {savingConfig ? "Ukládám..." : "Uložit nastavení"}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
};
