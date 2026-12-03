import React, { useState } from "react";
import { Header } from "./components/Header";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "./components/ui/tabs";
import { TabLogs } from "./components/tabs/TabLogs";
import { TabInputQueue } from "./components/tabs/TabInputQueue";
import { TabOutputQueue } from "./components/tabs/TabOutputQueue";
import { TabDataSources } from "./components/tabs/TabDataSources";
import { TabDataAgents } from "./components/tabs/TabDataAgents";
import { TabGrpcConsumers } from "./components/tabs/TabGrpcConsumers";
import { TabWebhooks } from "./components/tabs/TabWebhooks";
import { TabTenantStats } from "./components/tabs/TabTenantStats";
import { useAuth } from "./context/AuthContext";
import { LogIn, AlertTriangle, RefreshCw, Key } from "lucide-react";
import { Button } from "./components/ui/button";

export const App: React.FC = () => {
  const {
    isLoggedIn,
    expiration,
    sessionExpired,
    refreshError,
    canAutoRefresh,
    isRefreshingToken,
    refreshSession,
    setAuthModalOpen,
  } = useAuth();
  const [activeTab, setActiveTab] = useState("logs");
  const [outputQueueParams, setOutputQueueParams] = useState<{
    operation_id?: string;
    result_id?: string;
    model_id?: string;
    client_id?: string;
    consumer_source_id?: string;
    publisher_source_id?: string;
    timestamp?: number;
  }>({});
  const [inputQueueParams, setInputQueueParams] = useState<{
    operation_id?: string;
    source_id?: string;
    version?: string;
  }>({});
  const [dataSourcesParam, setDataSourcesParam] = useState<string>("");
  const [logsOperationId, setLogsOperationId] = useState<string>("");

  const handleNavigateToLogs = (operationId: string) => {
    sessionStorage.setItem("ava_logs_op_id", operationId);
    setLogsOperationId(operationId);
    setActiveTab("logs");
  };

  const handleNavigateToOutputQueue = (filters: {
    operation_id?: string;
    result_id?: string;
    model_id?: string;
    client_id?: string;
    consumer_source_id?: string;
    publisher_source_id?: string;
  }) => {
    setOutputQueueParams({ ...filters, timestamp: Date.now() });
    setActiveTab("output_queue");
  };

  const handleNavigateToInputQueue = (filters: {
    operation_id?: string;
    source_id?: string;
    version?: string;
  }) => {
    setInputQueueParams(filters);
    setActiveTab("input_queue");
  };

  const handleNavigateToDataSources = (sourceId: string) => {
    setDataSourcesParam(sourceId);
    setActiveTab("data_sources");
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex flex-col font-sans transition-colors duration-200">
      <Header />

      <main className="flex-grow max-w-[1720px] w-full mx-auto p-3 sm:p-4 md:p-6 space-y-4">
        {!isLoggedIn ? (
          <div className="py-20 text-center space-y-4 max-w-md mx-auto">
            <div className="w-16 h-16 rounded-2xl bg-teal-100 dark:bg-teal-950 text-teal-700 dark:text-teal-400 flex items-center justify-center mx-auto text-3xl shadow-inner">
              🔒
            </div>
            <h2 className="text-xl font-bold text-slate-800 dark:text-slate-100">
              Aplikace není připojena k platformě
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Pro zobrazení provozních logů, front zpráv a monitoringu agentů se prosím přihlaste svými údaji nebo zadejte platný Bearer Token v nastavení.
            </p>
            <Button
              variant="primary"
              size="sm"
              onClick={() => setAuthModalOpen(true)}
              className="gap-1.5"
            >
              <LogIn className="w-4 h-4" />
              <span>Přihlásit se</span>
            </Button>
          </div>
        ) : (
          <>
            {(sessionExpired || expiration?.is_expired || refreshError) && (
              <div
                className={`p-3 rounded-xl border flex flex-wrap items-center justify-between gap-3 text-xs shadow-sm ${
                  sessionExpired || expiration?.is_expired
                    ? "bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-800 text-rose-900 dark:text-rose-200"
                    : "bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200"
                }`}
              >
                <div className="flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                  <div className="space-y-0.5">
                    <div className="font-bold">
                      {sessionExpired || expiration?.is_expired
                        ? "Platnost přihlašovacího tokenu vypršela"
                        : "Nepodařilo se automaticky obnovit přístupový token"}
                    </div>
                    <div className="opacity-90">
                      {refreshError ||
                        (canAutoRefresh
                          ? "Zkus obnovit token jedním kliknutím, případně se znovu přihlas v Nastavení."
                          : "Jsi přihlášen přímým Bearer (SSO) tokenem, který nelze automaticky obnovit. Vlož prosím nový token v Nastavení.")}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {canAutoRefresh && (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={isRefreshingToken}
                      onClick={() => refreshSession(true)}
                      className="h-7 text-xs gap-1.5"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingToken ? "animate-spin" : ""}`} />
                      <span>{isRefreshingToken ? "Obnovuji..." : "Obnovit token"}</span>
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setAuthModalOpen(true)}
                    className="h-7 text-xs gap-1.5 bg-white dark:bg-slate-900"
                  >
                    <Key className="w-3.5 h-3.5" />
                    <span>Otevřít přihlášení</span>
                  </Button>
                </div>
              </div>
            )}

            <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
            {/* 7 Tabs Bar */}
            <TabsList className="w-full bg-slate-200/60 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-1 rounded-xl flex flex-wrap h-auto gap-1">
              <TabsTrigger value="logs" className="gap-1.5 py-2 px-3">
                <span>📊</span>
                <span>Provozní logy</span>
              </TabsTrigger>

              <TabsTrigger value="input_queue" className="gap-1.5 py-2 px-3">
                <span>📥</span>
                <span>Vstupní fronta</span>
              </TabsTrigger>

              <TabsTrigger value="output_queue" className="gap-1.5 py-2 px-3">
                <span>📤</span>
                <span>Výstupní fronta</span>
              </TabsTrigger>

              <TabsTrigger value="data_sources" className="gap-1.5 py-2 px-3">
                <span>🔌</span>
                <span>Data Sources</span>
              </TabsTrigger>

              <TabsTrigger value="data_agents" className="gap-1.5 py-2 px-3">
                <span>🤖</span>
                <span>Data Agenti</span>
              </TabsTrigger>

              <TabsTrigger value="grpc_consumers" className="gap-1.5 py-2 px-3">
                <span>📡</span>
                <span>gRPC Konzumenti</span>
              </TabsTrigger>

              <TabsTrigger value="webhooks" className="gap-1.5 py-2 px-3">
                <span>🔔</span>
                <span>Webhooky</span>
              </TabsTrigger>

              <TabsTrigger value="tenant_stats" className="gap-1.5 py-2 px-3">
                <span>🏢</span>
                <span>Statistika tenantů</span>
              </TabsTrigger>
            </TabsList>

            {/* Tab Contents */}
            <TabsContent value="logs" className="mt-4">
              <TabLogs
                initialOperationId={logsOperationId}
                onNavigateToOutputQueue={handleNavigateToOutputQueue}
                onNavigateToInputQueue={handleNavigateToInputQueue}
                onNavigateToDataSources={handleNavigateToDataSources}
              />
            </TabsContent>

            <TabsContent value="input_queue" className="mt-4">
              <TabInputQueue
                initialFilters={inputQueueParams}
                onNavigateToOutputQueue={handleNavigateToOutputQueue}
                onNavigateToLogs={handleNavigateToLogs}
              />
            </TabsContent>

            <TabsContent value="output_queue" className="mt-4">
              <TabOutputQueue
                initialFilters={outputQueueParams}
                onNavigateToLogs={handleNavigateToLogs}
              />
            </TabsContent>

            <TabsContent value="data_sources" className="mt-4">
              <TabDataSources initialSourceId={dataSourcesParam} />
            </TabsContent>

            <TabsContent value="data_agents" className="mt-4">
              <TabDataAgents />
            </TabsContent>

            <TabsContent value="grpc_consumers" className="mt-4">
              <TabGrpcConsumers />
            </TabsContent>

            <TabsContent value="webhooks" className="mt-4">
              <TabWebhooks />
            </TabsContent>

            <TabsContent value="tenant_stats" className="mt-4">
              <TabTenantStats />
            </TabsContent>
            </Tabs>
          </>
        )}
      </main>
    </div>
  );
};
