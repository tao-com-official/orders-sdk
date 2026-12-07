/**
 * tao.com validator hotkeys (SS58). Never applied automatically: pass one as `hotkey`
 * (or as the alpha leg `address`) to opt in.
 */
export const TAO_COM_VALIDATOR_HOTKEYS = {
  mainnet: "5HK5tp6t2S59DywmHRWPBVJeJ86T61KjurYqeooqj8sREpeN",
  testnet: "5HDmsjdFG53WG7WHjnS1HW6Eymz1BR6zgAhxXHMERFczeaAt",
} as const;

/** Testnet validator the playground and e2e suite stake with. Not exported from the package index. */
export const E2E_HOTKEY = "5CMHJBjpSCQv5r6V5cDKe8wLoJ8SGdkj9bPtw5gsPE5ENzL1";

/**
 * Testnet ERC-20s of the dev cross-chain solver (tao-intents-smart-contracts registry `tokens`),
 * lowercase as the token registry lists them. For the playground; not exported from the package index.
 */
export const TESTNET_CROSS_CHAIN_TOKENS = {
  sepoliaUsdc: "0xe1487a31f96b4bb0013972bedc0e39f2fab7c500",
  arbitrumSepoliaUsdc: "0xc14e25332cf9a8628ea7fcac0efeea0e7ef659b6",
  subtensorEvmTestnetUsdc: "0x8330843ad094dfc5b22674630c3aea408c03425d",
  subtensorEvmTestnetWtao: "0x46ca12c03f61336aa9c45be7d4299e7456b07e79",
} as const;
