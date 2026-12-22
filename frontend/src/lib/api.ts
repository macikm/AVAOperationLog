export interface AuthCredentials {
  environment: string;
  username: string;
  password: string;
  tenant_id?: string;
  client_id?: string;
  scope?: string;
}

export interface UserClaims {
  sub?: string;
  unique_name?: string;
  email?: string;
  role?: string | string[];
  roles?: string | string[];
  tid?: string;
  client_id?: string;
  exp?: number;
  [key: string]: any;
}

export interface ExpirationInfo {
  exp_timestamp?: number;
  remaining_seconds: number;
  is_expired: boolean;
  is_expiring: boolean;
  formatted: string;
}

export interface TenantItem {
  id: string;
  name: string;
  ownerOrgCode?: string;
  orgs?: string[];
}

export class UnauthorizedError extends Error {
  status = 401;
  constructor(message = "Platnost přístupového tokenu vypršela (HTTP 401). Obnovte token nebo se znovu přihlaste.") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

type UnauthorizedHandler = () => Promise<string | null>;
type TokenProvider = () => string | null;

export class ApiClient {
  private static unauthorizedHandler: UnauthorizedHandler | null = null;
  private static tokenProvider: TokenProvider | null = null;

  static setUnauthorizedHandler(handler: UnauthorizedHandler | null) {
    this.unauthorizedHandler = handler;
  }

  static setTokenProvider(provider: TokenProvider | null) {
    this.tokenProvider = provider;
  }

  private static getHeaders(token?: string, tenantId?: string): HeadersInit {
    const headers: HeadersInit = {
      "Content-Type": "application/json",
      "Accept": "application/json",
    };
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    if (tenantId) {
      headers["X-Tenant"] = tenantId;
    }
    return headers;
  }

  private static async parseErrorDetail(res: Response, fallback: string): Promise<string> {
    try {
      const data = await res.json();
      if (data && typeof data === "object" && data.detail) {
        return String(data.detail);
      }
    } catch {
      // Ignore non-JSON body
    }
    return fallback;
  }

  private static async fetchWithAuthRetry(
    url: string,
    opts: {
      method?: string;
      token?: string;
      tenantId?: string;
      body?: string;
      allowRetry?: boolean;
      useExplicitToken?: boolean;
    },
    fallbackError: string,
    responseType: "json" | "text" = "json"
  ): Promise<any> {
    const method = opts.method || "GET";
    const allowRetry = opts.allowRetry !== false;
    // Prefer the latest active token from AuthContext so long-running loops (e.g. batch verify)
    // seamlessly pick up silently refreshed tokens without resetting UI tabs
    const effectiveToken =
      (!opts.useExplicitToken && this.tokenProvider ? this.tokenProvider() : null) || opts.token;

    let res = await fetch(url, {
      method,
      headers: this.getHeaders(effectiveToken, opts.tenantId),
      body: opts.body,
    });

    if (res.status === 401 && allowRetry && this.unauthorizedHandler) {
      const refreshedToken = await this.unauthorizedHandler();
      if (refreshedToken) {
        res = await fetch(url, {
          method,
          headers: this.getHeaders(refreshedToken, opts.tenantId),
          body: opts.body,
        });
      }
    }

    if (res.status === 401) {
      const detail = await this.parseErrorDetail(
        res,
        "Platnost přístupového tokenu vypršela (HTTP 401). Obnovte token nebo se znovu přihlaste."
      );
      throw new UnauthorizedError(detail);
    }

    if (!res.ok) {
      const detail = await this.parseErrorDetail(res, fallbackError);
      throw new Error(detail);
    }

    return responseType === "text" ? res.text() : res.json();
  }

  static async getEnvironments() {
    const res = await fetch("/api/config/environments");
    if (!res.ok) throw new Error("Chyba při načítání prostředí");
    return res.json();
  }

  static async login(creds: AuthCredentials) {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(creds),
    });
    if (!res.ok) {
      const detail = await this.parseErrorDetail(res, "Přihlášení selhalo");
      throw new Error(detail);
    }
    return res.json();
  }

  static async impersonate(env: string, masterToken: string, targetTenantId: string, targetOrgCode?: string) {
    const res = await fetch("/api/auth/impersonate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${masterToken}`,
      },
      body: JSON.stringify({
        environment: env,
        target_tenant_id: targetTenantId,
        target_org_code: targetOrgCode,
      }),
    });
    if (res.status === 401) {
      const detail = await this.parseErrorDetail(res, "Platnost Master tokenu vypršela (HTTP 401).");
      throw new UnauthorizedError(detail);
    }
    if (!res.ok) {
      const detail = await this.parseErrorDetail(res, "Impersonace selhala");
      throw new Error(detail);
    }
    return res.json();
  }

  static async getTenants(env: string, token: string, tenantId: string): Promise<TenantItem[]> {
    const data = await this.fetchWithAuthRetry(
      `/api/tenants?env=${encodeURIComponent(env)}`,
      { token, tenantId, useExplicitToken: true, allowRetry: false },
      "Nepodařilo se načíst seznam tenantů"
    );
    return data.items || [];
  }

  // --- LOGS ---
  static async getLogs(env: string, token: string, tenantId: string, params: Record<string, any>) {
    const query = new URLSearchParams({ env });
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") {
        query.append(k, String(v));
      }
    }
    return this.fetchWithAuthRetry(
      `/api/logs?${query.toString()}`,
      { token, tenantId },
      "Načtení provozních logů selhalo"
    );
  }

  static async getOperationCounts(env: string, token: string, tenantId: string, operationIds: string[]) {
    return this.fetchWithAuthRetry(
      "/api/logs/operation-counts",
      {
        method: "POST",
        token,
        tenantId,
        body: JSON.stringify({ env, operation_ids: operationIds }),
      },
      "Načtení celkových počtů událostí selhalo"
    );
  }

  // --- INPUT QUEUE ---
  static async getInputQueue(env: string, token: string, tenantId: string, params: Record<string, any>) {
    const query = new URLSearchParams({ env });
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") {
        query.append(k, String(v));
      }
    }
    return this.fetchWithAuthRetry(
      `/api/input-queue?${query.toString()}`,
      { token, tenantId },
      "Načtení vstupní fronty selhalo"
    );
  }

  // --- OUTPUT QUEUE ---
  static async getOutputQueue(env: string, token: string, tenantId: string, params: Record<string, any>) {
    const query = new URLSearchParams({ env });
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") {
        query.append(k, String(v));
      }
    }
    return this.fetchWithAuthRetry(
      `/api/output-queue?${query.toString()}`,
      { token, tenantId },
      "Načtení výstupní fronty selhalo"
    );
  }

  static async getRecordPayload(env: string, token: string, tenantId: string, params: Record<string, any>) {
    const query = new URLSearchParams({ env });
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") {
        query.append(k, String(v));
      }
    }
    return this.fetchWithAuthRetry(
      `/api/output-queue/payload?${query.toString()}`,
      { token, tenantId },
      "Načtení těla datového záznamu selhalo"
    );
  }

  // --- DATA SOURCES ---
  static async getDataSources(env: string, token: string, tenantId: string, params: Record<string, any> = {}) {
    const query = new URLSearchParams({ env, ...params });
    return this.fetchWithAuthRetry(
      `/api/data-sources?${query.toString()}`,
      { token, tenantId },
      "Načtení Data Sources selhalo"
    );
  }

  static async getDatasourceInfo(env: string, token: string, tenantId: string, sourceId: string) {
    return this.fetchWithAuthRetry(
      `/api/data-sources/${encodeURIComponent(sourceId)}/info?env=${encodeURIComponent(env)}`,
      { token, tenantId },
      "Načtení detailu Data Source selhalo"
    );
  }

  static async getTransformations(env: string, token: string, tenantId: string, sourceId: string, params: Record<string, any> = {}) {
    const query = new URLSearchParams({ env, ...params });
    return this.fetchWithAuthRetry(
      `/api/data-sources/${encodeURIComponent(sourceId)}/transformations?${query.toString()}`,
      { token, tenantId },
      "Načtení transformací selhalo"
    );
  }

  // --- DATA AGENTS ---
  static async getDataAgents(env: string, token: string, tenantId: string, params: Record<string, any> = {}) {
    const query = new URLSearchParams({ env, ...params });
    return this.fetchWithAuthRetry(
      `/api/data-agents?${query.toString()}`,
      { token, tenantId },
      "Načtení Data Agentů selhalo"
    );
  }

  static async getDataAgentByCode(env: string, token: string, tenantId: string, code: string, clientId?: string) {
    const query = new URLSearchParams({ env, code });
    if (clientId) query.append("client_id", clientId);
    return this.fetchWithAuthRetry(
      `/api/data-agents/by-code?${query.toString()}`,
      { token, tenantId },
      "Vyhledání detailu Data Agenta selhalo"
    );
  }

  static async getAgentConsumers(env: string, token: string, tenantId: string) {
    return this.fetchWithAuthRetry(
      `/api/data-agents/consumers?env=${encodeURIComponent(env)}`,
      { token, tenantId },
      "Načtení stavu consumerů agentů selhalo"
    );
  }

  // --- gRPC CONSUMERS (MESSAGE GATEWAY) ---
  static async getGrpcConsumers(env: string, token: string, tenantId: string) {
    return this.fetchWithAuthRetry(
      `/api/grpc-consumers?env=${encodeURIComponent(env)}`,
      { token, tenantId },
      "Načtení gRPC consumerů selhalo"
    );
  }

  static async getGrpcConsumerStatus(env: string, token: string, tenantId: string, code?: string, id?: string) {
    const query = new URLSearchParams({ env });
    if (code) query.append("code", code);
    if (id) query.append("consumer_id", id);
    return this.fetchWithAuthRetry(
      `/api/grpc-consumers/status?${query.toString()}`,
      { token, tenantId },
      "Načtení stavu gRPC consumera selhalo"
    );
  }

  static async verifyGrpcConsumersBatch(
    env: string,
    token: string,
    tenantId: string,
    items: Array<{ code?: string; id?: string }>
  ) {
    return this.fetchWithAuthRetry(
      "/api/grpc-consumers/verify-batch",
      {
        method: "POST",
        token,
        tenantId,
        body: JSON.stringify({ env, items }),
      },
      "Hromadné ověření stavu gRPC consumerů selhalo"
    );
  }

  static async getGrpcMonitorStatus(token: string) {
    return this.fetchWithAuthRetry(
      "/api/grpc-monitor/status",
      { token },
      "Načtení stavu gRPC monitoru selhalo"
    );
  }

  static async updateGrpcMonitorConfig(
    token: string,
    config: {
      recipients?: string[];
      threshold?: number;
      interval_minutes?: number;
      enabled?: boolean;
    }
  ) {
    return this.fetchWithAuthRetry(
      "/api/grpc-monitor/config",
      {
        method: "PUT",
        token,
        body: JSON.stringify(config),
      },
      "Uložení konfigurace gRPC monitoru selhalo"
    );
  }

  static async runGrpcMonitorNow(env: string, token: string, tenantId: string, sendEmail = true) {
    return this.fetchWithAuthRetry(
      "/api/grpc-monitor/run",
      {
        method: "POST",
        token,
        tenantId,
        body: JSON.stringify({ env, send_email: sendEmail }),
      },
      "Spuštění gRPC monitoru selhalo"
    );
  }

  // --- WEBHOOKS ---
  static async getWebhooks(env: string, token: string, tenantId: string) {
    return this.fetchWithAuthRetry(
      `/api/webhooks?env=${encodeURIComponent(env)}&fetch_statuses=true`,
      { token, tenantId },
      "Načtení webhooků selhalo"
    );
  }

  static async getWebhookDetail(env: string, token: string, tenantId: string, code?: string, id?: string) {
    const query = new URLSearchParams({ env });
    if (code) query.append("code", code);
    if (id) query.append("consumer_id", id);
    return this.fetchWithAuthRetry(
      `/api/webhooks/detail?${query.toString()}`,
      { token, tenantId },
      "Načtení detailu webhooku selhalo"
    );
  }

  static async getWebhookStatus(env: string, token: string, tenantId: string, code?: string, id?: string) {
    const query = new URLSearchParams({ env });
    if (code) query.append("code", code);
    if (id) query.append("consumer_id", id);
    return this.fetchWithAuthRetry(
      `/api/webhooks/status?${query.toString()}`,
      { token, tenantId },
      "Načtení stavu webhooku selhalo"
    );
  }

  static async getWebhookRouting(env: string, token: string, tenantId: string) {
    return this.fetchWithAuthRetry(
      `/api/webhooks/routing?env=${encodeURIComponent(env)}`,
      { token, tenantId },
      "Načtení směrování zpráv selhalo"
    );
  }

  // --- TENANT STATISTICS ---
  static async getIntegratedApplications(env: string, token: string, tenantId: string) {
    return this.fetchWithAuthRetry(
      `/api/usage-statistics/applications?env=${encodeURIComponent(env)}`,
      { token, tenantId },
      "Načtení integrovaných aplikací selhalo"
    );
  }

  static async getTenantsUsingApplication(env: string, token: string, tenantId: string, appCode?: string) {
    const query = new URLSearchParams({ env });
    if (appCode) query.append("application_code", appCode);
    return this.fetchWithAuthRetry(
      `/api/usage-statistics/tenants-using-application?${query.toString()}`,
      { token, tenantId },
      "Načtení využití aplikací selhalo"
    );
  }

  static async getApplicationsUsedByTenants(env: string, token: string, tenantId: string, tenantIds?: string[], includeSmartCheck: boolean = true) {
    return this.fetchWithAuthRetry(
      "/api/usage-statistics/applications-used-by-tenants",
      {
        method: "POST",
        token,
        tenantId,
        body: JSON.stringify({
          env,
          tenant_ids: tenantIds && tenantIds.length > 0 ? tenantIds : null,
          include_smart_check_status: includeSmartCheck,
        }),
      },
      "Načtení aplikací používaných tenanty selhalo"
    );
  }

  static async getSmartCheckDetails(
    env: string,
    token: string,
    tenantId: string,
    resultId: string,
    targetTenantId?: string,
    ownerOrgCode?: string,
    groupCode?: string
  ) {
    const query = new URLSearchParams({ env, result_id: resultId });
    if (targetTenantId) query.append("tenant_id", targetTenantId);
    if (ownerOrgCode) query.append("owner_org_code", ownerOrgCode);
    if (groupCode) query.append("group_code", groupCode);
    return this.fetchWithAuthRetry(
      `/api/smartcheck/details?${query.toString()}`,
      { token, tenantId },
      "Načtení detailu SmartCheck selhalo"
    );
  }

  static async getSmartCheckReport(
    env: string,
    token: string,
    tenantId: string,
    resultId: string,
    targetTenantId?: string,
    groupCode?: string,
    ownerOrgCode?: string
  ) {
    const query = new URLSearchParams({ env, result_id: resultId });
    if (targetTenantId) query.append("tenant_id", targetTenantId);
    if (groupCode) query.append("group_code", groupCode);
    if (ownerOrgCode) query.append("owner_org_code", ownerOrgCode);
    return this.fetchWithAuthRetry(
      `/api/smartcheck/report?${query.toString()}`,
      { token, tenantId },
      "Načtení reportu SmartCheck selhalo",
      "text"
    );
  }
}
