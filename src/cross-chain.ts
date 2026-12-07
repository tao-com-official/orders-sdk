// Cross-chain swaps: an EVM chain (`urn:eip155:*`) to Bittensor and back. Kept apart from the
// market and limit paths on purpose: the client only dispatches here when a leg is on an EVM chain.
import { CrossChainStepError, SigningExpiredError, UnexpectedResponseError } from "./errors.js";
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
  // The margin is for `open`, which must be mined before the fill deadline. A solver quote lives
  // about a minute, so `approve` only has to go out before the quote expires.
  const margin = fill !== undefined ? marginMs : 0;
  if (deadline !== undefined && now > deadline.getTime() - margin) throw new SigningExpiredError(step, deadline);
}

/** An EVM step must run on the source leg's chain: never let a wallet send it anywhere else. */
function assertSourceChain(instruction: Instruction, order: OrderEnvelope): void {
  if (instruction.type !== "EVM_TRANSACTION") return;
  const chain = /^urn:eip155:(\d+):/.exec(order.source.currency)?.[1];
  if (chain !== String(instruction.payload.chainId)) {
    throw new UnexpectedResponseError(`EVM step on chain ${instruction.payload.chainId}, but the source is ${order.source.currency}`);
  }
}

/**
 * Get the step signed (an EVM step: sent and mined), post it, then `then` the order. Once a
 * transaction is out, a failure to record it keeps its hash in a `CrossChainStepError`, whose
 * `retry` posts the same hash again instead of sending a new transaction.
 */
async function signAndPost(
  options: SubmitAuthoredOptions,
  step: { instruction: Instruction; order: OrderEnvelope; validUntil?: string; orderId?: string },
  post: (signed: SignedInstruction) => Promise<Order>,
  then: (order: Order) => Promise<Order>,
): Promise<Order> {
  const { instruction, order } = step;
  assertSourceChain(instruction, order);
  assertInTime(instruction, step.validUntil, options.deadlineMarginMs ?? 60_000, Date.now());
  const retryWith = (signed: SignedInstruction) => () => post(signed).then(then);
  let signed: SignedInstruction;
  try {
    signed = await options.signer(instruction, { signerAddress: order.signerAddress, order });
  } catch (cause) {
    // A signer that sent the transaction but could not confirm it throws with its `txHash`.
    const txHash = (cause as { txHash?: unknown } | null)?.txHash;
    if (instruction.type !== "EVM_TRANSACTION" || typeof txHash !== "string") throw cause;
    const sent: SignedInstruction = { type: "evm_tx_hash", value: txHash };
    throw stepError(step.orderId, txHash, retryWith(sent), cause, "was sent but not confirmed");
  }
  if (instruction.type === "EVM_TRANSACTION" ? signed.type !== "evm_tx_hash" : signed.type === "evm_tx_hash") {
    throw new TypeError(`signer returned ${signed.type} for a ${instruction.type} instruction`);
  }
  let posted: Order;
  try {
    posted = await post(signed);
  } catch (cause) {
    if (signed.type !== "evm_tx_hash") throw cause;
    throw stepError(step.orderId, signed.value, retryWith(signed), cause, "was mined but the service did not record it");
  }
  return then(posted);
}

function stepError(orderId: string | undefined, txHash: string, retry: () => Promise<Order>, cause: unknown, what: string) {
  return new CrossChainStepError(`EVM transaction ${txHash} ${what}: post it again, do not cancel or resend`, {
    ...(orderId !== undefined ? { orderId } : {}),
    txHash,
    retry,
    cause,
  });
}

/**
 * Pick up a pending order from an EVM chain: its next step was not recorded (the page closed after
 * `approve`, or before the first step registered). With `txHash` (a step already sent, from a
 * `CrossChainStepError`) that hash is posted for the pending step and nothing is sent; the service
 * takes a late `open` hash on purpose. Without it the deadline guard applies, so past it this
 * throws `SigningExpiredError` and the order can only be cancelled.
 */
export async function resumeCrossChain(
  client: CrossChainClient & { getOrder(orderId: string): Promise<Order> },
  orderId: string,
  options: SubmitAuthoredOptions & { txHash?: string },
): Promise<Order> {
  const order = await client.getOrder(orderId);
  const next = order.nextSignature;
  if (next === undefined) throw new UnexpectedResponseError(`order ${orderId} has nothing left to sign`);
  // `/components` takes the next step with no component, the first one included (an intent whose
  // register never landed), so a pending order resumes from however many steps it has.
  const done = order._embedded?.components?.filter((c) => c.role === "APPROVE" || c.role === "OPEN").length ?? 0;
  const envelope = {
    type: CROSS_CHAIN_ORDER_TYPE,
    source: order.source,
    destination: order.destination,
    signerAddress: order.signerAddress,
  } as OrderEnvelope;
  const { txHash, ...rest } = options;
  if (txHash === undefined) return finishCrossChain(client, order, envelope, rest, done, orderId);
  if (next.instruction.type !== "EVM_TRANSACTION" || done >= MAX_EVM_STEPS) {
    throw new UnexpectedResponseError(`order ${orderId} is not waiting for an EVM step`);
  }
  const posted = await client.submitComponent(next, { type: "evm_tx_hash", value: txHash });
  return finishCrossChain(client, posted, envelope, rest, done + 1, orderId);
}

/** The EVM steps after the first, as the service hands them out. A Bittensor source has none. */
export async function finishCrossChain(
  client: CrossChainClient,
  order: Order,
  envelope: OrderEnvelope,
  options: SubmitAuthoredOptions,
  stepsDone: number,
  orderId?: string,
): Promise<Order> {
  const next = order.nextSignature;
  if (next === undefined) return order;
  if (stepsDone >= MAX_EVM_STEPS || next.instruction.type !== "EVM_TRANSACTION") {
    throw new UnexpectedResponseError(
      `order service asked for cross-chain step ${stepsDone + 1} (${next.instruction.type}); expected at most approve then open`,
    );
  }
  options.onComponentSigned?.(order, stepsDone);
  return signAndPost(
    options,
    { instruction: next.instruction, order: envelope, orderId: orderId ?? order.id },
    (signed) => client.submitComponent(next, signed),
    (posted) => finishCrossChain(client, posted, envelope, options, stepsDone + 1, orderId ?? posted.id),
  );
}

/** Sign and register an authored cross-chain order, then send its remaining EVM steps. */
export async function submitCrossChain(
  client: CrossChainClient,
  authored: AuthoredOrder,
  options: SubmitAuthoredOptions,
): Promise<Order> {
  const validUntil = authored.quotes?.[0]?.validUntil;
  // One key for the register and any retry of it: a replay returns the order already stored.
  const idempotencyKey = options.idempotencyKey ?? crypto.randomUUID();
  // A Bittensor source is one signed extrinsic: anything more to sign is unexpected.
  const done = authored.instruction.type === "EVM_TRANSACTION" ? 1 : MAX_EVM_STEPS;
  return signAndPost(
    options,
    {
      instruction: authored.instruction,
      order: authored.order,
      ...(validUntil !== undefined ? { validUntil } : {}),
      ...(authored.orderId !== undefined ? { orderId: authored.orderId } : {}),
    },
    (signedInstruction) =>
      client.registerOrder({
        ...(authored.instructionHref !== undefined ? { href: authored.instructionHref } : {}),
        order: authored.order,
        signedInstruction,
        provenanceToken: authored.provenanceToken,
        idempotencyKey,
        ...(options.sourceSystem !== undefined ? { sourceSystem: options.sourceSystem } : {}),
      }),
    (order) => finishCrossChain(client, order, authored.order, options, done, authored.orderId ?? order.id),
  );
}
