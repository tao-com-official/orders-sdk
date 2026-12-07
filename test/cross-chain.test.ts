import { describe, expect, it, vi } from "vitest";

import {
  CrossChainStepError,
  OrderServiceClient,
  SigningExpiredError,
  UnexpectedResponseError,
  openFillDeadline,
  type InstructionSigner,
} from "../src/index.js";
import { orderIdFromToken } from "../src/cross-chain.js";

const BASE = "https://orders.test";
const EVM_SIGNER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const SS58 = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const HOTKEY = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const USDC = "urn:eip155:11155111:0xe1487a31f96b4bb0013972bedc0e39f2fab7c500";
const TAO = "urn:bittensor:testnet:native";
const TX1 = `0x${"1".repeat(64)}`;
const TX2 = `0x${"2".repeat(64)}`;

// order-service unit_test/fixtures/cross-chain-open-vectors.ts, head only: selector, tuple offset, fillDeadline 1_800_000_000.
const OPEN_DATA =
  "0xe917a962" +
  "0000000000000000000000000000000000000000000000000000000000000020" +
  "000000000000000000000000000000000000000000000000000000006b49d200" +
  "9737b0b362a744b403d9e7aec36e74569a858b0731f589837af18740ee3a3df3";
const withDeadline = (seconds: number) =>
  OPEN_DATA.slice(0, 74) + seconds.toString(16).padStart(64, "0") + OPEN_DATA.slice(138);
const APPROVE_DATA = `0x095ea7b3${"0".repeat(128)}`;

const b64url = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const token = (orderId: string, role: string) =>
  `${b64url({ alg: "HS256" })}.${b64url({ component: { orderId, role } })}.sig`;

type Call = { url: URL; method: string; headers: Headers; body: unknown };

function fakeFetch(...responses: Response[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: URL | string | Request, init?: RequestInit) => {
    const response = responses.shift();
    if (response === undefined) throw new Error("unexpected request");
    calls.push({
      url: new URL(input.toString()),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return response;
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const hal = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/hal+json", ...headers },
  });

const evmTx = (data: string, to = "0xsettler") => ({
  type: "EVM_TRANSACTION",
  payload: { chainId: 11155111, to, data, value: "0" },
});

const intentOrder = {
  source: { currency: USDC, amount: "1000000" },
  destination: { currency: TAO, account: SS58 },
  signerAddress: EVM_SIGNER,
};

const order = (status: string, extra: Record<string, unknown> = {}) => ({
  _links: { self: { href: `${BASE}/orders/v2/orders/ord-1` } },
  type: "cross_chain_swap",
  status,
  ...intentOrder,
  createdAt: "2026-11-30T00:00:00Z",
  updatedAt: "2026-11-30T00:00:00Z",
  ...extra,
});

const client = (fetch: typeof globalThis.fetch) =>
  new OrderServiceClient({ baseUrl: BASE, auth: "jwt", network: "testnet", hotkey: HOTKEY, fetch });

describe("calldata and token", () => {
  it("reads the fill deadline from the settler open() calldata (order-service golden vector)", () => {
    expect(openFillDeadline(OPEN_DATA)?.getTime()).toBe(1_800_000_000_000);
    expect(openFillDeadline(APPROVE_DATA)).toBeUndefined();
  });

  it("reads the order id from the provenance token", () => {
    expect(orderIdFromToken(token("ord-1", "APPROVE"))).toBe("ord-1");
    expect(orderIdFromToken("not-a-jwt")).toBeUndefined();
  });
});

describe("getQuote", () => {
  it("quotes a cross-chain pair from /quote, never authoring an order", async () => {
    const { fetch, calls } = fakeFetch(
      hal(200, {
        order: intentOrder,
        quotes: [{ amount: [{ value: "251000000", currency: TAO }], validUntil: "2026-11-30T00:05:00Z", fees: [] }],
      }),
    );
    const quote = await client(fetch).getQuote({
      signerAddress: EVM_SIGNER,
      source: { currency: USDC, amount: 1_000_000n },
      destination: { currency: TAO, account: SS58 },
    });
    expect(calls[0]?.url.pathname).toBe("/orders/v2/quote");
    expect(calls[0]?.body).toEqual({
      source: { currency: USDC, amount: "1000000" },
      destination: { currency: TAO, account: SS58 },
    });
    expect(quote).toEqual({
      amount: [{ value: "251000000", currency: TAO }],
      fees: [],
      validUntil: "2026-11-30T00:05:00Z",
      warnings: [],
    });
  });

  it("still authors a Bittensor pair through /order-intents", async () => {
    const { fetch, calls } = fakeFetch(
      hal(
        200,
        { order: {}, instruction: {}, quotes: [{ amount: [{ value: "1", currency: TAO }], fees: [] }] },
        { "x-provenance-token": "t" },
      ),
    );
    await client(fetch).getQuote({
      signerAddress: SS58,
      source: { currency: TAO, amount: "1" },
      destination: { currency: "urn:bittensor:testnet:alpha:0" },
    });
    expect(calls[0]?.url.pathname).toBe("/orders/v2/order-intents");
  });

  it("never takes a 0x receiver for the alpha hotkey", async () => {
    const { fetch, calls } = fakeFetch(hal(200, { quotes: [{ amount: [], fees: [] }] }));
    await client(fetch).getQuote({
      signerAddress: SS58,
      source: { currency: "urn:bittensor:testnet:alpha:3", amount: "1" },
      destination: { currency: USDC, address: EVM_SIGNER },
    });
    expect((calls[0]?.body as { source: { address: string } }).source.address).toBe(HOTKEY);
  });
});

describe("EVM source", () => {
  const author = (first: ReturnType<typeof evmTx>) =>
    hal(
      200,
      {
        _links: { instruction: { href: `${BASE}/orders/v2/orders` } },
        order: intentOrder,
        instruction: first,
        quotes: [{ amount: [{ value: "1", currency: TAO }], fees: [], validUntil: "2099-01-01T00:00:00Z" }],
      },
      { "x-provenance-token": token("ord-1", "APPROVE") },
    );
  const request = {
    signerAddress: EVM_SIGNER,
    source: { currency: USDC, amount: "1000000" },
    destination: { currency: TAO, account: SS58 },
  };

  it("approve then open: each sent by the signer, its hash registered, then the next step", async () => {
    const { fetch, calls } = fakeFetch(
      author(evmTx(APPROVE_DATA, "0xusdc")),
      hal(
        202,
        { ...order("PENDING_SIGNATURES", { _links: { self: { href: `${BASE}/orders/v2/orders/ord-1` }, instruction: { href: `${BASE}/orders/v2/orders/ord-1/components` } } }), instruction: evmTx(OPEN_DATA) },
        { "x-provenance-token": token("ord-1", "OPEN") },
      ),
      hal(201, order("OPEN")),
    );
    const c = client(fetch);
    const authored = await c.authorOrder(request);
    expect(authored.orderId).toBe("ord-1");
    expect(authored.order.type).toBe("cross_chain_swap");

    const signer = vi.fn<InstructionSigner>(async (i) => ({
      type: "evm_tx_hash",
      value: i.type === "EVM_TRANSACTION" && i.payload.to === "0xusdc" ? TX1 : TX2,
    }));
    const placed = await c.submitAuthored(authored, { signer });

    expect(signer).toHaveBeenCalledTimes(2);
    expect(placed.status).toBe("OPEN");
    expect(calls[1]?.url.pathname).toBe("/orders/v2/orders");
    expect(calls[1]?.body).toMatchObject({
      order: { type: "cross_chain_swap", destination: { account: SS58 } },
      signedInstruction: { type: "evm_tx_hash", value: TX1 },
    });
    expect(calls[2]?.url.pathname).toBe("/orders/v2/orders/ord-1/components");
    expect(calls[2]?.body).toEqual({ signedInstruction: { type: "evm_tx_hash", value: TX2 } });
  });

  it("refuses to send open past its fill deadline, after approve went through", async () => {
    const { fetch } = fakeFetch(
      author(evmTx(APPROVE_DATA, "0xusdc")),
      hal(
        202,
        { ...order("PENDING_SIGNATURES", { _links: { self: { href: `${BASE}/orders/v2/orders/ord-1` }, instruction: { href: `${BASE}/orders/v2/orders/ord-1/components` } } }), instruction: evmTx(withDeadline(Math.floor(Date.now() / 1000) + 30)) },
        { "x-provenance-token": token("ord-1", "OPEN") },
      ),
    );
    const c = client(fetch);
    const signer = vi.fn<InstructionSigner>(async () => ({ type: "evm_tx_hash", value: TX1 }));
    await expect(c.submitAuthored(await c.authorOrder(request), { signer })).rejects.toBeInstanceOf(SigningExpiredError);
    expect(signer).toHaveBeenCalledTimes(1);
  });

  it("sends approve while the quote is valid, even inside the open margin", async () => {
    const soon = new Date(Date.now() + 30_000).toISOString();
    const { fetch } = fakeFetch(
      hal(
        200,
        { order: intentOrder, instruction: evmTx(APPROVE_DATA), quotes: [{ amount: [], fees: [], validUntil: soon }] },
        { "x-provenance-token": token("ord-1", "APPROVE") },
      ),
      hal(201, order("OPEN")),
    );
    const c = client(fetch);
    const signer = vi.fn<InstructionSigner>(async () => ({ type: "evm_tx_hash", value: TX1 }));
    await c.submitAuthored(await c.authorOrder(request), { signer });
    expect(signer).toHaveBeenCalledTimes(1);
  });

  it("refuses approve once the quote is past", async () => {
    const { fetch } = fakeFetch(
      hal(
        200,
        { order: intentOrder, instruction: evmTx(APPROVE_DATA), quotes: [{ amount: [], fees: [], validUntil: "2000-01-01T00:00:00Z" }] },
        { "x-provenance-token": token("ord-1", "APPROVE") },
      ),
    );
    const c = client(fetch);
    const signer = vi.fn<InstructionSigner>();
    await expect(c.submitAuthored(await c.authorOrder(request), { signer })).rejects.toBeInstanceOf(SigningExpiredError);
    expect(signer).not.toHaveBeenCalled();
  });

  it("rejects a signer that signs an EVM step instead of sending it", async () => {
    const { fetch } = fakeFetch(author(evmTx(OPEN_DATA)));
    const c = client(fetch);
    await expect(
      c.submitAuthored(await c.authorOrder(request), { signer: () => ({ type: "sr25519", value: "0x01" }) }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it("resumes an order whose approve was accepted", async () => {
    const pending = order("PENDING_SIGNATURES", {
      _links: { self: { href: `${BASE}/orders/v2/orders/ord-1` }, instruction: { href: `${BASE}/orders/v2/orders/ord-1/components` } },
      _embedded: { components: [{ role: "APPROVE", signedInstruction: { type: "evm_tx_hash", value: TX1 } }] },
      instruction: evmTx(OPEN_DATA),
    });
    const { fetch, calls } = fakeFetch(
      hal(200, pending, { "x-provenance-token": token("ord-1", "OPEN") }),
      hal(201, order("OPEN")),
    );
    const signer = vi.fn<InstructionSigner>(async () => ({ type: "evm_tx_hash", value: TX2 }));
    const resumed = await client(fetch).resumeCrossChain("ord-1", { signer });
    expect(resumed.status).toBe("OPEN");
    expect(calls[1]?.url.pathname).toBe("/orders/v2/orders/ord-1/components");
  });
});

describe("EVM to EVM across networks", () => {
  it("Sepolia ETH to 945 TAO: quoted from /quote, opened on Sepolia, the 0x receiver in destination.address", async () => {
    const legs = {
      source: { currency: "urn:eip155:11155111:native", amount: "1000000000000000" },
      destination: { currency: "urn:eip155:945:native", address: EVM_SIGNER },
    };
    const { fetch, calls } = fakeFetch(
      hal(200, { quotes: [{ amount: [{ value: "1", currency: "urn:eip155:945:native" }], fees: [] }] }),
      hal(
        200,
        { order: { ...legs, signerAddress: EVM_SIGNER }, instruction: { ...evmTx(OPEN_DATA), payload: { ...evmTx(OPEN_DATA).payload, value: "1000000000000000" } } },
        { "x-provenance-token": token("ord-3", "OPEN") },
      ),
      hal(201, order("OPEN")),
    );
    const c = client(fetch);
    await c.getQuote({ signerAddress: EVM_SIGNER, ...legs });
    expect(calls[0]?.url.pathname).toBe("/orders/v2/quote");
    const signer = vi.fn<InstructionSigner>(async () => ({ type: "evm_tx_hash", value: TX2 }));
    await c.placeMarketOrder({ signerAddress: EVM_SIGNER, ...legs, signer });
    expect(calls[1]?.body).toMatchObject({ destination: { currency: "urn:eip155:945:native", address: EVM_SIGNER } });
    expect(calls[2]?.body).toMatchObject({
      order: { type: "cross_chain_swap", destination: { address: EVM_SIGNER } },
      signedInstruction: { type: "evm_tx_hash", value: TX2 },
    });
    expect(signer).toHaveBeenCalledTimes(1);
  });
});

describe("a sent transaction is never lost", () => {
  const request = {
    signerAddress: EVM_SIGNER,
    source: { currency: "urn:eip155:11155111:native", amount: "1" },
    destination: { currency: TAO, account: SS58 },
  };
  const authorOpen = () =>
    hal(
      200,
      { order: { ...intentOrder, source: request.source }, instruction: evmTx(OPEN_DATA), quotes: [] },
      { "x-provenance-token": token("ord-1", "OPEN") },
    );
  const problem503 = () =>
    new Response(JSON.stringify({ type: `${BASE}/problems/x`, title: "Down", status: 503, detail: "down" }), {
      status: 503,
      headers: { "content-type": "application/problem+json" },
    });

  it("register fails after open mined: the error keeps the hash, retry posts it with the same key", async () => {
    const { fetch, calls } = fakeFetch(authorOpen(), problem503(), hal(201, order("OPEN")));
    const c = client(fetch);
    const signer = vi.fn<InstructionSigner>(async () => ({ type: "evm_tx_hash", value: TX2 }));
    const error = await c.submitAuthored(await c.authorOrder(request), { signer }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CrossChainStepError);
    expect((error as CrossChainStepError).txHash).toBe(TX2);
    expect((error as CrossChainStepError).orderId).toBe("ord-1");
    expect((await (error as CrossChainStepError).retry()).status).toBe("OPEN");
    expect(signer).toHaveBeenCalledTimes(1);
    expect(calls[2]?.body).toMatchObject({ signedInstruction: { type: "evm_tx_hash", value: TX2 } });
    expect(calls[2]?.headers.get("idempotency-key")).toBe(calls[1]?.headers.get("idempotency-key"));
  });

  it("a signer that sent but could not confirm: the error keeps its txHash", async () => {
    const { fetch } = fakeFetch(authorOpen());
    const c = client(fetch);
    const signer: InstructionSigner = async () => {
      throw Object.assign(new Error("receipt timeout"), { txHash: TX2 });
    };
    const error = await c.submitAuthored(await c.authorOrder(request), { signer }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CrossChainStepError);
    expect((error as CrossChainStepError).txHash).toBe(TX2);
  });

  it("resume with a sent hash posts it and never calls the signer", async () => {
    const pending = order("PENDING_SIGNATURES", {
      _links: { self: { href: `${BASE}/orders/v2/orders/ord-1` }, instruction: { href: `${BASE}/orders/v2/orders/ord-1/components` } },
      _embedded: { components: [{ role: "APPROVE" }] },
      instruction: evmTx(withDeadline(1)),
    });
    const { fetch, calls } = fakeFetch(hal(200, pending, { "x-provenance-token": "t" }), hal(201, order("OPEN")));
    const signer = vi.fn<InstructionSigner>();
    const resumed = await client(fetch).resumeCrossChain("ord-1", { signer, txHash: TX2 });
    expect(resumed.status).toBe("OPEN");
    expect(signer).not.toHaveBeenCalled();
    expect(calls[1]?.body).toEqual({ signedInstruction: { type: "evm_tx_hash", value: TX2 } });
  });

  it("refuses a step on another chain than the source, before the wallet", async () => {
    const { fetch } = fakeFetch(
      hal(200, { order: intentOrder, instruction: { ...evmTx(OPEN_DATA), payload: { ...evmTx(OPEN_DATA).payload, chainId: 1 } } }, {
        "x-provenance-token": "t",
      }),
    );
    const c = client(fetch);
    const signer = vi.fn<InstructionSigner>();
    await expect(c.submitAuthored(await c.authorOrder(request), { signer })).rejects.toBeInstanceOf(UnexpectedResponseError);
    expect(signer).not.toHaveBeenCalled();
  });
});

describe("Bittensor source", () => {
  it("one signed extrinsic; anything more to sign is refused", async () => {
    const { fetch } = fakeFetch(
      hal(
        200,
        {
          order: { source: { currency: TAO, amount: "1" }, destination: { currency: USDC, address: EVM_SIGNER }, signerAddress: SS58 },
          instruction: { type: "SUBSTRATE_EXTRINSIC", payload: {} },
        },
        { "x-provenance-token": token("ord-2", "SINGLE") },
      ),
      hal(
        202,
        { ...order("PENDING_SIGNATURES", { _links: { self: { href: `${BASE}/orders/v2/orders/ord-2` }, instruction: { href: `${BASE}/orders/v2/orders/ord-2/components` } } }), instruction: evmTx(OPEN_DATA) },
        { "x-provenance-token": "t" },
      ),
    );
    const c = client(fetch);
    const authored = await c.authorOrder({
      signerAddress: SS58,
      source: { currency: TAO, amount: "1" },
      destination: { currency: USDC, address: EVM_SIGNER },
    });
    await expect(c.submitAuthored(authored, { signer: () => ({ type: "sr25519", value: "0x01" }) })).rejects.toBeInstanceOf(
      UnexpectedResponseError,
    );
  });
});

describe("cancel", () => {
  it("a cross-chain cancel answers 204: the order is read back", async () => {
    const { fetch, calls } = fakeFetch(hal(204, undefined), hal(200, order("CANCELLED")));
    const cancelled = await client(fetch).cancelOrder("ord-1");
    expect(cancelled.status).toBe("CANCELLED");
    expect(calls.map((c) => c.method)).toEqual(["PUT", "GET"]);
  });
});
