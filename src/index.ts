export { OrderServiceClient } from "./client.js";
export type { Network, OrderServiceClientOptions } from "./client.js";
export { TAO_COM_VALIDATOR_HOTKEYS } from "./hotkeys.js";
export {
  AuthenticationError,
  OrderServiceError,
  OrderServiceNetworkError,
  PreflightError,
  CrossChainStepError,
  SigningExpiredError,
  UnexpectedResponseError,
} from "./errors.js";
export { createWalletAuth } from "./auth.js";
export { isCrossChain, openFillDeadline } from "./cross-chain.js";
export type { ChallengeSigner, DelegateOptions, WalletAuth, WalletAuthOptions } from "./auth.js";
export { ACCESS_TOKEN_TYPE, exchangeToken, TOKEN_EXCHANGE_GRANT } from "./token-exchange.js";
export type { DelegateToken, TokenExchangeOptions } from "./token-exchange.js";
export type { Problem } from "./errors.js";
export { DEFAULT_AUTH_BASE_URL, DEFAULT_BASE_URL } from "./http.js";
export type { AuthSource, FetchLike } from "./http.js";
export { feesInCurrency, feesUsd, netAfterFees } from "./fees.js";
export { RAO, ROOT_PRICE, spotPrice } from "./slippage.js";
// `export *` rather than `export type *`: the funds-safety Semgrep cannot parse the latter.
export * from "./types.js";
