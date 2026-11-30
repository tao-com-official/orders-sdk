import type { PreflightWarning } from "./types.js";

/** RFC 9457 problem body returned by the service. */
export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  field?: string;
  requestId?: string;
  /** The failed checks on a `preflight-failed` (422). */
  errors?: (PreflightWarning & { detail: string })[];
}

/** The service answered with a non-2xx status. */
export class OrderServiceError extends Error {
  readonly status: number;
  readonly problem: Problem;

  constructor(problem: Problem) {
    super(`${problem.title}: ${problem.detail}`);
    this.name = "OrderServiceError";
    this.status = problem.status;
    this.problem = problem;
  }

  /** Last path segment of the problem type, e.g. `cancel-not-allowed`, `invalid-signature`. */
  get code(): string {
    return this.problem.type.split("/").filter(Boolean).pop() ?? "unknown";
  }

  get requestId(): string | undefined {
    return this.problem.requestId;
  }
}

/**
 * The order failed the service's pre-flight checks, so the SDK did not ask for a signature. Thrown
 * by `placeMarketOrder` and `submitAuthored` when the authored order carries `warnings`. The
 * service runs the same checks again on register and rejects with an `OrderServiceError`
 * (`preflight-failed`, 422, `problem.errors`) if one fails then.
 */
export class PreflightError extends Error {
  readonly warnings: PreflightWarning[];

  constructor(warnings: PreflightWarning[]) {
    super(`Order failed pre-flight checks: ${warnings.map((w) => w.code).join(", ")}`);
    this.name = "PreflightError";
    this.warnings = warnings;
  }
}

/** No usable response: network failure, timeout, or a non-problem error body. */
export class OrderServiceNetworkError extends Error {
  /** HTTP status when a response arrived but was not the service's problem body. */
  readonly status: number | undefined;

  constructor(message: string, options?: { cause?: unknown; status?: number }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "OrderServiceNetworkError";
    this.status = options?.status;
  }
}

/** Failure talking to the tao.com authentication service (`POST /auth`). */
export class AuthenticationError extends Error {
  /** `UNAUTHORIZED` (HTTP 401: bad signature, expired session or refresh token), `HTTP_ERROR`, `NETWORK_ERROR` or `PROTOCOL` (unexpected response shape). */
  readonly code: "UNAUTHORIZED" | "HTTP_ERROR" | "NETWORK_ERROR" | "PROTOCOL";
  readonly status: number | undefined;
  readonly body: unknown;
  /** The OAuth `error` of a failed token exchange, e.g. `invalid_grant` (the wallet token is no good) or `invalid_request`. */
  readonly oauthError: string | undefined;

  constructor(
    code: AuthenticationError["code"],
    message: string,
    details: { status?: number; body?: unknown; cause?: unknown; oauthError?: string } = {},
  ) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "AuthenticationError";
    this.code = code;
    this.status = details.status;
    this.body = details.body;
    this.oauthError = details.oauthError;
  }
}

/**
 * The service answered 2xx but the response is not one the SDK can act on: a header or field it
 * needs is missing, or a plan asks to sign something the request did not ask for. Nothing is
 * signed after this is thrown.
 */
export class UnexpectedResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnexpectedResponseError";
  }
}

/**
 * A cross-chain EVM step was not sent: its deadline is too close (or past). `open` mined after the
 * order's fill deadline reverts on chain and still costs gas, so the SDK refuses before the wallet
 * is asked. Nothing was sent; cancel the order (while `PENDING_SIGNATURES`) and quote again.
 */
export class SigningExpiredError extends Error {
  /** The step's deadline. */
  readonly deadline: Date;

  constructor(step: string, deadline: Date) {
    super(`${step} not sent: its deadline ${deadline.toISOString()} is too close`);
    this.name = "SigningExpiredError";
    this.deadline = deadline;
  }
}

/**
 * A cross-chain EVM transaction was sent but the service has not recorded it: the receipt wait or
 * the register call failed after the wallet broadcast it. The funds may already be in the settler,
 * so do not cancel and do not send the step again: post the same hash with `retry()` (same page)
 * or `resumeCrossChain(orderId, { signer, txHash })` (a later step, after a reload). The service
 * accepts a late `open` hash on purpose so the order is still tracked.
 */
export class CrossChainStepError extends Error {
  readonly orderId: string | undefined;
  readonly txHash: string;
  /** Posts `txHash` for the same step again, then finishes the order. */
  readonly retry: () => Promise<import("./types.js").Order>;

  constructor(message: string, details: { orderId?: string; txHash: string; retry: () => Promise<import("./types.js").Order>; cause?: unknown }) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "CrossChainStepError";
    this.orderId = details.orderId;
    this.txHash = details.txHash;
    this.retry = details.retry;
  }
}
