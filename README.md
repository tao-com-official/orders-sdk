# @tao.com/orders-sdk

TypeScript SDK for the TAO.com order service: market orders that swap, stake and move TAO, Root (SN0) and subnet alpha on Bittensor.

```bash
npm install @tao.com/orders-sdk
```

The SDK is ESM-only, has no runtime dependencies and uses the global `fetch` (Node 20+ and browsers). It never holds keys: you pass it functions that sign with whatever wallet you use.

## Quick start

```ts
import { createWalletAuth, OrderServiceClient } from "@tao.com/orders-sdk";

const walletAuth = createWalletAuth({
  address: coldkey,                          // the wallet's SS58 address
  sign: (bytes) => wallet.signHex(bytes),    // the wallet's signature over the login challenge, as hex
});

const client = new OrderServiceClient({
  auth: () => walletAuth.getToken(),
});

// Stake 1 TAO into subnet 18, allowing at most 1% slippage against the current price.
const order = await client.placeMarketOrder({
  source: { currency: "urn:bittensor:mainnet:native", amount: 1_000_000_000n },
  destination: {
    currency: "urn:bittensor:mainnet:alpha:18",
    address: hotkey,                         // the validator to stake with
    limitPrice: 0.01,                        // max slippage as a fraction: 0.01 = 1%
  },
  signerAddress: coldkey,
  signer: signInstruction,                   // see "Signing"
});

console.log(order.id, order.status);         // "OPEN"
```

`placeMarketOrder` does everything in order:

1. asks the service to **author** the order. This is a dry run: it returns the unsigned instruction, a single-use provenance token, the fee estimates and any pre-flight warnings, and opens nothing;
2. throws `PreflightError` if the authored order has `warnings` (it failed a pre-flight check, so the service would reject it), before anything is signed;
3. calls your `beforeSign` hook, if any, so you can refuse an order before anything is signed;
4. calls your `signer` to sign the instruction;
5. **registers** the signed order, which is what opens it.

Amounts are integers in rao (1 TAO = `1_000_000_000`); pass a `bigint` or a digit string. Currencies are URNs: `urn:bittensor:<network>:native` for TAO and `urn:bittensor:<network>:alpha:<netuid>` for a subnet's alpha, where netuid `0` is Root.

An order that is registered still has to execute on chain. See [Order status](#order-status) for what happens next, and [Fees and minimum sizes](#fees-and-minimum-sizes) before you test with small amounts.

## Authentication

Every order call needs a Bearer JWT. The API gateway verifies it, and the order service requires its `username` claim to equal the order's `signerAddress`, otherwise it answers 403. The token comes from the TAO.com authentication service by proving ownership of the wallet: it sends a challenge, the wallet signs it, and the service returns an access token and a refresh token.

`createWalletAuth` does this and keeps the token current. `getToken()` signs in when needed, reuses the token until shortly before it expires, then refreshes it; when the refresh token nears the end of its life it signs in again. Concurrent callers share one login. Pass it to the client as `auth: () => walletAuth.getToken()`.

- `sign` receives the challenge bytes and must sign them verbatim (sr25519 or ed25519) and return the signature as hex. Do not wrap or hash them.
- **The first successful login for a wallet that is not registered yet creates its account.**
- If you already have a token from somewhere else, skip all of this and pass `auth: token` (a string, or a function called on each request).

### Delegate tokens

An integration that sits in front of the wallet (a bot or a mini-app host, for example) must exchange the wallet's access token for a **delegate token** that names the integration. The delegate token has the same power and carries an `act` claim; the order service reads the same `username` claim from it. It lasts 30 minutes and has no refresh token.

Pass `delegate` and `getToken()` returns the delegate token. When it expires, the SDK takes a current wallet token (cached, refreshed, or a new login) and exchanges again.

```ts
const walletAuth = createWalletAuth({
  address, sign,
  delegate: {
    actorTokenType: "<a type the auth service supports>",
    actorToken: () => launchPayload(),       // read fresh on every exchange, do not pre-encode it
    params: { /* extra form fields that type needs */ },
  },
});
```

To exchange once by hand: `exchangeToken({ subjectToken, actorTokenType, actorToken, params })` returns `{ accessToken, tokenType, expiresIn }`. What `actorToken` must contain, and which `params` a type needs, is defined by the auth service. If it answers `invalid_grant` the wallet token was rejected; the SDK signs in again and retries once.

## Signing

The service never sees your keys. Both the login challenge and every order are signed by functions you provide.

An order's `instruction` is one of:

- `SUBSTRATE_EXTRINSIC`: `payload` is a Polkadot-API `TxPayloadV1` JSON describing a batched call. Build the signed extrinsic from it **exactly as authored** (immortal era, call data and extensions untouched) and return its full hex.
- `RAW`: `payload` is hex bytes; return the signature over them.

```ts
import type { InstructionSigner } from "@tao.com/orders-sdk";

const signInstruction: InstructionSigner = async (instruction, { signerAddress, order }) => {
  // `instruction.payload` carries no chain metadata: fetch it from a node or take it from your wallet.
  const signedExtrinsicHex = await wallet.signExtrinsic(instruction.payload, signerAddress);
  return { type: "sr25519", value: signedExtrinsicHex };   // or "ed25519", e.g. for a Ledger
};
```

The service accepts only `sr25519` and `ed25519`. It rejects a mortal era or a changed call with `invalid-signature`.

## Orders

Describe both sides of the swap and the service works out the order type. `order.type` tells you which it chose:

| Swap | `order.type` |
| --- | --- |
| TAO to subnet alpha | `tao_to_alpha` |
| Subnet alpha to TAO | `alpha_to_tao` |
| TAO to Root, Root to TAO | `tao_to_sn0`, `sn0_to_tao` |
| Alpha to other alpha, same validator (Root counts as alpha) | `alpha_swap` |
| Same subnet, different validator | `alpha_move` |
| Different subnet and different validator | `alpha_swap_move` |

Every alpha leg needs `address`, the validator hotkey (SS58). The two legs of a swap may carry different hotkeys: that is how you move stake between validators. For a leg you leave without a hotkey, the SDK uses the other leg's, or the client's `hotkey` option.

```ts
// Move stake from SN18 to SN44, keeping the validator. Both legs get the same hotkey.
await client.placeMarketOrder({
  source: { currency: "urn:bittensor:mainnet:alpha:18", amount: 5_000_000_000n, address: hotkey },
  destination: {
    currency: "urn:bittensor:mainnet:alpha:44",
    limitPrice: 0.01,
  },
  signerAddress: coldkey,
  signer: signInstruction,
});
```

For Root there are two shortcuts: `client.stakeToRoot({ amount, hotkey, signerAddress, signer })` and `client.unstakeFromRoot(...)`.

`TAO_COM_VALIDATOR_HOTKEYS.mainnet` and `.testnet` are the TAO.com validator's hotkeys. They are only constants: nothing uses them unless you pass one as `hotkey`.

Pass `idempotencyKey` to `placeMarketOrder` (or `registerOrder`) to make a retry safe: the same key with the same order returns the same order. By default each call gets a fresh key. `sourceSystem` is an optional free-text tag stored on the order; it is self-reported, not authenticated.

## Slippage limits

Market orders carry a `limitPrice` on one leg for some swaps. It is the maximum slippage against the current subnet price, as a fraction from 0 to 1: `0.05` means the price may move at most 5%. The service simulates the order against it and turns it into the price limit the extrinsic enforces on chain: if the price moved past it, the transaction fails and nothing fills. When a required limit is missing the service answers 422 and names the field.

| Swap | `limitPrice` goes on |
| --- | --- |
| TAO to subnet alpha | `destination` |
| Subnet alpha to TAO | `source` |
| Alpha to other alpha, Root included | `destination` |
| TAO to or from Root, same-subnet validator move | not needed |

A limit that is too tight makes the order fail on chain and still costs the network fee, so leave room for the price to move between authoring and execution.

`spotPrice({ taoIn, alphaIn })` (rao of TAO per alpha, ×1e9) is still exported for showing prices. Read `taoIn` and `alphaIn` from the chain (`SubtensorModule.SubnetTAO` and `SubnetAlphaIn`); Root has no pool, its price is the constant `ROOT_PRICE`.

## Reviewing before you submit

Authoring is a dry run, so you can show the user what an order will cost before anything is signed or opened. `authorOrder` returns the unsigned instruction, the fee estimates and a provenance token. `submitAuthored` signs that same authored order and posts it back to the instruction link it returned, which is the step that opens the order. The order that opens is exactly the one you showed.

```ts
const authored = await client.authorOrder({ source, destination, signerAddress: coldkey });

const { fees, net } = netAfterFees(source.amount, authored.estimatedFees, source.currency);
// fees: what you pay in the source currency, in rao. They come out of the amount.
// net: source.amount minus those fees, which is what is actually swapped or staked.
feesUsd(authored.estimatedFees);   // estimated USD total of the fees you pay

// ...show it, and only if the user confirms:
const order = await client.submitAuthored(authored, { signer: signInstruction });
```

Dropping `authored` abandons the order at no cost: the provenance token is a signed, stateless claim that is only spent when an order is registered.

The fee estimates are what the service returns before you sign; for what you will receive, see the quote below. The authored instruction is built from the wallet's current nonce and chain state, so submit it promptly and author again if anything changed (another transaction from the wallet, a long wait).

Each fee in `authored.estimatedFees` lists its amount in its own currency, a TAO conversion when it has one, and USD last; `userPayable: false` marks fees you do not pay (the subnet AMM fee). The helpers `netAfterFees`, `feesInCurrency` and `feesUsd` are exported.

### Quoting what you receive

`getQuote` estimates the payout of a swap without signing or opening anything. It authors the order (a dry run) and returns the service's quote: what you receive after every fee, in the destination currency, in native TAO when that differs, and in USD last. The fees behind it come with it. Give `destination.amount` instead of `source.amount` and the quote is reversed: what you pay to receive that amount, in the source currency first.

```ts
const quote = await client.getQuote({ source, destination, signerAddress: coldkey });
quote.amount;   // [{ currency: destination, value }, { currency: TAO, value }?, { currency: "USD", value }]
quote.fees;     // the EstimatedFee[] that were subtracted, the subnet AMM fee included
quote.warnings; // failed pre-flight checks, e.g. SLIPPAGE_EXCEEDED; [] when none
```

The quote is an estimate from the pool as the service sees it now. The fill can differ as the price moves, bounded by the `limitPrice` you set. It needs the bearer token and `signerAddress`, like `authorOrder`, and is available for market orders. `authorOrder` returns the same thing as `authored.quotes`, so a review step can show it before `submitAuthored`.

### Fees and minimum sizes

When you pay in TAO, the service deducts the fees (network, platform and MEV shield) from `source.amount` and stakes what is left. The chain refuses a stake below its minimum (0.002 TAO, `AmountTooLow`). Such a transaction is still included and still pays the network fee, which is roughly 0.0009 TAO on testnet, and nothing is staked. A 0.001 TAO swap therefore stakes about 0.00009 TAO and fails.

Use `beforeSign` to refuse an order that fees would eat. It receives the authored order, fees included, before anything is signed, and throwing aborts with nothing signed or registered:

```ts
await client.placeMarketOrder({
  ...order,
  beforeSign: ({ estimatedFees }) => {
    const { net } = netAfterFees(amount, estimatedFees, nativeUrn);
    if (net < minStake) throw new Error("Too small: fees would leave less than the chain minimum");
  },
});
```

## Order status

```ts
const order = await client.getOrder(id);
order.status;   // see below
order.events;   // lifecycle events: type, time, and `failureReason` on a failure
order.items;    // once filled: what was bought, sold and charged
```

An order's status is the last thing the matcher reported:

| Status | Meaning |
| --- | --- |
| `OPEN` | Registered. Waiting for the matcher. You can cancel. |
| `CLAIMED` | The matcher has picked the order up. |
| `SUBMITTED` | The transaction was sent to the network. |
| `ACCEPTED` | The network accepted the transaction. It is not final until `FILLED`. |
| `FILLED` | Executed on chain. |
| `FAILED` | The order did not execute. The event's `failureReason` says why. |
| `ERROR` | The matcher reported an error with the order. See the event's `failureReason`. |
| `CANCELLED` | You cancelled it while it was `OPEN` (or `PENDING_SIGNATURES`). |
| `EXPIRED` | A limit order reached its `expiresAt` unfilled. |
| `PENDING_SIGNATURES` | A limit plan or cross-chain order with steps still to sign. Not listed by `listOrders`. |
| `REFUNDED` | Cross-chain: not filled by its deadline; the input was paid back in USDC on the origin chain. |

`FILLED`, `FAILED`, `CANCELLED`, `EXPIRED` and `REFUNDED` are final (`TERMINAL_ORDER_STATUSES`). Poll `getOrder` until the order reaches one of them.

```ts
await client.cancelOrder(id);   // while OPEN or PENDING_SIGNATURES; otherwise throws `cancel-not-allowed`

let page = await client.listOrders({ status: "FILLED", limit: 20 });   // your orders, market orders by default
while (page.nextCursor) page = await client.listOrders({ cursor: page.nextCursor });
```

`listOrders` also filters by `orderType` and `orderCategory` and returns `{ orders, nextCursor, prevCursor }`. It can filter by `OPEN`, `SUBMITTED`, `FILLED`, `FAILED`, `CANCELLED` and `EXPIRED`. It lists market orders unless you pass `orderCategory: "BITTENSOR_LIMIT"`.

## Limit orders

A limit order uses the same author → sign → register flow as a market order, with a `limit` on the request. `placeLimitOrder` does all three:

```ts
const order = await client.placeLimitOrder({
  signerAddress: coldkey,
  source: { currency: "urn:bittensor:mainnet:native", amount: 10_000_000_000n },      // 10 TAO
  destination: { currency: "urn:bittensor:mainnet:alpha:64", address: hotkey },
  limit: {
    type: "LIMIT_BUY",
    limitPrice: { value: 50_000_000n },   // rao of TAO per alpha; the trigger defaults to it
    maxSlippage: 0.02,
    expiresAt: new Date(Date.now() + 7 * 24 * 3600_000),   // optional: the service picks a default
  },
  signer: signInstruction,
});
```

| `limit.type` | What it does | Amount |
| --- | --- | --- |
| `LIMIT_BUY` | Buys alpha when its price falls to `triggerPrice`, no worse than `limitPrice`. | `source.amount` (TAO) |
| `TAKE_PROFIT`, `STOP_LOSS` | Sells alpha when its price rises / falls to `triggerPrice`. | `source.amount` (alpha) |
| `LIMIT_BUY` + `stopLoss` / `takeProfit` | A linked plan: the buy, then exits on what it buys. | `source.amount` (TAO) |
| `MARKET_BUY` + `stopLoss` / `takeProfit` | Buys now, with the same exits. | `source.amount` (TAO) |
| `PROFIT_LOCK` + `stopLoss` / `takeProfit` | Exits on a stake you already hold. The service sizes it. | none |

USD triggers: give `triggerPrice: { value, currency: "USD" }` (USD per alpha × 1e9) and leave out `limitPrice` and `maxSlippage`; the service fills at any price. On `MARKET_BUY` / `PROFIT_LOCK`, `currency: "USD"` makes the exits fire on the USD price. The environment must enable `USD_TRIGGER`.

`stopLoss` and `takeProfit` are `{ percentage }`, a fraction (`0.1` is 10%) off the entry price. Which types an environment accepts is server config: a disabled one answers 422. A limit instruction is `RAW`: sign the bytes, or `<Bytes>` + `blake2_256(bytes)` + `</Bytes>` (what a browser extension's `signRaw` produces over the hash).

**Plans sign one component at a time.** Registering the first signature answers `PENDING_SIGNATURES` with the next instruction in `order.nextSignature`; `submitAuthored` and `placeLimitOrder` call your `signer` again for each component until the plan is `OPEN`. `onComponentSigned(order, signed)` reports progress, and the signer's `context.component` (`{ signed, plan }`) says which component it is signing. The SDK signs only what the request asked for: one `RAW` component per exit leg after the entry (a Profit Lock's first leg is its first signature). Anything else throws `UnexpectedResponseError` before signing. Unsigned plans expire after a few minutes. To finish one by hand, `getOrder` it and pass its `nextSignature` with the signature to `submitComponent`.

The authored order shows what the service resolved: the default expiry and each exit's `targetPrice`. A limit quote carries `rate` and `priceImpact` instead of `amount`, so `getQuote` is for market orders only.

## Cross-chain swaps

A swap between an EVM chain (`urn:eip155:<chainId>:native` or `:<erc20>`) and Bittensor, either way. It uses the same calls as a market order; the service treats any pair with an `eip155` leg as cross-chain. Exact input only (`source.amount`).

```ts
// EVM chain → Bittensor: an EVM wallet signs in with SIWE and sends each step itself.
const auth = createWalletAuth({ authBaseUrl, address: evmAddress, walletType: "ETH", sign: signSiwe });
const order = await client.placeMarketOrder({
  signerAddress: evmAddress,
  source: { currency: `urn:eip155:11155111:${usdc}`, amount: 1_000_000n },   // 1 USDC (6 decimals)
  destination: { currency: "urn:bittensor:testnet:native", account: coldkey },   // alpha: also `address: hotkey`
  signer: sendEvmStep,   // send the tx, wait for a successful receipt, return { type: "evm_tx_hash", value: hash }
});

// Bittensor → EVM chain: one signed extrinsic (batchAll of evm.call), as for a market order.
await client.placeMarketOrder({
  signerAddress: coldkey,
  source: { currency: "urn:bittensor:testnet:native", amount: 10_000_000n },
  destination: { currency: "urn:eip155:11155111:native", address: evmReceiver },
  signer: signInstruction,
});
```

- `signSiwe` gets the challenge bytes: the UTF-8 text of a SIWE message the service built. `personal_sign` the text.
- From an EVM chain an ERC-20 takes two steps, `approve` then `open`; a native coin takes `open` only. Each is an `EVM_TRANSACTION` instruction (`{ chainId, to, data, value }`). Throw from the signer if a step reverts.
- **Authoring is not a dry run here:** the service holds the order as `PENDING_SIGNATURES` (from Bittensor, also the account's nonce). `authored.orderId` is its id: cancel it if you never sign. `getQuote` uses `POST /orders/v2/quote` for these pairs and opens nothing; its result carries `validUntil`.
- **Deadlines:** `open` mined after the order's fill deadline (about 5 minutes after authoring) reverts and still costs gas. The SDK reads the deadline from the `open` calldata and throws `SigningExpiredError` without sending once it is closer than `deadlineMarginMs` (default 60 s); `approve` is refused past the quote's `validUntil`. The check runs before the wallet prompt: a confirmation slower than the margin can still land `open` late, so keep the margin above your wallet's usual confirmation time. A Bittensor source must be signed within 60 s of authoring (the service answers 409 `signing-expired`).
- `resumeCrossChain(orderId, { signer })` sends the step left after a page was closed mid-way, under the same deadline guard.
- **A sent transaction is never resent.** If the wallet broadcast a step but the receipt wait or the register call failed, the SDK throws `CrossChainStepError` with its `txHash`: do not cancel; call `error.retry()` (or `resumeCrossChain(orderId, { signer, txHash })` after a reload) to post that hash. The signer should return the mined hash (a sped-up replacement's), reject a cancelled one, and throw an error with `txHash` when it sent but could not confirm.
- Pairs: an EVM leg against a leg on another network, so Bittensor ↔ another EVM chain, or EVM ↔ EVM across networks (Ethereum ↔ Subtensor EVM 964, Sepolia ↔ 945). The receiver of an EVM destination goes in `destination.address`. Bittensor and its own Subtensor EVM are one network: the service answers those pairs `422 same_chain`.
- Statuses: `OPEN` → `SUBMITTED` → `FILLED` or `REFUNDED`; `FAILED` with the event's `failureReason` (`tx_not_found`, `tx_mismatch`, `evm_call_failed`). Cancel only while `PENDING_SIGNATURES`. List them with `listOrders({ orderCategory: "CROSS_CHAIN" })`, with the token of the wallet that signed.

## Activity

`listTransactions` returns the account's activity: its order-service orders and its other on-chain transactions (transfers, stakes made elsewhere), newest first. The account must be the token's wallet.

```ts
let page = await client.listTransactions(coldkey, { type: "swaps", netuid: 64, limit: 20 });
while (page.nextCursor) page = await client.listTransactions(coldkey, { cursor: page.nextCursor });
```

A row from this service links to its order (`_links.order`). Rows appear once the chain history has them, so a just-placed order shows in `listOrders` first.

## Playground

`playground/` is a local web app that drives this SDK from source against dev or production: connect a seed phrase (kept in memory only) or any Polkadot extension, place market, limit and cross-chain orders (with an EVM wallet next to it), and watch the order history update. See [playground/README.md](playground/README.md).

## Errors

Failures throw one of five classes:

| Class | When |
| --- | --- |
| `OrderServiceError` | The service answered with a problem (RFC 9457). Has `status`, `code`, `problem` (with `field` for a bad input) and `requestId`. |
| `OrderServiceNetworkError` | No usable response: a network failure, a timeout, or an error that did not come from the service, such as the gateway rejecting a token. Has `status` when a response arrived. |
| `PreflightError` | The authored order failed a pre-flight check, so the SDK did not ask for a signature. Has `warnings`. |
| `UnexpectedResponseError` | The service answered 2xx with something the SDK cannot act on: a missing `X-Provenance-Token`, instruction or link, or a plan asking to sign more components than the order has exit legs, or a component that is not a `RAW` limit order. Nothing more is signed. |
| `AuthenticationError` | Login, refresh or token exchange failed. `code` is `UNAUTHORIZED`, `HTTP_ERROR`, `NETWORK_ERROR` or `PROTOCOL`; `oauthError` carries the exchange's OAuth code. |

`OrderServiceError.code` is the last segment of the problem type:

| `code` | Status | Meaning |
| --- | --- | --- |
| `invalid-request` | 422 (400 for an unreadable body) | A field is wrong or missing, including a required `limitPrice`; see `problem.field`. |
| `invalid-address` | 422 | An address is not valid SS58. |
| `unsupported-swap`, `same-asset` | 422 | The pair is not supported. |
| `invalid-provenance` | 403 | The provenance token does not match the order, or was already used. Author again. |
| `preflight-failed` | 422 | The order failed a pre-flight check when it was registered; see `problem.errors`. Nothing was submitted. |
| `invalid-signature` | 422 | The signature does not verify, or the call or era differs from what was authored. |
| `forbidden` | 403 | The token's `username` is not the order's `signerAddress`. |
| `idempotency-conflict` | 409 | The idempotency key was used with a different order. |
| `order-not-found` | 404 | No such order for this wallet. |
| `cancel-not-allowed` | 409 | The order is no longer `OPEN`. |
| `chain-unavailable`, `store-unavailable` | 503 | A dependency is down. Retry later. |
| `internal-error` | 500 | Unexpected. Report the `requestId`. |

```ts
try {
  await client.placeMarketOrder({ ... });
} catch (e) {
  if (e instanceof OrderServiceError && e.code === "invalid-request") show(`${e.problem.field}: ${e.problem.detail}`);
  else if (e instanceof OrderServiceError && e.status === 503) retryLater();
  else throw e;
}
```

Amount and limit arguments are checked before any request is sent, and throw a `RangeError` if they are not non-negative integers.

## Configuration

```ts
new OrderServiceClient({
  baseUrl: "https://api.tao.com",      // the service origin, default production; routes live under /orders/v2
  auth: () => walletAuth.getToken(),   // a token string, or a function called on every request
  network: "mainnet",                  // "mainnet" (default) or "testnet": picks URNs for the Root helpers
  hotkey: myValidatorHotkey,           // used for an alpha leg that has no `address`
  timeoutMs: 30_000,                   // per request, default 30s
  fetch: customFetch,                  // defaults to the global fetch
});
```

Every option is optional. Out of the box the client and `createWalletAuth` talk to production (`https://api.tao.com`, exported as `DEFAULT_BASE_URL` and `DEFAULT_AUTH_BASE_URL`) on mainnet. For testnet, override all three:

```ts
const walletAuth = createWalletAuth({ authBaseUrl: "https://api.dev.tao.com", address, sign });
const client = new OrderServiceClient({ baseUrl: "https://api.dev.tao.com", network: "testnet", auth: () => walletAuth.getToken() });
```

## License

MIT
