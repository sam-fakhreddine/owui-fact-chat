// Open WebUI API client for the calls this template needs (checked against Open WebUI 0.13.5).
import { request, requestJson } from "./http.ts";

const TIMEOUT_MS = 30_000;

/** Everyone signed in may use it (Open WebUI's wildcard read grant). */
export const PUBLIC_READ = [{ principal_type: "user", principal_id: "*", permission: "read" }];

export class OpenWebUI {
  private base: string;
  private token = "";

  constructor(baseUrl: string) {
    this.base = baseUrl.replace(/\/+$/, "");
  }

  private headers(): Record<string, string> {
    return this.token ? { authorization: `Bearer ${this.token}` } : {};
  }

  get(path: string): Promise<any> {
    return requestJson(this.base + path, { headers: this.headers(), timeoutMs: TIMEOUT_MS, retry: true });
  }

  // POSTs are not retried: a create is not safe to repeat blindly.
  post(path: string, body?: unknown, timeoutMs = TIMEOUT_MS): Promise<any> {
    return requestJson(this.base + path, { method: "POST", headers: this.headers(), body: body ?? {}, timeoutMs, retry: false });
  }

  postRaw(path: string, body: unknown, timeoutMs: number): Promise<Response> {
    return request(this.base + path, { method: "POST", headers: this.headers(), body, timeoutMs, retry: false });
  }

  /** Waits for /health, checking every 3 s, for at most `maxSeconds`. */
  async waitHealthy(maxSeconds: number): Promise<void> {
    const deadline = Date.now() + maxSeconds * 1000;
    while (Date.now() < deadline) {
      try {
        await request(`${this.base}/health`, { timeoutMs: 5000, retry: false });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    throw new Error(`Open WebUI at ${this.base} is not healthy after ${maxSeconds} s. Check: docker compose logs open-webui`);
  }

  async signIn(email: string, password: string): Promise<void> {
    const r = await this.post("/api/v1/auths/signin", { email, password });
    if (typeof r?.token !== "string" || r.token === "") throw new Error("sign-in gave no token");
    this.token = r.token;
  }

  async version(): Promise<string> {
    const r = await this.get("/api/version");
    return String(r?.version ?? "unknown");
  }

  /** Model ids Open WebUI sees from the connected model server. */
  async connectionModelIds(): Promise<string[]> {
    const r = await this.get("/api/models");
    const list = Array.isArray(r?.data) ? r.data : [];
    return list.map((m: any) => String(m.id));
  }
}
