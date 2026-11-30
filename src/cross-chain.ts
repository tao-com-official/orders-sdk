// Cross-chain swaps: an EVM chain (`urn:eip155:*`) to Bittensor and back. Kept apart from the
// market and limit paths on purpose: the client only dispatches here when a leg is on an EVM chain.
import { SigningExpiredError, UnexpectedResponseError } from "./errors.js";
import type { Http } from "./http.js";
import type {
  AuthoredOrder,
  CurrencyAmount,
  EstimatedFee,
  Instruction,
  Order,
  OrderEnvelope,
  PreflightWarning,
  Quote,
  RegisterOrderRequest,
  NextSignature,
  SignedInstruction,
  SubmitAuthoredOptions,
} from "./types.js";
import { CROSS_CHAIN_ORDER_TYPE } from "./types.js";

/** A cross-chain order has a leg on an EVM chain. Bittensor ↔ Bittensor never does. */
export function isCrossChain(legs: { source: { currency: string }; destination: { currency: string } }): boolean {
  return legs.source.currency.startsWith("urn:eip155:") || legs.destination.currency.startsWith("urn:eip155:");
}

/** `open((uint32 fillDeadline, bytes32 orderDataType, bytes orderData))` on the V1 settler. */
const OPEN_SELECTOR = "0xe917a962";

/**
 * The fill deadline the service wrote into a settler `open` call, or `undefined` for any other
 * call (an `approve`). The order is a dynamic tuple, so word 0 is its offset and word 1 its first
 * field, `fillDeadline` (unix seconds).
 */
export function openFillDeadline(data: string): Date | undefined {
  if (!data.toLowerCase().startsWith(OPEN_SELECTOR)) return undefined;
  const word = data.slice(10 + 64, 10 + 128);
  if (!/^[0-9a-fA-F]{64}$/.test(word)) return undefined;
  return new Date(Number.parseInt(word, 16) * 1000);
}

/** The order id inside a provenance token (an unverified JWT, claim `component.orderId`). */
export function orderIdFromToken(token: string): string | undefined {
  try {
    const part = token.split(".")[1];
    if (part === undefined) return undefined;
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
    const id = (JSON.parse(json) as { component?: { orderId?: unknown } }).component?.orderId;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

/** `POST /orders/v2/quote`: a quote with no order behind it, unlike authoring a cross-chain order. */
export async function quoteCrossChain(
  http: Http,
  body: { source: Record<string, unknown>; destination: Record<string, unknown> },
): Promise<Quote & { warnings: PreflightWarning[] }> {
  const { body: response } = await http.request<{
    quotes?: { amount?: CurrencyAmount[]; fees?: EstimatedFee[]; validUntil?: string }[];
  }>({ method: "POST", path: "/orders/v2/quote", body });
  const quote = response.quotes?.[0];
  if (quote?.amount === undefined) throw new UnexpectedResponseError("order service returned no quote for this order");
  return {
    amount: quote.amount,
    fees: quote.fees ?? [],
    ...(quote.validUntil !== undefined ? { validUntil: quote.validUntil } : {}),
    warnings: [],
  };
}

/** The authored envelope lacks `type`, which register requires; and the order already exists. */
export function crossChainAuthored(order: OrderEnvelope, provenanceToken: string): { order: OrderEnvelope; orderId?: string } {
  const orderId = orderIdFromToken(provenanceToken);
  return { order: { ...order, type: CROSS_CHAIN_ORDER_TYPE }, ...(orderId !== undefined ? { orderId } : {}) };
}

/** What the cross-chain flow needs from the client. */
export interface CrossChainClient {
  registerOrder(request: RegisterOrderRequest): Promise<Order>;
  submitComponent(next: NextSignature, signedInstruction: SignedInstruction): Promise<Order>;
}

/** At most `approve` then `open`. */
const MAX_EVM_STEPS = 2;

/** Refuse an EVM step whose deadline is within `margin`: once sent, it can only cost gas. */
function assertInTime(instruction: Instruction, validUntil: string | undefined, marginMs: number, now: number): void {
  if (instruction.type !== "EVM_TRANSACTION") return;
  const fill = openFillDeadline(instruction.payload.data);
  const step = fill !== undefined ? "open" : "approve";
  const deadline = fill ?? (validUntil !== undefined ? new Date(validUntil) : undefined);
  if (deadline !== undefined && now > deadline.getTime() - marginMs) throw new SigningExpiredError(step, deadline);
}

async function sign(options: SubmitAuthoredOptions, instruction: Instruction, order: OrderEnvelope, validUntil?: string) {
  assertInTime(instruction, validUntil, options.deadlineMarginMs ?? 60_000, Date.now());
  const signed = await options.signer(instruction, { signerAddress: order.signerAddress, order });
  if (instruction.type === "EVM_TRANSACTION" ? signed.type !== "evm_tx_hash" : signed.type === "evm_tx_hash") {
    throw new TypeError(`signer returned ${signed.type} for a ${instruction.type} instruction`);
  }
  return signed;
}

/**
 * Pick up an order from an EVM chain whose first step was accepted but whose next one was not sent
 * (the page closed after `approve`). The deadline guard still applies, so past it this throws
 * `SigningExpiredError` and the order can only be cancelled.
 */
export async function resumeCrossChain(
  client: CrossChainClient & { getOrder(orderId: string): Promise<Order> },
  orderId: string,
  options: SubmitAuthoredOptions,
): Promise<Order> {
  const order = await client.getOrder(orderId);
  if (order.nextSignature === undefined) throw new UnexpectedResponseError(`order ${orderId} has nothing left to sign`);
  const done = order._embedded?.components?.filter((c) => c.role === "APPROVE" || c.role === "OPEN").length ?? 0;
  if (done === 0) throw new UnexpectedResponseError(`order ${orderId} was never registered: author it again`);
  const envelope = {
    type: CROSS_CHAIN_ORDER_TYPE,
    source: order.source,
    destination: order.destination,
    signerAddress: order.signerAddress,
  } as OrderEnvelope;
  return finishCrossChain(client, order, envelope, options, done);
}

/** The EVM steps after the first, as the service hands them out. A Bittensor source has none. */
export async function finishCrossChain(
  client: CrossChainClient,
  order: Order,
  envelope: OrderEnvelope,
  options: SubmitAuthoredOptions,
  stepsDone: number,
): Promise<Order> {
  for (let step = stepsDone; order.nextSignature !== undefined; step++) {
    const next: NextSignature = order.nextSignature;
    if (step >= MAX_EVM_STEPS || next.instruction.type !== "EVM_TRANSACTION") {
      throw new UnexpectedResponseError(
        `order service asked for cross-chain step ${step + 1} (${next.instruction.type}); expected at most approve then open`,
      );
    }
    options.onComponentSigned?.(order, step);
    order = await client.submitComponent(next, await sign(options, next.instruction, envelope));
  }
  return order;
}

/** Sign and register an authored cross-chain order, then send its remaining EVM steps. */
export async function submitCrossChain(
  client: CrossChainClient,
  authored: AuthoredOrder,
  options: SubmitAuthoredOptions,
): Promise<Order> {
  const validUntil = authored.quotes?.[0]?.validUntil;
  const signedInstruction = await sign(options, authored.instruction, authored.order, validUntil);
  const order = await client.registerOrder({
    ...(authored.instructionHref !== undefined ? { href: authored.instructionHref } : {}),
    order: authored.order,
    signedInstruction,
    provenanceToken: authored.provenanceToken,
    idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
    ...(options.sourceSystem !== undefined ? { sourceSystem: options.sourceSystem } : {}),
  });
  // A Bittensor source is one signed extrinsic: anything more to sign is unexpected.
  const done = authored.instruction.type === "EVM_TRANSACTION" ? 1 : MAX_EVM_STEPS;
  return finishCrossChain(client, order, authored.order, options, done);
}
