// The EVM side of cross-chain swaps: a wallet that signs in with SIWE and sends the EVM steps the
// service authors, and read-only balance reads. Testnet chains only (Sepolia, Arbitrum Sepolia,
// Subtensor EVM testnet 945).

import type { ChallengeSigner, InstructionSigner } from "@tao.com/orders-sdk";
import { blake2AsU8a, decodeAddress, encodeAddress } from "@polkadot/util-crypto";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  erc20Abi,
  getAddress,
  http,
  toHex,
  type Account,
  type Chain,
  type EIP1193Provider,
  type Hex,
  type PublicClient,
} from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { arbitrumSepolia, sepolia } from "viem/chains";

export const subtensorEvmTestnet = defineChain({
  id: 945,
  name: "Subtensor EVM testnet",
  nativeCurrency: { name: "TAO", symbol: "TAO", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet.prod.tao.com"] } },
});

export const CHAINS: Record<number, Chain> = {
  [sepolia.id]: sepolia,
  [arbitrumSepolia.id]: arbitrumSepolia,
  [subtensorEvmTestnet.id]: subtensorEvmTestnet,
};

export function txLink(chainId: number, hash: string): string | undefined {
  const explorer = CHAINS[chainId]?.blockExplorers?.default.url;
  return explorer !== undefined ? `${explorer}/tx/${hash}` : undefined;
}

const publics = new Map<number, PublicClient>();
export function publicClient(chainId: number): PublicClient {
  let client = publics.get(chainId);
  if (client === undefined) {
    const chain = CHAINS[chainId];
    if (chain === undefined) throw new Error(`Chain ${chainId} is not one the playground knows`);
    client = createPublicClient({ chain, transport: http() }) as PublicClient;
    publics.set(chainId, client);
  }
  return client;
}

/** Native balance (`token` undefined) or an ERC-20 balance, in base units. */
export function evmBalance(chainId: number, address: string, token?: string): Promise<bigint> {
  const client = publicClient(chainId);
  return token === undefined
    ? client.getBalance({ address: getAddress(address) })
    : client.readContract({ address: getAddress(token), abi: erc20Abi, functionName: "balanceOf", args: [getAddress(address)] });
}

// ---- wallet ----------------------------------------------------------------

export interface EvmWallet {
  address: string;
  label: string;
  signChallenge: ChallengeSigner;
  /** Sends an EVM_TRANSACTION step, waits for a successful receipt, returns its hash. */
  signInstruction: InstructionSigner;
}

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

/** The service's SIWE text arrives as the challenge bytes: sign it as text (EIP-191). */
const siwe = (message: Uint8Array) => new TextDecoder().decode(message);

/** Sends a step with `send`, then waits for the receipt: a reverted approve must stop the order. */
function stepSender(send: (chain: Chain, tx: { to: Hex; data: Hex; value: bigint }) => Promise<Hex>): InstructionSigner {
  return async (instruction) => {
    if (instruction.type !== "EVM_TRANSACTION") throw new Error(`The EVM wallet cannot sign ${instruction.type}`);
    const { chainId, to, data, value } = instruction.payload;
    const chain = CHAINS[chainId];
    if (chain === undefined) throw new Error(`Chain ${chainId} is not one the playground knows`);
    const hash = await send(chain, { to: getAddress(to), data: data as Hex, value: BigInt(value) });
    let replaced: string | undefined;
    let receipt;
    try {
      receipt = await publicClient(chainId).waitForTransactionReceipt({
        hash,
        timeout: 600_000,
        // A sped-up transaction is the same call; a cancelled one is a no-op that must not count.
        onReplaced: (r) => void (replaced = r.reason),
      });
    } catch (cause) {
      // Sent, but unconfirmed: the SDK keeps this hash so it is posted again, never resent.
      throw Object.assign(new Error(`Transaction ${hash} was sent but not confirmed`, { cause }), { txHash: hash });
    }
    if (replaced !== undefined && replaced !== "repriced") throw new Error(`Transaction ${hash} was ${replaced} in the wallet`);
    if (receipt.status !== "success") throw new Error(`Transaction ${receipt.transactionHash} reverted on chain ${chainId}`);
    return { type: "evm_tx_hash", value: receipt.transactionHash };
  };
}

/**
 * A private key, or a mnemonic (its first EVM account, m/44'/60'/0'/0/0, so one testnet seed serves
 * both wallets), held in memory only.
 */
export function keyWallet(secret: string): EvmWallet {
  const text = secret.trim();
  const account: Account = /\s/.test(text)
    ? mnemonicToAccount(text.split(/\s+/).join(" "))
    : privateKeyToAccount((text.startsWith("0x") ? text : `0x${text}`) as Hex);
  return {
    address: account.address,
    label: "private key",
    signChallenge: (message) => account.signMessage!({ message: siwe(message) }),
    signInstruction: stepSender((chain, tx) =>
      createWalletClient({ account, chain, transport: http() }).sendTransaction({ ...tx, account, chain }),
    ),
  };
}

/** The injected EIP-1193 wallet (MetaMask, the TAO.com extension). It is switched to each step's chain. */
export async function injectedWallet(): Promise<EvmWallet> {
  const provider = window.ethereum;
  if (provider === undefined) throw new Error("No injected EVM wallet (window.ethereum)");
  const [address] = (await provider.request({ method: "eth_requestAccounts" })) as Hex[];
  if (address === undefined) throw new Error("The wallet shared no account");
  const switchTo = async (chain: Chain) => {
    try {
      await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: toHex(chain.id) }] });
    } catch (e) {
      if ((e as { code?: number }).code !== 4902) throw e;
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: toHex(chain.id),
            chainName: chain.name,
            nativeCurrency: chain.nativeCurrency,
            rpcUrls: [...chain.rpcUrls.default.http],
          },
        ],
      });
    }
  };
  return {
    address: getAddress(address),
    label: "injected",
    signChallenge: (message) =>
      provider.request({ method: "personal_sign", params: [toHex(siwe(message)), address] }) as Promise<string>,
    signInstruction: stepSender(async (chain, tx) => {
      await switchTo(chain);
      return createWalletClient({ account: address, chain, transport: custom(provider) }).sendTransaction({
        ...tx,
        account: address,
        chain,
      });
    }),
  };
}

// ---- ss58 → EVM addresses --------------------------------------------------

/**
 * What a Bittensor-source order uses on Subtensor EVM: `source`, the first 20 bytes of the
 * account's public key (the settler's `user`, where a refund lands), and `mirror`, the SS58 account
 * that holds the H160's TAO. Same derivation as order-service `ss58-address.ts`.
 */
export function ss58EvmAddresses(ss58: string): { source: string; mirror: string } {
  const h160 = decodeAddress(ss58).slice(0, 20);
  const prefixed = new Uint8Array([...new TextEncoder().encode("evm:"), ...h160]);
  return { source: getAddress(toHex(h160)), mirror: encodeAddress(blake2AsU8a(prefixed), 42) };
}
