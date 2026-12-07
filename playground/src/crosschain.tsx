// Cross-chain tab: every swap between the dev solver's EVM chains (Sepolia, Arbitrum Sepolia,
// Subtensor EVM 945) and Bittensor testnet, both ways, from an EVM wallet (approve → open) and from
// a Bittensor wallet (one batchAll(evm.call …) extrinsic). Order data comes from the SDK; the chain
// reads are only the sender's balance before and the receiver's balance before and after.

import {
  CrossChainStepError,
  createWalletAuth,
  openFillDeadline,
  OrderServiceClient,
  TERMINAL_ORDER_STATUSES,
  type InstructionSigner,
  type Order,
  type OrderLegInput,
  type Quote,
} from "@tao.com/orders-sdk";
import { useCallback, useEffect, useRef, useState } from "react";

import { TESTNET_CROSS_CHAIN_TOKENS as T } from "../../src/hotkeys";

import { walletBalances } from "./chain";
import { evmBalance, injectedWallet, keyWallet, ss58EvmAddresses, txLink, type EvmWallet } from "./evm";
import { errorText, Json, saved, save, type Session } from "./forms";

export interface EvmSession {
  client: OrderServiceClient;
  wallet: EvmWallet;
}

// ---- assets ----------------------------------------------------------------

interface Asset {
  id: string;
  label: string;
  /** Alpha: built from the netuid. */
  urn: (netuid: number) => string;
  decimals: number;
  /** EVM assets: the chain, and the ERC-20 (none for the native coin). */
  chainId?: number;
  token?: string;
}

const evm = (id: string, label: string, chainId: number, decimals: number, token?: string): Asset => ({
  id,
  label,
  chainId,
  decimals,
  urn: () => `urn:eip155:${chainId}:${token ?? "native"}`,
  ...(token !== undefined ? { token } : {}),
});

// URNs as the dev token registry lists them (lowercase addresses: the service matches exactly).
// ponytail: decimals are static (USDC 6 everywhere); read them on chain if a token differs.
export const ASSETS: Asset[] = [
  evm("sep-eth", "Sepolia ETH", 11155111, 18),
  evm("sep-usdc", "Sepolia USDC", 11155111, 6, T.sepoliaUsdc),
  evm("arb-eth", "Arb Sepolia ETH", 421614, 18),
  evm("arb-usdc", "Arb Sepolia USDC", 421614, 6, T.arbitrumSepoliaUsdc),
  evm("945-tao", "945 TAO", 945, 18),
  evm("945-usdc", "945 USDC", 945, 6, T.subtensorEvmTestnetUsdc),
  evm("945-wtao", "945 wTAO", 945, 18, T.subtensorEvmTestnetWtao),
  { id: "tao", label: "Bittensor TAO", urn: () => "urn:bittensor:testnet:native", decimals: 9 },
  { id: "alpha", label: "Bittensor Alpha", urn: (n) => `urn:bittensor:testnet:alpha:${n}`, decimals: 9 },
];
const asset = (id: string) => ASSETS.find((a) => a.id === id)!;

/** Label and decimals of a URN, for lists that only carry the URN. */
export function assetOf(urn: string): { label: string; decimals: number } | undefined {
  const alpha = /^urn:bittensor:[^:]+:alpha:(\d+)$/.exec(urn);
  if (alpha !== null) return { label: `α${alpha[1]}`, decimals: 9 };
  return ASSETS.find((a) => a.id !== "alpha" && a.urn(0) === urn);
}

export function toUnits(text: string, decimals: number): bigint {
  const match = new RegExp(`^(\\d*)(?:\\.(\\d{0,${decimals}}))?$`).exec(text.trim());
  if (match === null || text.trim() === "" || text.trim() === ".") throw new Error(`Not an amount with ${decimals} decimals: "${text}"`);
  return BigInt(match[1] || "0") * 10n ** BigInt(decimals) + BigInt((match[2] ?? "").padEnd(decimals, "0"));
}

export function fromUnits(value: bigint | string | undefined, decimals: number): string {
  if (value === undefined) return "";
  const v = BigInt(value);
  const sign = v < 0n ? "-" : "";
  const padded = (v < 0n ? -v : v).toString().padStart(decimals + 1, "0");
  return `${sign}${padded.slice(0, -decimals)}.${padded.slice(-decimals)}`.replace(/\.?0+$/, "");
}

// ---- presets ---------------------------------------------------------------

interface Preset {
  name: string;
  from: string;
  to: string;
  amount: string;
}

/**
 * The matrix agreed for the dev rollout: every direction and both signing models. Amounts are about
 * $10 each, as quoted on dev on 2026-12-01: the solver's ~$0.7 gas fee takes 2-5% there, but a third
 * of a $1 swap, and tiny Alpha amounts are refused or fail in the quoter. α amounts are for netuid 1.
 */
const PRESETS: Preset[] = [
  { name: "1 · Sepolia ETH → TAO", from: "sep-eth", to: "tao", amount: "0.006" },
  { name: "2 · Sepolia USDC → TAO", from: "sep-usdc", to: "tao", amount: "10" },
  { name: "3 · Sepolia ETH → Alpha", from: "sep-eth", to: "alpha", amount: "0.006" },
  { name: "4a · Arb Sepolia ETH → TAO", from: "arb-eth", to: "tao", amount: "0.006" },
  { name: "4b · Arb Sepolia USDC → Alpha", from: "arb-usdc", to: "alpha", amount: "10" },
  // EVM ↔ EVM across networks (order-service D1 amendment): Subtensor EVM 945 and back. A swapped
  // source needs a USD reference (TAO sold on 945, a TAO output or a USDC output), so wTAO goes to USDC.
  // 945 ↔ Bittensor is one network (`same_chain`): not a preset.
  { name: "5 · 945 TAO → Sepolia ETH", from: "945-tao", to: "sep-eth", amount: "0.06" },
  { name: "6 · 945 USDC → Sepolia USDC", from: "945-usdc", to: "sep-usdc", amount: "10" },
  { name: "7 · 945 wTAO → Arb Sepolia USDC", from: "945-wtao", to: "arb-usdc", amount: "0.06" },
  { name: "7b · Sepolia ETH → 945 TAO", from: "sep-eth", to: "945-tao", amount: "0.006" },
  { name: "7c · Sepolia USDC → 945 USDC", from: "sep-usdc", to: "945-usdc", amount: "10" },
  { name: "8 · TAO (ss58) → Sepolia ETH", from: "tao", to: "sep-eth", amount: "0.06" },
  { name: "9 · TAO (ss58) → Arb Sepolia USDC", from: "tao", to: "arb-usdc", amount: "0.06" },
  { name: "10 · Alpha (ss58) → Sepolia ETH", from: "alpha", to: "sep-eth", amount: "60" },
];

// ---- balances --------------------------------------------------------------

interface Holder {
  asset: Asset;
  netuid: number;
  /** EVM address, or the SS58 coldkey. */
  owner: string;
  /** Alpha: the hotkey the stake sits on. */
  hotkey?: string;
}

async function balanceOf(session: Session, h: Holder): Promise<bigint> {
  if (h.asset.chainId !== undefined) return evmBalance(h.asset.chainId, h.owner, h.asset.token);
  const { free, stakes } = await walletBalances(session.rpc, h.owner);
  if (h.asset.id === "tao") return free;
  return stakes.filter((s) => s.netuid === h.netuid && s.hotkey === h.hotkey).reduce((sum, s) => sum + s.stake, 0n);
}

// ---- runs ------------------------------------------------------------------

interface Run {
  id: string;
  name: string;
  from: string;
  to: string;
  amount: string;
  /** Whose client owns the order. */
  owner: "evm" | "ss58";
  receiver: Holder & { assetId: string };
  quoted?: string;
  before?: string;
  after?: string;
  status: string;
  steps: string[];
  /** An EVM step sent but not recorded by the service: post this hash again, never cancel or resend. */
  sentHash?: string;
  startedAt: number;
  endedAt?: number;
  error?: string;
}

const RUNS_KEY = "crosschain.runs";
const loadRuns = (): Run[] => {
  try {
    return (JSON.parse(saved(RUNS_KEY, "[]")) as Run[]).map((r) => ({ ...r, receiver: { ...r.receiver, asset: asset(r.receiver.assetId) } }));
  } catch {
    return [];
  }
};
const storeRuns = (runs: Run[]) =>
  save(RUNS_KEY, JSON.stringify(runs.map(({ receiver: { asset: _, ...receiver }, ...r }) => ({ ...r, receiver }))));

const ok = (r: Run) => r.status === "FILLED" && r.before !== undefined && r.after !== undefined && BigInt(r.after) > BigInt(r.before);

// ---- EVM connect -----------------------------------------------------------

function EvmConnect({ session, onEvm }: { session: Session; onEvm: (evm: EvmSession) => void }) {
  const [method, setMethod] = useState(saved("evm.method", "key"));
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const connect = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const wallet = method === "key" ? keyWallet(key) : await injectedWallet();
      // Same service and request log as the Bittensor session; only the wallet and its token differ.
      const { baseUrl, fetch } = session.http;
      const auth = createWalletAuth({ authBaseUrl: baseUrl, address: wallet.address, walletType: "ETH", sign: wallet.signChallenge, fetch });
      await auth.getToken();
      const client = new OrderServiceClient({ baseUrl, network: session.network, auth: () => auth.getToken(), fetch, hotkey: session.hotkey });
      save("evm.method", method);
      setKey("");
      onEvm({ client, wallet });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <fieldset>
      <legend>EVM wallet (SIWE)</legend>
      <div className="row">
        <label className="field">
          <span>Wallet</span>
          <select value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="key">Private key or mnemonic</option>
            <option value="injected">Injected (MetaMask, TAO.com)</option>
          </select>
        </label>
        {method === "key" && (
          <label className="field wide">
            <span>Private key or mnemonic (memory only, testnet wallets only)</span>
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} />
          </label>
        )}
      </div>
      <button className="primary" disabled={busy} onClick={() => void connect()}>
        {busy ? "Signing in…" : "Connect EVM wallet"}
      </button>
      {error !== undefined && <pre className="error">{error}</pre>}
    </fieldset>
  );
}

// ---- tab -------------------------------------------------------------------

export function CrossChainForm({
  session,
  evm: evmSession,
  onEvm,
  onPlaced,
}: {
  session: Session;
  evm: EvmSession | undefined;
  onEvm: (evm: EvmSession | undefined) => void;
  onPlaced: () => void;
}) {
  const [from, setFrom] = useState("sep-eth");
  const [to, setTo] = useState("tao");
  const [amount, setAmount] = useState("0.001");
  const [netuid, setNetuid] = useState(saved("crosschain.netuid", "1"));
  const [hotkey, setHotkey] = useState(session.hotkey);
  const [receiverText, setReceiverText] = useState("");
  const [preset, setPreset] = useState<string>();
  const [quote, setQuote] = useState<Quote>();
  const [senderBalance, setSenderBalance] = useState<{ gas?: bigint; input: bigint }>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [runs, setRuns] = useState<Run[]>(loadRuns);
  // The run being placed: its steps belong to place(), so Runs offers no Continue or Cancel for it.
  const [placing, setPlacing] = useState<string>();
  // `CrossChainStepError.retry` per run, while this page lives (it can re-post a first step too).
  const retries = useRef(new Map<string, () => Promise<Order>>());
  const [now, setNow] = useState(Date.now());

  useEffect(() => storeRuns(runs), [runs]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  if (session.network !== "testnet") {
    return <p className="muted">Cross-chain swaps are enabled on dev (testnet) only.</p>;
  }

  const src = asset(from);
  const dst = asset(to);
  const n = Number(netuid);
  const fromEvm = src.chainId !== undefined;
  const ss58 = session.wallet.address;
  const evmAddress = evmSession?.wallet.address;
  // The receiver is on the destination's side: a Bittensor coldkey (this SS58 account by default) or
  // a 0x address (the EVM wallet by default, also for EVM → EVM).
  const toEvm = dst.chainId !== undefined;
  const receiver = receiverText.trim() || (toEvm ? (evmAddress ?? "") : ss58);
  const derived = fromEvm ? undefined : ss58EvmAddresses(ss58);

  const legs = (): { source: OrderLegInput & { amount: bigint }; destination: OrderLegInput } => ({
    source: {
      currency: src.urn(n),
      amount: toUnits(amount, src.decimals),
      ...(src.id === "alpha" ? { address: hotkey } : {}),
    },
    destination: {
      currency: dst.urn(n),
      // A Bittensor destination: the coldkey in `account`, an Alpha hotkey in `address`.
      // An EVM destination (from Bittensor or another EVM chain): the 0x receiver in `address`.
      ...(toEvm ? { address: receiver } : { account: receiver, ...(dst.id === "alpha" ? { address: hotkey } : {}) }),
    },
  });

  const pick = (p: Preset) => {
    setPreset(p.name);
    setFrom(p.from);
    setTo(p.to);
    setAmount(p.amount);
    setQuote(undefined);
    setSenderBalance(undefined);
    setError(undefined);
  };

  const act = async (label: string, action: () => Promise<void>) => {
    setBusy(label);
    setError(undefined);
    try {
      await action();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(undefined);
    }
  };

  const checkSender = async () => {
    const owner = fromEvm ? evmAddress : ss58;
    if (owner === undefined) throw new Error("Connect the EVM wallet first");
    const input = await balanceOf(session, { asset: src, netuid: n, owner, hotkey });
    const gas = src.token !== undefined ? await evmBalance(src.chainId!, owner) : undefined;
    setSenderBalance({ input, ...(gas !== undefined ? { gas } : {}) });
  };

  // Cross-chain is an EVM leg against a leg on another network. Bittensor and its Subtensor EVM
  // (945) are one network: the service answers those pairs `same_chain` (order-service D1 amendment).
  const assertPair = () => {
    const network = (a: Asset) => a.chainId ?? 945;
    if (src.chainId === undefined && dst.chainId === undefined) throw new Error("One side must be an EVM asset");
    if (network(src) === network(dst)) throw new Error("Both sides are on one network: not a cross-chain swap");
  };

  const getQuote = () =>
    act("Quoting", async () => {
      assertPair();
      const client = evmSession?.client ?? session.client;
      setQuote(await client.getQuote({ signerAddress: fromEvm ? (evmAddress ?? "") : ss58, ...legs() }));
      await checkSender();
    });

  const update = (id: string, change: (r: Run) => Run) => setRuns((all) => all.map((r) => (r.id === id ? change(r) : r)));
  const note = (id: string, step: string) => update(id, (r) => ({ ...r, steps: [...r.steps, `${new Date().toLocaleTimeString()} ${step}`] }));

  /** Wraps a signer so each EVM step shows up in the run's timeline. */
  const traced = (id: () => string, signer: InstructionSigner): InstructionSigner => async (instruction, context) => {
    const what =
      instruction.type === "EVM_TRANSACTION"
        ? `${openFillDeadline(instruction.payload.data) !== undefined ? "open" : "approve"} on ${instruction.payload.chainId}`
        : "batchAll(evm.call) extrinsic";
    note(id(), `signing ${what}…`);
    const signed = await signer(instruction, context);
    const link = instruction.type === "EVM_TRANSACTION" ? txLink(instruction.payload.chainId, signed.value) : undefined;
    note(id(), `${what}: ${signed.type === "evm_tx_hash" ? `mined ${signed.value}${link !== undefined ? ` ${link}` : ""}` : "signed"}`);
    return signed;
  };

  const place = () =>
    act("Placing", async () => {
      assertPair();
      if (fromEvm && evmSession === undefined) throw new Error("Connect the EVM wallet first");
      if (receiver === "") throw new Error("No receiver");
      const client = fromEvm ? evmSession!.client : session.client;
      const signer = fromEvm ? evmSession!.wallet.signInstruction : session.wallet.signInstruction;
      const holder = { asset: dst, assetId: dst.id, netuid: n, owner: receiver, hotkey };
      const before = await balanceOf(session, holder);
      // Author and sign back to back: a Bittensor-source order must be signed within 60 s.
      const authored = await client.authorOrder({ signerAddress: fromEvm ? evmSession!.wallet.address : ss58, ...legs() });
      const id = authored.orderId ?? crypto.randomUUID();
      const quoted = authored.quotes?.[0]?.amount?.[0]?.value;
      setRuns((all) => [
        {
          id,
          name: preset ?? "custom",
          from,
          to,
          amount,
          owner: fromEvm ? "evm" : "ss58",
          receiver: holder,
          ...(quoted !== undefined ? { quoted } : {}),
          before: before.toString(),
          status: "PENDING_SIGNATURES",
          steps: [`${new Date().toLocaleTimeString()} authored ${id}, quote valid until ${authored.quotes?.[0]?.validUntil ?? "?"}`],
          startedAt: Date.now(),
        },
        ...all,
      ]);
      setPlacing(id);
      try {
        const order = await client.submitAuthored(authored, {
          signer: traced(() => id, signer),
          onComponentSigned: (o) => note(id, `registered → ${o.status}`),
        });
        note(id, `registered → ${order.status}`);
        update(id, (r) => ({ ...r, status: order.status }));
      } catch (e) {
        note(id, `stopped: ${errorText(e)}`);
        if (e instanceof CrossChainStepError) retries.current.set(id, e.retry);
        update(id, (r) => ({ ...r, error: errorText(e), ...(e instanceof CrossChainStepError ? { sentHash: e.txHash } : {}) }));
        throw e;
      } finally {
        setPlacing(undefined);
        onPlaced();
      }
    });

  const clientOf = (r: Run) => (r.owner === "evm" ? evmSession?.client : session.client);

  return (
    <section>
      {evmSession === undefined ? (
        <EvmConnect session={session} onEvm={onEvm} />
      ) : (
        <p className="muted">
          EVM: {evmSession.wallet.label} <code>{evmSession.wallet.address}</code> <button onClick={() => onEvm(undefined)}>Disconnect</button>
        </p>
      )}

      <fieldset>
        <legend>Presets</legend>
        <div className="presets">
          {PRESETS.map((p) => {
            const last = runs.find((r) => r.name === p.name);
            return (
              <button key={p.name} className={preset === p.name ? "active" : ""} onClick={() => pick(p)}>
                {p.name} {last === undefined ? "" : ok(last) ? "✓" : TERMINAL_ORDER_STATUSES.includes(last.status as never) || last.error ? "✗" : "…"}
              </button>
            );
          })}
        </div>
      </fieldset>

      <div className="row">
        <label className="field">
          <span>From</span>
          <select value={from} onChange={(e) => (setFrom(e.target.value), setPreset(undefined))}>
            {ASSETS.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Amount ({src.decimals} decimals)</span>
          <input value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <label className="field">
          <span>To</span>
          <select value={to} onChange={(e) => (setTo(e.target.value), setPreset(undefined))}>
            {ASSETS.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {(src.id === "alpha" || dst.id === "alpha") && (
        <div className="row">
          <label className="field">
            <span>Netuid</span>
            <input value={netuid} onChange={(e) => (setNetuid(e.target.value), save("crosschain.netuid", e.target.value))} />
          </label>
          <label className="field wide">
            <span>Hotkey</span>
            <input value={hotkey} onChange={(e) => setHotkey(e.target.value)} />
          </label>
        </div>
      )}
      <label className="field">
        <span>{`Receiver (${toEvm ? "0x" : "SS58 coldkey"}), default: your wallet on that side`}</span>
        <input value={receiverText} placeholder={receiver} onChange={(e) => setReceiverText(e.target.value)} />
      </label>
      {derived !== undefined && (
        <p className="muted">
          Bittensor source on Subtensor EVM: source/refund H160 <code>{derived.source}</code> · mirror <code>{derived.mirror}</code>.
          A refund is paid in USDC to that H160 on the origin chain.
        </p>
      )}

      <div className="row">
        <button disabled={busy !== undefined} onClick={() => void getQuote()}>
          Quote
        </button>
        <button className="primary" disabled={busy !== undefined} onClick={() => void place()}>
          {"Sign & place"}
        </button>
      </div>
      {busy !== undefined && <p className="muted">{busy}…</p>}
      {error !== undefined && <pre className="error">{error}</pre>}
      {quote !== undefined && (
        <div className="result">
          <p>
            Out: {quote.amount[0] !== undefined ? `${fromUnits(quote.amount[0].value, dst.decimals)} ${dst.label}` : "?"}
            {quote.validUntil !== undefined && ` · valid ${Math.max(0, Math.round((Date.parse(quote.validUntil) - now) / 1000))}s`}
          </p>
          {senderBalance !== undefined && (
            <p className={senderBalance.input < toUnits(amount, src.decimals) || senderBalance.gas === 0n ? "error" : "muted"}>
              Sender has {fromUnits(senderBalance.input, src.decimals)} {src.label}
              {senderBalance.gas !== undefined && ` · ${fromUnits(senderBalance.gas, 18)} gas coin`}
              {senderBalance.input < toUnits(amount, src.decimals) && ": not enough to send"}
              {senderBalance.gas === 0n && ": no gas"}
            </p>
          )}
          <Json value={quote.fees} />
        </div>
      )}

      <Runs
        runs={runs}
        session={session}
        clientOf={clientOf}
        now={now}
        evm={evmSession}
        setRuns={setRuns}
        note={note}
        update={update}
        placing={placing}
        retries={retries.current}
      />
    </section>
  );
}

// ---- results ---------------------------------------------------------------

function Runs(props: {
  runs: Run[];
  session: Session;
  evm: EvmSession | undefined;
  clientOf: (r: Run) => OrderServiceClient | undefined;
  now: number;
  setRuns: (change: (runs: Run[]) => Run[]) => void;
  note: (id: string, step: string) => void;
  update: (id: string, change: (r: Run) => Run) => void;
  placing: string | undefined;
  retries: Map<string, () => Promise<Order>>;
}) {
  const { runs, session, clientOf, now, update, note } = props;
  const [orders, setOrders] = useState<Record<string, Order>>({});
  const [open, setOpen] = useState<string>();
  const [trackId, setTrackId] = useState("");
  const [error, setError] = useState<string>();

  const polling = useRef(false);
  const poll = useCallback(async () => {
    // Balance reads on public RPCs can outlast the 5 s tick: never run two polls at once.
    if (polling.current) return;
    polling.current = true;
    try {
      await pollRuns();
    } finally {
      polling.current = false;
    }
  }, [runs, clientOf, session, update, note]); // eslint-disable-line react-hooks/exhaustive-deps

  const pollRuns = async () => {
    for (const r of runs) {
      const client = clientOf(r);
      if (client === undefined || r.endedAt !== undefined) continue;
      try {
        const order = await client.getOrder(r.id);
        setOrders((all) => ({ ...all, [r.id]: order }));
        if (order.status !== r.status) note(r.id, `status → ${order.status}`);
        if (TERMINAL_ORDER_STATUSES.includes(order.status)) {
          const after = await balanceOf(session, r.receiver);
          update(r.id, (x) => ({ ...x, status: order.status, after: after.toString(), endedAt: Date.now() }));
        } else if (order.status !== r.status) {
          update(r.id, (x) => ({ ...x, status: order.status }));
        }
      } catch (e) {
        // 404: the order never existed (authoring failed before it had an id): stop polling it.
        const gone = (e as { status?: number }).status === 404;
        update(r.id, (x) => ({ ...x, error: errorText(e), ...(gone ? { endedAt: Date.now() } : {}) }));
      }
    }
  };

  // Poll every 5 s while any run can still change.
  const live = runs.some((r) => r.endedAt === undefined);
  // The parent re-renders every second (countdowns), so the interval calls the latest poll through a ref.
  const pollRef = useRef(poll);
  pollRef.current = poll;
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => void pollRef.current(), 5000);
    return () => clearInterval(t);
  }, [live]);

  const act = async (action: () => Promise<unknown>) => {
    setError(undefined);
    try {
      await action();
      await poll();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const signerOf = (r: Run) => (r.owner === "evm" ? props.evm?.wallet.signInstruction : session.wallet.signInstruction);

  /** Continue is offered only while the pending step can still land before its deadline (60 s margin). */
  const deadlineOf = (id: string): number | undefined => {
    const next = orders[id]?.nextSignature?.instruction;
    if (next?.type !== "EVM_TRANSACTION") return undefined;
    return openFillDeadline(next.payload.data)?.getTime();
  };

  const track = () =>
    act(async () => {
      const id = trackId.trim();
      for (const [owner, client] of [["evm", props.evm?.client], ["ss58", session.client]] as const) {
        if (client === undefined) continue;
        try {
          const order = await client.getOrder(id);
          const dst = ASSETS.find((a) => a.id !== "alpha" && a.urn(0) === order.destination.currency) ?? asset("alpha");
          const netuid = Number(/alpha:(\d+)$/.exec(order.destination.currency)?.[1] ?? 0);
          const receiverOwner = order.destination.account ?? order.destination.address ?? "";
          props.setRuns((all) => [
            {
              id,
              name: "tracked",
              from: order.source.currency,
              to: order.destination.currency,
              amount: order.source.amount ?? "",
              owner,
              receiver: { asset: dst, assetId: dst.id, netuid, owner: receiverOwner, ...(order.destination.address !== undefined ? { hotkey: order.destination.address } : {}) },
              status: order.status,
              steps: [`${new Date().toLocaleTimeString()} tracked (no balance before)`],
              startedAt: Date.parse(order.createdAt),
            },
            ...all.filter((r) => r.id !== id),
          ]);
          setTrackId("");
          return;
        } catch {
          // try the other wallet
        }
      }
      throw new Error(`Neither wallet can read order ${id}`);
    });

  return (
    <div className="result">
      <div className="row spread">
        <h4>Runs</h4>
        <span className="row">
          <input value={trackId} placeholder="order id" onChange={(e) => setTrackId(e.target.value)} />
          <button disabled={trackId.trim() === ""} onClick={() => void track()}>
            Track
          </button>
          <button onClick={() => props.setRuns(() => [])}>Clear</button>
        </span>
      </div>
      {error !== undefined && <pre className="error">{error}</pre>}
      <table>
        <thead>
          <tr>
            <td>case</td>
            <td>status</td>
            <td>quoted / received</td>
            <td>time</td>
            <td />
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => {
            const dst = r.receiver.asset;
            // Only a fill pays out; on any other end the delta is whatever else moved the balance.
            const delta = r.status === "FILLED" && r.before !== undefined && r.after !== undefined ? BigInt(r.after) - BigInt(r.before) : undefined;
            const deadline = deadlineOf(r.id);
            const left = deadline !== undefined ? Math.round((deadline - 60_000 - now) / 1000) : undefined;
            const order = orders[r.id];
            return (
              <tr key={r.id} onClick={() => setOpen(open === r.id ? undefined : r.id)}>
                <td>
                  {r.name}
                  <div className="muted">
                    <code>{r.id}</code>
                  </div>
                  {open === r.id && (
                    <>
                      <pre className="json">{r.steps.join("\n")}</pre>
                      {r.error !== undefined && <pre className="error">{r.error}</pre>}
                      {order !== undefined && <Json value={order._embedded?.components ?? order} />}
                    </>
                  )}
                </td>
                <td>
                  <span className={`status ${r.status}`}>{r.status}</span> {ok(r) ? "✓" : r.endedAt !== undefined ? "✗" : ""}
                </td>
                <td>
                  {r.quoted !== undefined ? fromUnits(r.quoted, dst.decimals) : "–"} /{" "}
                  {delta !== undefined ? fromUnits(delta, dst.decimals) : r.endedAt !== undefined ? "–" : "…"} {dst.label}
                </td>
                <td className="muted">{Math.round(((r.endedAt ?? now) - r.startedAt) / 1000)}s</td>
                <td onClick={(e) => e.stopPropagation()}>
                  {r.sentHash !== undefined && r.id !== props.placing && (
                    <button
                      title="The transaction is on chain: give the service its hash. Never cancel or resend it."
                      onClick={() =>
                        void act(async () => {
                          const retry = props.retries.get(r.id);
                          const client = clientOf(r);
                          const signer = signerOf(r);
                          if (retry === undefined && (client === undefined || signer === undefined)) throw new Error("Connect the wallet that owns this order");
                          const posted = retry !== undefined ? await retry() : await client!.resumeCrossChain(r.id, { signer: signer!, txHash: r.sentHash! });
                          props.retries.delete(r.id);
                          note(r.id, `posted ${r.sentHash} → ${posted.status}`);
                          const { sentHash: _, error: __, ...rest } = r;
                          update(r.id, () => ({ ...rest, status: posted.status }));
                        })
                      }
                    >
                      Post sent tx
                    </button>
                  )}
                  {r.status === "PENDING_SIGNATURES" && r.sentHash === undefined && r.id !== props.placing && order?.nextSignature !== undefined && left !== undefined && left > 0 && (
                    <button
                      onClick={() =>
                        void act(async () => {
                          const client = clientOf(r);
                          const signer = signerOf(r);
                          if (client === undefined || signer === undefined) throw new Error("Connect the wallet that owns this order");
                          const resumed = await client.resumeCrossChain(r.id, { signer });
                          note(r.id, `continued → ${resumed.status}`);
                        })
                      }
                    >
                      Continue ({left}s)
                    </button>
                  )}
                  {r.status === "PENDING_SIGNATURES" && r.sentHash === undefined && r.id !== props.placing && (
                    <button onClick={() => void act(() => clientOf(r)!.cancelOrder(r.id))}>Cancel</button>
                  )}
                </td>
              </tr>
            );
          })}
          {runs.length === 0 && (
            <tr>
              <td className="muted">{"No runs yet: pick a preset, quote, then sign & place."}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
