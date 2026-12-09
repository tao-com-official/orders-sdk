import { OrderServiceError, OrderServiceNetworkError, type Problem } from "./errors.js";

export type FetchLike = typeof fetch;

/** The production tao.com order service, used when `baseUrl` is not given. */
export const DEFAULT_BASE_URL = "https://api.tao.com";
/** The production tao.com authentication service, used when `authBaseUrl` is not given. */
export const DEFAULT_AUTH_BASE_URL = "https://api.tao.com";
export type AuthSource = string | (() => string | Promise<string>);

/** Drops trailing slashes. A loop, not `/\/+$/`, which is quadratic on a long run of slashes. */
export function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return url.slice(0, end);
}

/**
 * Whether `value` repeats any of `secrets`. Reply text that does is dropped from errors: a fetch wrapper or proxy can
 * echo the request, and the request carries a secret, a refresh token or a bearer token.
 */
export function echoesSecret(value: unknown, secrets: readonly string[]): boolean {
  if (value === undefined || secrets.length === 0) return false;
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return secrets.some((secret) => secret !== "" && text.includes(secret));
}

export interface HttpOptions {
  baseUrl: string;
  auth?: AuthSource | undefined;
  fetch: FetchLike;
  timeoutMs: number;
}

export interface HttpResponse<T> {
  status: number;
  headers: Headers;
  body: T;
}

export interface RequestInput {
  method: "GET" | "POST" | "PUT";
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Send the bearer token. */
  authenticated?: boolean;
}

function isProblem(value: unknown): value is Problem {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Problem).type === "string" &&
    typeof (value as Problem).title === "string"
  );
}

export class Http {
  constructor(private readonly options: HttpOptions) {}

  async request<T>(input: RequestInput): Promise<HttpResponse<T>> {
    const url = new URL(trimTrailingSlashes(this.options.baseUrl) + input.path);
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const headers: Record<string, string> = { accept: "application/hal+json, application/problem+json" };
    // Content-Type only with a body: the service rejects an empty JSON body.
    if (input.body !== undefined) headers["content-type"] = "application/json";
    let token: string | undefined;
    if (input.authenticated) {
      token = await this.token();
      headers.authorization = `Bearer ${token}`;
    }
    const secrets = token !== undefined ? [token] : [];
    Object.assign(headers, input.headers);

    let response: Response;
    try {
      response = await this.options.fetch(url, {
        method: input.method,
        headers,
        ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (cause) {
      // No `cause` when a token was sent: a fetch wrapper or proxy can echo the request, header included.
      throw new OrderServiceNetworkError(`${input.method} ${input.path} failed`, token === undefined ? { cause } : {});
    }

    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }

    if (!response.ok) {
      const echoed = echoesSecret(text, secrets);
      if (isProblem(parsed) && !echoed) throw new OrderServiceError(parsed);
      // Not the service's problem+json: usually the API gateway (e.g. a JWT authorizer 401).
      const reason = response.headers.get("www-authenticate");
      const detail = echoed ? "" : typeof parsed === "string" ? parsed : JSON.stringify(parsed ?? "");
      throw new OrderServiceNetworkError(
        `${input.method} ${input.path} returned HTTP ${response.status} without a problem body` +
          (reason !== null ? ` (www-authenticate: ${reason})` : "") +
          (detail !== "" && detail !== '""' ? `: ${detail.slice(0, 200)}` : ""),
        { status: response.status },
      );
    }
    return { status: response.status, headers: response.headers, body: parsed as T };
  }

  private async token(): Promise<string> {
    const { auth } = this.options;
    if (auth === undefined) {
      throw new Error("This call needs a bearer token: pass `auth` to the OrderServiceClient.");
    }
    return typeof auth === "function" ? await auth() : auth;
  }
}
