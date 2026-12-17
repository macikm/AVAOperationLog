import React, { useState, useEffect, useMemo } from "react";
import {
  Search,
  RefreshCw,
  Eye,
  Bot,
  Copy,
  Check,
  FileJson,
  SlidersHorizontal,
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

interface ParsedCustomProperty {
  key: string;
  value: string;
  raw?: any;
}

function parseCustomProperties(raw: any): ParsedCustomProperty[] {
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
          return { key: String(k), value: valStr, raw: item };
        }
        return { key: `#${idx + 1}`, value: JSON.stringify(item, null, 2), raw: item };
      }
      return { key: `#${idx + 1}`, value: String(item ?? "") };
    });
  }
  if (typeof data === "object") {
    return Object.entries(data).map(([k, v]) => ({
      key: k,
      value: v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v, null, 2) : String(v),
      raw: v,
    }));
  }
  return [];
}

function formatSimpleValue(val: any): string {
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

export const TabDataAgents: React.FC = () => {
  const { activeEnv, activeToken, activeTenantId, isLoggedIn } = useAuth();

  const [loading, setLoading] = useState(false);
  const [agents, setAgents] = useState<any[]>([]);
  const [search, setSearch] = useState("");
  const [selectedAgent, setSelectedAgent] = useState<any | null>(null);
  const [detailTab, setDetailTab] = useState<"props" | "json">("props");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyToClipboard = (text: string, keyId: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(keyId);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const fetchAgents = async () => {
    if (!activeToken || !isLoggedIn) return;
    setLoading(true);
    try {
      const res = await ApiClient.getDataAgents(activeEnv, activeToken, activeTenantId, { fetch_all: "true" });
      setAgents(res.items || []);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isLoggedIn) {
      fetchAgents();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeEnv, activeTenantId, isLoggedIn]);

  const filteredAgents = useMemo(() => {
    const q = search.toLowerCase().trim();
    if (!q) return agents;
    return agents.filter((a) => {
      const cpMatch = parseCustomProperties(a.customProperties).some(
        (cp) => cp.key.toLowerCase().includes(q) || cp.value.toLowerCase().includes(q)
      );
      return (
        a.code?.toLowerCase().includes(q) ||
        a.id?.toLowerCase().includes(q) ||
        a.customCode?.toLowerCase().includes(q) ||
        a.description?.toLowerCase().includes(q) ||
        cpMatch
      );
    });
  }, [agents, search]);

  const agentSortAccessors = useMemo(
    () => ({
      code: (a: any) => a.code || a.id || "",
      customCode: (a: any) => a.customCode || "",
      id: (a: any) => a.id || "",
      providerCodes: (a: any) => (Array.isArray(a.providerCodes) ? a.providerCodes.join(", ") : String(a.providerCodes || "")),
      status: (a: any) => (a.isDeleted || a.deleted ? "Smazáno" : "Aktivní"),
    }),
    []
  );

  const {
    sortedItems: sortedAgents,
    sortConfig: agentSortConfig,
    requestSort: requestAgentSort,
  } = useTableSort(filteredAgents, agentSortAccessors);

  return (
    <div className="space-y-4">
      {/* SEZNAM DATA AGENTŮ */}
      <Card className="border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
        <div className="p-3 border-b border-slate-100 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/70 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-base">🤖</span>
            <span className="text-xs font-bold text-slate-800 dark:text-slate-200 uppercase tracking-wider">
              Seznam Data Agentů (DataAgents)
            </span>
            <Badge variant="info">{filteredAgents.length} z {agents.length}</Badge>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative w-64">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <Input
                placeholder="Hledat kód, CustomCode, ID..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-8 h-8 text-xs bg-white dark:bg-slate-900"
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={fetchAgents}
              disabled={loading}
              className="gap-1 h-8 text-xs"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>Obnovit</span>
            </Button>
          </div>
        </div>

        {/* Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 text-slate-500 font-semibold">
                <SortableTh sortKey="code" sortConfig={agentSortConfig} onSort={requestAgentSort} className="py-2.5 px-3">Kód Agenta (Code)</SortableTh>
                <SortableTh sortKey="customCode" sortConfig={agentSortConfig} onSort={requestAgentSort} className="py-2.5 px-3">Custom Code</SortableTh>
                <SortableTh sortKey="id" sortConfig={agentSortConfig} onSort={requestAgentSort} className="py-2.5 px-3">Agent ID</SortableTh>
                <SortableTh sortKey="providerCodes" sortConfig={agentSortConfig} onSort={requestAgentSort} className="py-2.5 px-3">Provider Codes</SortableTh>
                <SortableTh sortKey="status" sortConfig={agentSortConfig} onSort={requestAgentSort} className="py-2.5 px-3">Stav</SortableTh>
                <th className="py-2.5 px-3 text-right">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {sortedAgents.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-slate-400">
                    {loading ? "Načítám Data Agenty..." : "Žádní Data Agenti nenalezeni."}
                  </td>
                </tr>
              ) : (
                sortedAgents.map((ag) => {
                  const isDeleted = ag.isDeleted || ag.deleted;
                  const providers = Array.isArray(ag.providerCodes)
                    ? ag.providerCodes.join(", ")
                    : String(ag.providerCodes || "-");

                  return (
                    <tr key={ag.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <td className="py-2.5 px-3 font-semibold text-slate-900 dark:text-slate-100">
                        {ag.code || ag.id}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-teal-600 dark:text-teal-400">
                        {ag.customCode || "-"}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-500">
                        {ag.id}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">
                        {providers}
                      </td>
                      <td className="py-2.5 px-3">
                        {isDeleted ? (
                          <Badge variant="error">Smazáno</Badge>
                        ) : (
                          <Badge variant="success">Aktivní</Badge>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs gap-1"
                          onClick={() => {
                            setSelectedAgent(ag);
                            setDetailTab("props");
                          }}
                        >
                          <Eye className="w-3 h-3" />
                          <span>Detail</span>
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

      {/* Agent Detail Dialog */}
      {selectedAgent && (() => {
        const customProps = parseCustomProperties(selectedAgent.customProperties);
        const scalarEntries = Object.entries(selectedAgent).filter(([k, v]) => {
          if (k === "customProperties") return false;
          if (v !== null && typeof v === "object" && !Array.isArray(v)) return false;
          if (Array.isArray(v) && v.some((x) => x !== null && typeof x === "object")) return false;
          return true;
        });
        const complexEntries = Object.entries(selectedAgent).filter(([k, v]) => {
          if (k === "customProperties") return false;
          if (v !== null && typeof v === "object" && !Array.isArray(v)) return true;
          if (Array.isArray(v) && v.some((x) => x !== null && typeof x === "object")) return true;
          return false;
        });

        return (
          <Dialog open={Boolean(selectedAgent)} onOpenChange={(o) => !o && setSelectedAgent(null)}>
            <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2 break-all pr-6">
                  <Bot className="w-5 h-5 text-teal-600 shrink-0" />
                  <span>{selectedAgent.code || selectedAgent.id}</span>
                </DialogTitle>
                <DialogDescription>Kompletní parametry Data Agenta včetně vlastních vlastností</DialogDescription>
              </DialogHeader>

              {/* View toggle tabs */}
              <div className="flex items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-2">
                <div className="flex items-center gap-1.5">
                  <Button
                    variant={detailTab === "props" ? "default" : "outline"}
                    size="sm"
                    className="h-7 text-xs gap-1.5"
                    onClick={() => setDetailTab("props")}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>Přehled parametrů</span>
                  </Button>
                  <Button
                    variant={detailTab === "json" ? "default" : "outline"}
                    size="sm"
                    className="h-7 text-xs gap-1.5"
                    onClick={() => setDetailTab("json")}
                  >
                    <FileJson className="w-3.5 h-3.5" />
                    <span>Kompletní JSON</span>
                  </Button>
                </div>

                {detailTab === "json" && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs gap-1"
                    onClick={() => copyToClipboard(JSON.stringify(selectedAgent, null, 2), "full-json")}
                  >
                    {copiedKey === "full-json" ? (
                      <Check className="w-3.5 h-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedKey === "full-json" ? "Zkopírováno" : "Kopírovat JSON"}</span>
                  </Button>
                )}
              </div>

              {detailTab === "props" ? (
                <div className="space-y-4 py-1 text-xs">
                  {/* Custom Properties section - highlighted */}
                  <div className="rounded-lg border border-teal-200/80 dark:border-teal-900/60 bg-teal-50/30 dark:bg-teal-950/20 overflow-hidden">
                    <div className="px-3 py-2 bg-teal-50/80 dark:bg-teal-950/40 border-b border-teal-200/60 dark:border-teal-900/60 flex items-center justify-between">
                      <span className="font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                        <SlidersHorizontal className="w-3.5 h-3.5 text-teal-600" />
                        <span>Vlastní parametry (customProperties)</span>
                      </span>
                      <Badge variant={customProps.length > 0 ? "info" : "neutral"}>
                        {customProps.length} {customProps.length === 1 ? "položka" : customProps.length >= 2 && customProps.length <= 4 ? "položky" : "položek"}
                      </Badge>
                    </div>

                    {customProps.length === 0 ? (
                      <div className="px-3 py-3 text-slate-400 italic">
                        Tento agent nemá definovány žádné customProperties.
                      </div>
                    ) : (
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-teal-200/50 dark:border-teal-900/50 text-[11px] text-slate-500 dark:text-slate-400 bg-white/60 dark:bg-slate-900/40">
                            <th className="py-1.5 px-3 font-semibold w-2/5">Klíč (Key)</th>
                            <th className="py-1.5 px-3 font-semibold">Hodnota (Value)</th>
                            <th className="py-1.5 px-2 w-8"></th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-teal-100 dark:divide-teal-950/60 bg-white dark:bg-slate-950/40">
                          {customProps.map((cp, idx) => {
                            const copyId = `cp-${idx}`;
                            return (
                              <tr key={`${cp.key}-${idx}`} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                                <td className="py-2 px-3 font-mono font-semibold text-teal-800 dark:text-teal-300 align-top break-all">
                                  {cp.key}
                                </td>
                                <td className="py-2 px-3 font-mono text-slate-800 dark:text-slate-200 align-top whitespace-pre-wrap break-all select-text">
                                  {cp.value !== "" ? cp.value : <span className="text-slate-400 italic">(prázdné)</span>}
                                </td>
                                <td className="py-2 px-2 text-right align-top">
                                  {cp.value !== "" && (
                                    <button
                                      type="button"
                                      onClick={() => copyToClipboard(cp.value, copyId)}
                                      className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5"
                                      title="Kopírovat hodnotu"
                                    >
                                      {copiedKey === copyId ? (
                                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                                      ) : (
                                        <Copy className="w-3.5 h-3.5" />
                                      )}
                                    </button>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>

                  {/* Standard properties table */}
                  <div className="rounded-lg border border-slate-200 dark:border-slate-800 overflow-hidden">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 text-[11px] text-slate-500 font-semibold">
                          <th className="py-2 px-3 w-1/3">Parametr</th>
                          <th className="py-2 px-3">Hodnota</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                        {scalarEntries.map(([k, v]) => {
                          const isDateKey = k === "utcCreatedOn" || k === "utcModifiedOn";
                          const isBool = typeof v === "boolean";
                          const displayVal = isDateKey && v ? formatDateTime(String(v)) : formatSimpleValue(v);

                          return (
                            <tr key={k} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/30">
                              <td className="py-2 px-3 font-semibold text-slate-500 dark:text-slate-400 align-top">
                                {k}
                              </td>
                              <td className="py-2 px-3 font-mono text-[11px] text-slate-800 dark:text-slate-200 break-all align-top">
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
                                        onClick={() => copyToClipboard(String(v), `prop-${k}`)}
                                        className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 shrink-0"
                                        title={`Kopírovat ${k}`}
                                      >
                                        {copiedKey === `prop-${k}` ? (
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

                  {/* Any other nested objects / arrays of objects */}
                  {complexEntries.length > 0 && (
                    <div className="space-y-2">
                      {complexEntries.map(([k, v]) => (
                        <div key={k} className="rounded-lg border border-slate-200 dark:border-slate-800 overflow-hidden">
                          <div className="px-3 py-1.5 bg-slate-50 dark:bg-slate-900/60 border-b border-slate-200 dark:border-slate-800 font-semibold text-slate-600 dark:text-slate-300">
                            {k}
                          </div>
                          <pre className="p-3 bg-slate-950 text-emerald-400 font-mono text-[11px] max-h-48 overflow-auto whitespace-pre-wrap break-all">
                            {JSON.stringify(v, null, 2)}
                          </pre>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <pre className="p-3 bg-slate-950 text-emerald-400 font-mono text-xs rounded-lg max-h-[60vh] overflow-auto whitespace-pre-wrap break-all">
                  {JSON.stringify(selectedAgent, null, 2)}
                </pre>
              )}
            </DialogContent>
          </Dialog>
        );
      })()}
    </div>
  );
};
