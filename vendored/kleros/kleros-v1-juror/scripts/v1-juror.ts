import { realpathSync } from "node:fs";
import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  BaseError,
  createPublicClient,
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  encodePacked,
  formatUnits,
  getAddress,
  http,
  isAddress,
  keccak256,
  parseAbi,
  parseUnits,
  recoverMessageAddress,
  stringToHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { gnosis, sepolia } from "viem/chains";

// Deployment allowlist, verified on chain (SKILL.md, Sources): bytecode present,
// KlerosLiquid.pinakion() == stakeToken, stakeToken.controller() == KlerosLiquid,
// and on Gnosis stPNK.xPinakion() == xPnk.
//
// Implementation pins. Gnosis KlerosLiquid and stPNK are EIP-1967 proxies; the
// helper was written against the verified source of the pinned implementations
// (setStake's delayed queue, castCommit's keccak256(_choice, _salt), castVote's
// checks; stPNK's deposit / withdraw / controller hooks). An upgrade keeps the
// proxy address but can change what a stake or a commit means, so any other
// implementation is refused until the skill is reviewed. Sepolia KlerosLiquid
// and test PNK are not proxies. Ethereum mainnet (chain 1) is refused.
export const NETWORKS = {
  gnosis: {
    key: "gnosis",
    label: "Gnosis",
    chain: gnosis,
    chainId: 100,
    production: true,
    klerosLiquid: "0x9C1dA9A04925bDfDedf0f6421bC7EEa8305F9002",
    klerosLiquidImplementation: "0x87E1bfEB31Ac4FA857a08471847122ec338F3cF2",
    stakeToken: "0xcb3231aBA3b451343e0Fddfc45883c842f223846", // stPNK (WrappedPinakion), controller = KlerosLiquid
    stakeTokenImplementation: "0xad17051DBA7d6992DaB13a0989ecB8E3B2aE519B", // stPNK EIP-1967 implementation
    stakeSymbol: "stPNK",
    xPnk: "0x37b60f4E9A31A64cCc0024dce7D0fD07eAA0F7B3", // bridged PNK, stPNK.xPinakion()
    faucet: null,
    nativeSymbol: "xDAI",
    explorer: "https://gnosisscan.io",
    // ~5 s blocks: 21 days covers court 0's evidence + commit + vote periods.
    defaultLookbackBlocks: 362_880n,
    defaultChunkBlocks: 100_000n,
  },
  sepolia: {
    key: "sepolia",
    label: "Ethereum Sepolia",
    chain: sepolia,
    chainId: 11155111,
    production: false,
    klerosLiquid: "0x90992fb4E15ce0C59aEFfb376460Fda4Ee19C879",
    klerosLiquidImplementation: null, // not a proxy
    stakeToken: "0xA1eE4D32bdBcA69cdb445D66fAA3804aFFa24bFE", // test PNK (MiniMe), controller = KlerosLiquid
    stakeTokenImplementation: null, // not a proxy
    stakeSymbol: "PNK",
    xPnk: null,
    faucet: "0x776e5853e3d61B2dFB22Bcf872a43bF9A1231e52", // request(): 10,000 test PNK once per address
    nativeSymbol: "ETH",
    explorer: "https://sepolia.etherscan.io",
    // ~12 s blocks: one day. Public Sepolia RPCs keep only ~10,000 blocks of
    // logs; an older seat needs seats --dispute ID.
    defaultLookbackBlocks: 7_200n,
    defaultChunkBlocks: 10_000n,
  },
} as const;

type Network = (typeof NETWORKS)[keyof typeof NETWORKS];

const ETHEREUM_NOT_ENABLED = "Ethereum mainnet (chain 1) is not enabled in this skill. Use gnosis (chain 100, production) or sepolia (chain 11155111, test).";

const NETWORK_ALIASES: Record<string, Network | "ethereum"> = {
  gnosis: NETWORKS.gnosis,
  xdai: NETWORKS.gnosis,
  "gnosis-chain": NETWORKS.gnosis,
  gnosischain: NETWORKS.gnosis,
  "100": NETWORKS.gnosis,
  sepolia: NETWORKS.sepolia,
  "ethereum-sepolia": NETWORKS.sepolia,
  "11155111": NETWORKS.sepolia,
  ethereum: "ethereum",
  mainnet: "ethereum",
  eth: "ethereum",
  "1": "ethereum",
};

// Wall-clock and volume bounds. Policy choices, not protocol constants.
const MAX_DELAYED_SCAN = 256; // newest delayedSetStakes entries read per status/stake
const MAX_STATE_SCAN = 1024; // seats of one round read with getVote before falling back to Draw logs
const MAX_PARENT_DEPTH = 64;
const MIN_LOG_CHUNK = 500n;
const MAX_SEAT_DISPUTES = 100;
const READ_CONCURRENCY = 8;
// A list ballot has a handful of choices; Reality.eth, uint and datetime disputes
// have numberOfChoices 2^256-1 or 2^256-2, where a choice encodes an answer. This
// bound refuses a non-zero choice there. A backstop only: the helper reads no
// MetaEvidence, and a multiple-select ballot of up to nine titles stays below it.
export const MAX_LIST_CHOICES = 1_000n;
export const FAUCET_AMOUNT = 10_000n * 10n ** 18n; // observed payout; the faucet exposes no amount getter
const TOKEN_DECIMALS = 18;
// Kleros's off-chain justification service, the one the V1 Court interface posts
// to. It serves every V1 chain; this skill uses it only on the networks above.
export const JUSTIFICATION_API = "https://kleros-api.netlify.app/.netlify/functions";
export const JUSTIFICATION_POST_URL = `${JUSTIFICATION_API}/put-justification`;

export const PHASES = ["staking", "generating", "drawing"] as const;
export const PERIODS = ["evidence", "commit", "vote", "appeal", "execution"] as const;

export type ErrorKind = "usage" | "input" | "network" | "internal";
/// An error that already knows how to be reported: usage → exit 64, else exit 1.
export class CliError extends Error {
  constructor(message: string, readonly kind: ErrorKind, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CliError";
  }
}

const klerosLiquidAbi = parseAbi([
  "function phase() view returns (uint8)",
  "function lastPhaseChange() view returns (uint256)",
  "function minStakingTime() view returns (uint256)",
  "function maxDrawingTime() view returns (uint256)",
  "function disputesWithoutJurors() view returns (uint256)",
  "function nextDelayedSetStake() view returns (uint256)",
  "function lastDelayedSetStake() view returns (uint256)",
  "function delayedSetStakes(uint256) view returns (address account, uint96 subcourtID, uint128 stake)",
  "function MAX_STAKE_PATHS() view returns (uint256)",
  "function pinakion() view returns (address)",
  "function courts(uint256) view returns (uint96 parent, bool hiddenVotes, uint256 minStake, uint256 alpha, uint256 feeForJuror, uint256 jurorsForCourtJump)",
  "function getSubcourt(uint96 _subcourtID) view returns (uint256[] children, uint256[4] timesPerPeriod)",
  "function disputes(uint256) view returns (uint96 subcourtID, address arbitrated, uint256 numberOfChoices, uint8 period, uint256 lastPeriodChange, uint256 drawsInRound, uint256 commitsInRound, bool ruled)",
  "function getDispute(uint256 _disputeID) view returns (uint256[] votesLengths, uint256[] tokensAtStakePerJuror, uint256[] totalFeesForJurors, uint256[] votesInEachRound, uint256[] repartitionsInEachRound, uint256[] penaltiesInEachRound)",
  "function getVote(uint256 _disputeID, uint256 _appeal, uint256 _voteID) view returns (address account, bytes32 commit, uint256 choice, bool voted)",
  "function jurors(address) view returns (uint256 stakedTokens, uint256 lockedTokens)",
  "function getJuror(address _account) view returns (uint96[] subcourtIDs)",
  "function stakeOf(address _account, uint96 _subcourtID) view returns (uint256 stake)",
  "function setStake(uint96 _subcourtID, uint128 _stake)",
  "function castCommit(uint256 _disputeID, uint256[] _voteIDs, bytes32 _commit)",
  "function castVote(uint256 _disputeID, uint256[] _voteIDs, uint256 _choice, uint256 _salt)",
  "event StakeSet(address indexed _address, uint256 _subcourtID, uint128 _stake, uint256 _newTotalStake)",
  "event Draw(address indexed _address, uint256 indexed _disputeID, uint256 _appeal, uint256 _voteID)",
]);
// Names only: other KlerosLiquid calls a receipt may meet (keeper / arbitrable duties).
const klerosLiquidOtherAbi = parseAbi([
  "function passPhase()",
  "function passPeriod(uint256 _disputeID)",
  "function drawJurors(uint256 _disputeID, uint256 _iterations)",
  "function execute(uint256 _disputeID, uint256 _appeal, uint256 _iterations)",
  "function executeRuling(uint256 _disputeID)",
  "function executeDelayedSetStakes(uint256 _iterations)",
  "function createDispute(uint256 _numberOfChoices, bytes _extraData) payable returns (uint256 disputeID)",
  "function appeal(uint256 _disputeID, bytes _extraData) payable",
]);
const drawEvent = klerosLiquidAbi.find((item) => item.type === "event" && item.name === "Draw")!;
const tokenAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function controller() view returns (address)",
  "function decimals() view returns (uint8)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function xPinakion() view returns (address)",
  "function deposit(uint256 _amount)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
]);
// Names only: other token calls a receipt may meet. The helper prepares none of them.
const tokenOtherAbi = parseAbi([
  "function transfer(address _recipient, uint256 _amount) returns (bool)",
  "function transferFrom(address _sender, address _recipient, uint256 _amount) returns (bool)",
  "function withdraw(uint256 _amount)",
  "function withdrawAndConvertToPNK(uint256 _amount, address _receiver)",
  "function increaseAllowance(address _spender, uint256 _addedValue) returns (bool)",
  "function decreaseAllowance(address _spender, uint256 _subtractedValue) returns (bool)",
  "function transferAndCall(address _to, uint256 _value, bytes _data) returns (bool)",
]);
const faucetAbi = parseAbi([
  "function request()",
  "function balance() view returns (uint256)",
  "function withdrewAlready(address) view returns (bool)",
]);
const JUROR_CALLS = ["setStake", "castCommit", "castVote"] as const;

const UINT96_MAX = (1n << 96n) - 1n;
const UINT128_MAX = (1n << 128n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;
const ZERO_BYTES32 = `0x${"0".repeat(64)}`;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/// Decimal-only identifiers. `BigInt("0x10")` is 16 and `BigInt(" 1")` is 1, so
/// BigInt alone would silently accept hex and padding.
export function parseDecimalId(raw: string, field: string, max: bigint = UINT256_MAX): bigint {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${field} must be a decimal integer (digits only, no 0x hex, sign, or spaces), got ${JSON.stringify(raw)}`);
  }
  const value = BigInt(raw);
  if (value > max) throw new Error(`${field} ${raw} is out of range`);
  return value;
}

export function parseTxHash(raw: string, field: string): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`${field} must be a transaction hash: 0x followed by 64 hex characters, got ${JSON.stringify(raw)}`);
  }
  return raw.toLowerCase() as Hex;
}

/// A token amount in whole-token decimal units (18 decimals), e.g. 1200 or 1200.5.
export function parseAmount(raw: string, field = "--amount"): bigint {
  if (!/^\d+(\.\d{1,18})?$/.test(raw)) {
    throw new Error(`${field} must be a decimal token amount such as 1200 or 1200.5 (up to 18 decimals, no sign or exponent), got ${JSON.stringify(raw)}`);
  }
  const value = parseUnits(raw, TOKEN_DECIMALS);
  if (value > UINT128_MAX) throw new Error(`${field} ${raw} does not fit setStake's uint128`);
  return value;
}

/// `--vote-ids 0,2,5`: distinct decimal vote IDs, sorted.
export function parseVoteIds(raw: string): bigint[] {
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => part === "")) throw new Error(`--vote-ids must be a comma-separated list of decimal vote IDs such as 0,2, got ${JSON.stringify(raw)}`);
  const ids = parts.map((part) => parseDecimalId(part, "--vote-ids entry"));
  if (new Set(ids.map(String)).size !== ids.length) throw new Error(`--vote-ids lists a vote ID twice: ${JSON.stringify(raw)}`);
  return ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/// The commit KlerosLiquid checks at reveal: keccak256(_choice, _salt) in
/// solc 0.4.26, i.e. keccak256 over the two tightly packed uint256 words —
/// identical bytes to abi.encode for two uint256.
export function commitHash(choice: bigint, salt: bigint): Hex {
  return keccak256(encodePacked(["uint256", "uint256"], [choice, salt]));
}

/// Parse a salt file's content. Never put the content in an error message.
export function parseSalt(text: string, file: string): bigint {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  let value: bigint;
  if (/^0x[0-9a-fA-F]{1,64}$/.test(trimmed)) value = BigInt(trimmed);
  else if (/^\d{1,78}$/.test(trimmed)) value = BigInt(trimmed);
  else throw new CliError(`salt file ${JSON.stringify(file)} must hold exactly one value: 0x followed by 1-64 hex digits (as new-salt writes it) or a decimal uint256. Its content is not shown.`, "input");
  if (value > UINT256_MAX) throw new CliError(`salt in ${JSON.stringify(file)} does not fit a uint256. Its content is not shown.`, "input");
  return value;
}

/// A commit is only secret if the salt cannot be brute-forced: with a handful of
/// choices, anyone can try every small salt against the public commit. `reveal`
/// accepts any salt (it must match whatever was committed); `commit` refuses weak ones.
export const MIN_SALT = 1n << 64n;
export function assertStrongSalt(salt: bigint, file: string) {
  if (salt < MIN_SALT) {
    throw new CliError(`salt in ${JSON.stringify(file)} has fewer than 64 bits: anyone could recover the vote from the public commit by trying every small salt. Create one with new-salt. Its content is not shown.`, "input");
  }
}

/// When the current period's time is up (lastPeriodChange + timesPerPeriod[period]).
/// The period only ends when someone calls passPeriod; execution (4) has no end.
export function periodDeadline(period: number, lastPeriodChange: bigint, timesPerPeriod: readonly bigint[]): bigint | null {
  if (period < 0 || period > 3) return null;
  return lastPeriodChange + timesPerPeriod[period];
}

/// passPeriod's evidence branch requires `votes.length > 1 || time is up`: in an
/// appeal round (round > 0) the evidence period has no time requirement and ends
/// as soon as drawing completes, so its deadline is only an upper bound — the
/// commit (or vote) period can open well before it.
export function evidenceEndsAtDraw(period: number, round: bigint) {
  return period === 0 && round > 0n;
}

export type SeatAction = "commit" | "reveal" | "vote" | "wait" | "none" | "missed";
/// What the holder of one seat must do now. `current` is false for a seat in an
/// earlier round, whose voting is over.
export function seatAction(seat: { hiddenVotes: boolean; period: number; ruled: boolean; current: boolean; committed: boolean; voted: boolean }): SeatAction {
  if (seat.voted) return "none";
  if (!seat.current || seat.ruled) return "missed";
  switch (seat.period) {
    case 0: return "wait";
    case 1: return seat.hiddenVotes ? (seat.committed ? "wait" : "commit") : "wait";
    case 2: return seat.hiddenVotes ? (seat.committed ? "reveal" : "missed") : "vote";
    default: return "missed"; // appeal or execution: voting is over
  }
}

const ACTION_PRIORITY: readonly SeatAction[] = ["commit", "reveal", "vote", "wait", "missed", "none"];
/// The most urgent action across the seats of ONE round (the current one): a
/// missed seat of an earlier round must never hide a duty still due now.
export function disputeAction(actions: readonly SeatAction[]): SeatAction {
  for (const action of ACTION_PRIORITY) if (actions.includes(action)) return action;
  return "none";
}

/// EIP-7702: a delegated EOA's code is exactly 0xef0100 ‖ delegate address.
export function classifyCode(code: Hex | undefined): { kind: "eoa" | "eip7702" | "contract"; delegate: Address | null } {
  if (!code || code === "0x") return { kind: "eoa", delegate: null };
  if (/^0xef0100[0-9a-fA-F]{40}$/.test(code)) return { kind: "eip7702", delegate: getAddress(`0x${code.slice(8)}`) };
  return { kind: "contract", delegate: null };
}

/// Tokens a seat locks in a court: minStake × alpha / 10,000 (ALPHA_DIVISOR).
export function lockedPerSeat(minStake: bigint, alpha: bigint): bigint {
  return (minStake * alpha) / 10_000n;
}

/// A justification file's text, exactly as it is posted: UTF-8 (a leading
/// byte-order mark is dropped) minus ONE trailing line ending ("\n" or "\r\n"),
/// which editors add. Everything else is kept as is, including other blank lines.
export function parseJustificationText(bytes: Uint8Array, file: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new CliError(`justification file ${JSON.stringify(file)} is not UTF-8 text`, "input", { cause: error });
  }
  text = text.replace(/\r?\n$/, "");
  if (text.trim() === "") throw new CliError(`justification file ${JSON.stringify(file)} is empty: write the text the user approved into it`, "input");
  // A justification is public at once: never post what looks like a salt file.
  if (/^(0x[0-9a-fA-F]{16,64}|\d{20,78})$/.test(text.trim())) {
    throw new CliError(`justification file ${JSON.stringify(file)} holds a single large number, like a salt file, not a justification. Its content is not shown.`, "input");
  }
  return text;
}

/// The object the justification service verifies, built as the V1 Court interface
/// builds it: these keys in this order, `appeal` (the round) a number, `disputeID`
/// and every vote ID decimal strings.
export function justificationObject(disputeId: bigint, round: bigint, voteIds: readonly bigint[], text: string) {
  return { appeal: Number(round), disputeID: disputeId.toString(), justification: text, voteIDs: voteIds.map(String) };
}

/// What the juror signs (EIP-191 personal_sign): JSON.stringify of the justification
/// object, as the V1 Court interface signs it.
export const justificationMessage = (object: ReturnType<typeof justificationObject>) => JSON.stringify(object);

/// The service accepts a post only once the account has a registered signer. Sending
/// `derived` = the account and `derivedSignature` = the account's personal_sign of
/// this message registers the account as its own signer in the same POST.
export const justificationRegistrationMessage = (account: Address) =>
  `Sign this to confirm derived account address ${account}. This will be used to provide justifications.`;

export const justificationReadUrl = (chainId: number, disputeId: bigint, round: bigint) =>
  `${JUSTIFICATION_API}/get-justifications?chainId=${chainId}&disputeId=${disputeId}&round=${round}`;

const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
/// The POST of a request body file, sent byte for byte.
export const justificationCurl = (bodyFile: string) =>
  `curl -sS -X POST -H 'Content-Type: application/json' --data-binary @${shellQuote(bodyFile)} ${JUSTIFICATION_POST_URL}`;

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index], index);
    }
  }));
  return out;
}

const sortBig = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);
const isoOf = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();

// ---------------------------------------------------------------------------
// Error classification (same approach as kleros-create-dispute's helper)
// ---------------------------------------------------------------------------
type ErrorLike = { name?: string; cause?: unknown; code?: unknown; data?: unknown; details?: unknown; shortMessage?: unknown; message?: unknown; reason?: unknown };
function* causeChain(error: unknown) {
  for (let cause = error as ErrorLike | undefined, depth = 0; cause && typeof cause === "object" && depth < 16; cause = cause.cause as ErrorLike | undefined, depth += 1) yield cause;
}
const texts = (cause: ErrorLike) => [cause.details, cause.shortMessage, cause.message].filter((text): text is string => typeof text === "string");
// solc 0.4 compiles out-of-range array reads (courts(99), Sepolia's disputes(N))
// to INVALID, which reth, geth and erigon each word differently.
const INVALID_OPCODE = /invalid ?(fe)?opcode|opcode 0xfe|bad instruction|invalid instruction/i;
export function isContractRevert(error: unknown) {
  const chain = [...causeChain(error)];
  if (chain.some((cause) => cause.name === "ContractFunctionZeroDataError")) return true; // node answered `0x`: no such function / no code
  if (chain.some((cause) => cause.name === "ExecutionRevertedError")) return true;
  if (chain.some((cause) => texts(cause).some((text) => INVALID_OPCODE.test(text)))) return true;
  const reverted = chain.find((cause) => cause.name === "ContractFunctionRevertedError");
  if (!reverted) return false;
  // viem maps a bare JSON-RPC -32603 ("internal error") to ContractFunctionRevertedError
  // too; only count it with real revert evidence.
  if (reverted.data !== undefined) return true;
  return chain.some((cause) => cause.code === 3
    || (cause.code === -32603 && texts(cause).some((text) => /revert/i.test(text))));
}

const TX_VERDICT_ERROR_NAMES = new Set(["InsufficientFundsError", "IntrinsicGasTooHighError", "IntrinsicGasTooLowError", "FeeCapTooHighError", "FeeCapTooLowError", "TipAboveFeeCapError"]);
/// The node answered with a verdict on the transaction itself (a revert, or a
/// sender/fee error). Only these may become a blocking "would fail".
export function isTransactionVerdict(error: unknown) {
  return isContractRevert(error) || [...causeChain(error)].some((cause) => typeof cause.name === "string" && TX_VERDICT_ERROR_NAMES.has(cause.name));
}

const errorText = (error: unknown) => [...causeChain(error)].flatMap(texts).join(" | ");
// A rate limit ("rate limit exceeded", HTTP 429) is not a range limit: halving the
// chunk would only multiply the requests to an RPC that is already refusing them.
const isRateLimited = (error: unknown) => /rate.?limit|too many requests|\b429\b|request rate/i.test(errorText(error));
const isRangeLimit = (error: unknown) => !isPruned(error) && !isRateLimited(error) && /block range|range (is )?too (large|wide)|max(imum)? (block )?range|too many blocks|more than \d+ (results|logs)|response size|limit exceeded|range limit/i.test(errorText(error));
const isPruned = (error: unknown) => /pruned|missing trie node|history (is )?(not )?(available|unavailable)/i.test(errorText(error));

// ---------------------------------------------------------------------------
// Redaction. RPC URLs routinely embed API keys and viem errors echo them; a
// commit salt must never be printed at all. Nothing printed may carry either.
// ---------------------------------------------------------------------------
const secrets = new Set<string>(); // scrubbed as substrings (6+ chars)
const shortSecrets = new Set<string>(); // scrubbed as whole tokens (< 6 chars)
const NON_SECRET_URL_TOKENS = new Set([
  "v1", "v2", "v3", "v4", "rpc", "api", "jsonrpc", "http", "https", "ws", "wss", "public",
  "gnosis", "xdai", "gnosischain", "sepolia", "ethereum", "eth", "mainnet", "testnet",
]);
function registerSecretPart(part: string) {
  let decoded = part;
  try { decoded = decodeURIComponent(part); } catch { /* keep the raw form */ }
  for (const candidate of new Set([part, decoded])) {
    // Up to 8 digits so an RPC path holding Sepolia's chain ID, 11155111, cannot
    // redact that ID out of this helper's own error messages.
    if (!candidate || NON_SECRET_URL_TOKENS.has(candidate.toLowerCase()) || /^\d{1,8}$/.test(candidate)) continue;
    (candidate.length >= 6 ? secrets : shortSecrets).add(candidate);
  }
}
/// Register a URL whose parts must never be printed (the --rpc-url).
export function registerSecretUrl(raw: string) {
  secrets.add(raw);
  try {
    const url = new URL(raw);
    secrets.add(url.href);
    registerSecretPart(url.username);
    registerSecretPart(url.password);
    registerSecretPart(url.search.slice(1));
    registerSecretPart(url.hash.slice(1));
    for (const segment of url.pathname.split("/")) registerSecretPart(segment);
    for (const [, value] of url.searchParams) registerSecretPart(value);
  } catch { /* not a URL: the raw string is registered */ }
}

const SAFE_URL_HOSTS = new Set(["gnosisscan.io", "sepolia.etherscan.io", "cdn.kleros.link"]);
/// Strip credentials, query, fragment and path from every URL except the public
/// explorers this script prints, then remove any registered secret.
export function redact(text: string) {
  let out = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/gi, (match) => {
    try {
      const url = new URL(match);
      if (SAFE_URL_HOSTS.has(url.host) && !url.username && !url.password) return match;
      return `${url.protocol}//${url.host}${url.pathname !== "/" || url.search || url.hash ? "/<redacted>" : ""}`;
    } catch {
      return "<redacted-url>";
    }
  });
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join("<redacted>");
  for (const secret of [...shortSecrets].sort((a, b) => b.length - a.length)) {
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "g"), "<redacted>");
  }
  return out;
}

/// Every textual form a salt can take in output: decimal, hex with and without
/// 0x, unpadded and padded to a 32-byte word (as it sits in castVote calldata).
const saltForms = new Set<string>();
export function registerSalt(salt: bigint) {
  const hex = salt.toString(16);
  for (const form of [salt.toString(10), hex, hex.padStart(64, "0")]) if (form.length >= 6) saltForms.add(form.toLowerCase());
}
export function clearSalts() {
  saltForms.clear();
}
/// Applied to everything this script prints, success or failure.
export function scrubSalt(text: string) {
  if (saltForms.size === 0) return text;
  let out = text;
  for (const form of [...saltForms].sort((a, b) => b.length - a.length)) {
    const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, "gi"), "<salt-withheld>");
  }
  return out;
}

/// One line, redacted. viem's shortMessage drops the request body and URL; its
/// `details` (e.g. "fetch failed", the revert reason) is kept when short.
function shortError(error: unknown) {
  let message: string;
  if (error instanceof BaseError) {
    message = error.shortMessage.replace(/\.+$/, "");
    if (error.details && error.details.length < 200 && !message.includes(error.details)) message += `: ${error.details}`;
  } else {
    message = ((error as Error)?.message ?? String(error)).split("\n")[0];
  }
  return redact(message.replace(/\s*\n\s*/g, " ").replace(/\.+$/, ""));
}

/// A failed contract read only means "does not exist / not allowed" when the
/// node executed it and it reverted. Anything else (RPC down, rate limit,
/// timeout) proves nothing about the chain and is a network error.
export function readFailure(error: unknown, ifReverted: string, what: string): CliError {
  if (isContractRevert(error)) return new CliError(ifReverted || `${what} reverted (${shortError(error)})`, "input", { cause: error });
  return new CliError(`${what} failed for a reason other than a contract revert (${shortError(error)}); this says nothing about the chain state. Retry with a working RPC.`, "network", { cause: error });
}

// ---------------------------------------------------------------------------
// Network and deployment
// ---------------------------------------------------------------------------
export function networkByAlias(raw: string): Network {
  const network = NETWORK_ALIASES[raw.trim().toLowerCase()];
  if (network === "ethereum") throw new CliError(ETHEREUM_NOT_ENABLED, "input");
  if (!network) throw new Error(`unknown --network "${raw}"; use ${Object.values(NETWORKS).map((n) => n.key).join(" or ")}`);
  return network;
}

/// The RPC's chain ID selects the deployment; --network only asserts it.
async function resolveNetwork(requested: string | undefined, rpcUrl: string): Promise<Network> {
  const asked = requested ? networkByAlias(requested) : undefined;
  let chainId: number;
  try {
    chainId = await createPublicClient({ transport: http(rpcUrl) }).getChainId();
  } catch (error) {
    throw new CliError(`could not read the chain ID from --rpc-url (${shortError(error)}); check the URL and retry with a working RPC`, "network", { cause: error });
  }
  if (chainId === 1) throw new CliError(ETHEREUM_NOT_ENABLED, "input");
  const detected = Object.values(NETWORKS).find((n) => n.chainId === chainId);
  if (!detected) {
    throw new Error(`RPC chain ${chainId} has no Kleros V1 deployment in this skill; supported: ${Object.values(NETWORKS).map((n) => `${n.label} (${n.chainId})`).join(", ")}`);
  }
  if (asked && asked.key !== detected.key) throw new Error(`--network ${asked.key} (${asked.chainId}) contradicts the RPC chain ${chainId} (${detected.label})`);
  return detected;
}

type Check = { name: string; status: "ok" | "warn" | "fail"; detail: string };

function networkSummary(network: Network) {
  return {
    key: network.key,
    label: network.label,
    chainId: network.chainId,
    production: network.production,
    klerosLiquid: getAddress(network.klerosLiquid),
    stakeToken: getAddress(network.stakeToken),
    stakeSymbol: network.stakeSymbol,
    nativeSymbol: network.nativeSymbol,
    explorerUrl: network.explorer,
  };
}

const tok = (network: Network, wei: bigint) => ({ wei, amount: formatUnits(wei, TOKEN_DECIMALS), symbol: network.stakeSymbol });
const nat = (network: Network, wei: bigint) => ({ wei, amount: formatUnits(wei, 18), symbol: network.nativeSymbol });
const showTok = (network: Network, wei: bigint) => `${formatUnits(wei, TOKEN_DECIMALS)} ${network.stakeSymbol}`;

/// Everything a command needs to talk to one deployment.
class Ctx {
  readonly kl: Address;
  readonly token: Address;
  private readonly courtCache = new Map<string, Promise<Court>>();
  constructor(readonly network: Network, readonly rpc: PublicClient) {
    this.kl = getAddress(network.klerosLiquid);
    this.token = getAddress(network.stakeToken);
  }

  /// Read a KlerosLiquid / token view, mapping failures to input (revert) or network.
  async read<T>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[], what: string, ifReverted = ""): Promise<T> {
    try {
      return await this.rpc.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) as T;
    } catch (error) {
      throw readFailure(error, ifReverted, `${what} on ${this.network.label}`);
    }
  }
  kread<T>(functionName: string, args: readonly unknown[] = [], ifReverted = ""): Promise<T> {
    return this.read<T>(this.kl, klerosLiquidAbi, functionName, args, `reading KlerosLiquid.${functionName}`, ifReverted);
  }

  async now() {
    try {
      const block = await this.rpc.getBlock({ blockTag: "latest" });
      return { number: block.number as bigint, timestamp: block.timestamp };
    } catch (error) {
      throw readFailure(error, "", `reading the latest ${this.network.label} block`);
    }
  }

  court(id: bigint): Promise<Court> {
    const key = id.toString();
    let cached = this.courtCache.get(key);
    if (!cached) {
      cached = (async () => {
        const missing = `court ${id} does not exist on ${this.network.label} (courts(${id}) reverted)`;
        const [row, sub] = await Promise.all([
          this.kread<readonly [bigint, boolean, bigint, bigint, bigint, bigint]>("courts", [id], missing),
          this.kread<readonly [readonly bigint[], readonly bigint[]]>("getSubcourt", [id], missing),
        ]);
        const [parent, hiddenVotes, minStake, alpha, feeForJuror, jurorsForCourtJump] = row;
        return { id, parent: BigInt(parent), hiddenVotes, minStake, alpha, feeForJuror, jurorsForCourtJump, timesPerPeriod: [...sub[1]] };
      })();
      this.courtCache.set(key, cached);
      cached.catch(() => this.courtCache.delete(key));
    }
    return cached;
  }

  /// [id, parent, …, 0]: every court a stake in `id` also counts in.
  async parentChain(id: bigint): Promise<Court[]> {
    const chain: Court[] = [];
    let current = id;
    for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
      const court = await this.court(current);
      chain.push(court);
      if (current === 0n) return chain;
      if (chain.some((seen, index) => index < chain.length - 1 && seen.id === court.parent)) break;
      current = court.parent;
    }
    throw new Error(`court ${id}'s parent chain does not reach court 0 within ${MAX_PARENT_DEPTH} steps on ${this.network.label}`);
  }

  /// Current state of one dispute. Gnosis keeps disputes in a mapping (an
  /// unknown ID reads as zeros); Sepolia in an array (an unknown ID reverts).
  async dispute(id: bigint) {
    const missing = `dispute ${id} does not exist on ${this.network.label}`;
    const [row, extra] = await Promise.all([
      this.kread<readonly [bigint, Address, bigint, number, bigint, bigint, bigint, boolean]>("disputes", [id], missing),
      this.kread<readonly [readonly bigint[], readonly bigint[], readonly bigint[], readonly bigint[], readonly bigint[], readonly bigint[]]>("getDispute", [id], missing),
    ]);
    const [subcourtID, arbitrated, numberOfChoices, period, lastPeriodChange, drawsInRound, commitsInRound, ruled] = row;
    const votesLengths = [...extra[0]];
    if (getAddress(arbitrated) === ZERO_ADDRESS || votesLengths.length === 0) throw new Error(missing);
    const court = await this.court(BigInt(subcourtID));
    const round = BigInt(votesLengths.length - 1);
    const numericPeriod = Number(period);
    return {
      id,
      courtId: BigInt(subcourtID),
      court,
      arbitrated: getAddress(arbitrated),
      numberOfChoices,
      period: Number(period),
      periodName: PERIODS[Number(period)] ?? String(period),
      lastPeriodChange,
      drawsInRound,
      commitsInRound,
      ruled,
      votesLengths,
      tokensAtStakePerJuror: [...extra[1]],
      round,
      deadline: periodDeadline(numericPeriod, lastPeriodChange, court.timesPerPeriod),
      deadlineIsUpperBound: evidenceEndsAtDraw(numericPeriod, round),
      drawingComplete: drawsInRound === votesLengths[votesLengths.length - 1],
    };
  }

  /// The dispute's last round at `blockNumber`: the round a castCommit / castVote
  /// mined in the next block acted on. Throws when the RPC no longer serves that
  /// state (public Ethereum Sepolia RPCs keep about 10,000 blocks: code 4444).
  async lastRoundAt(disputeId: bigint, blockNumber: bigint) {
    const [votesLengths] = await this.rpc.readContract({ address: this.kl, abi: klerosLiquidAbi, functionName: "getDispute", args: [disputeId], blockNumber }) as readonly [readonly bigint[], ...unknown[]];
    if (votesLengths.length === 0) throw new Error(`dispute ${disputeId} has no round at block ${blockNumber}`);
    return BigInt(votesLengths.length - 1);
  }

  vote(disputeId: bigint, round: bigint, voteId: bigint) {
    return this.kread<readonly [Address, Hex, bigint, boolean]>("getVote", [disputeId, round, voteId], `vote ${voteId} of round ${round} in dispute ${disputeId} does not exist on ${this.network.label}`)
      .then(([account, commit, choice, voted]) => ({ voteId, account: getAddress(account), commit, choice, voted }));
  }

  /// Draw logs for `address` (optionally one dispute), chunked. A range the RPC
  /// refuses as too large is halved; a range it no longer serves is a network
  /// error naming the blocks — never an empty answer.
  async drawLogs(address: Address, fromBlock: bigint, toBlock: bigint, chunk: bigint, disputeId?: bigint) {
    const logs: { disputeId: bigint; round: bigint; voteId: bigint; blockNumber: bigint; transactionHash: Hex }[] = [];
    let start = fromBlock;
    let size = chunk;
    let requests = 0;
    while (start <= toBlock) {
      const end = start + size - 1n < toBlock ? start + size - 1n : toBlock;
      try {
        const part = await this.rpc.getLogs({
          address: this.kl,
          event: drawEvent as never,
          args: (disputeId === undefined ? { _address: address } : { _address: address, _disputeID: disputeId }) as never,
          fromBlock: start,
          toBlock: end,
        });
        requests += 1;
        for (const log of part as unknown as { args: { _disputeID: bigint; _appeal: bigint; _voteID: bigint }; blockNumber: bigint; transactionHash: Hex }[]) {
          logs.push({ disputeId: log.args._disputeID, round: log.args._appeal, voteId: log.args._voteID, blockNumber: log.blockNumber, transactionHash: log.transactionHash });
        }
        start = end + 1n;
      } catch (error) {
        if (isRangeLimit(error) && size > MIN_LOG_CHUNK) {
          size /= 2n;
          continue;
        }
        if (isPruned(error)) {
          throw new CliError(`the RPC no longer serves Draw logs for blocks ${start}-${end} (${shortError(error)}). Seats drawn there cannot be listed from this RPC: use a later --from-block (seats drawn before it are then not listed) or an archive RPC.`, "network", { cause: error });
        }
        throw readFailure(error, "", `reading Draw logs for blocks ${start}-${end} on ${this.network.label}`);
      }
    }
    return { logs, requests, chunk: size };
  }

  /// Pending delayed stake changes of `address` (newest MAX_DELAYED_SCAN entries).
  async pendingStakes(address: Address) {
    const [next, last] = await Promise.all([this.kread<bigint>("nextDelayedSetStake"), this.kread<bigint>("lastDelayedSetStake")]);
    const total = last >= next ? last - next + 1n : 0n;
    const from = total > BigInt(MAX_DELAYED_SCAN) ? last - BigInt(MAX_DELAYED_SCAN) + 1n : next;
    const indexes: bigint[] = [];
    for (let index = from; index <= last && total > 0n; index += 1n) indexes.push(index);
    const rows = await mapLimit(indexes, READ_CONCURRENCY, (index) => this.kread<readonly [Address, bigint, bigint]>("delayedSetStakes", [index]));
    const mine = rows
      .map(([account, subcourtID, stake], i) => ({ index: indexes[i], account: getAddress(account), courtId: BigInt(subcourtID), stake }))
      .filter((row) => row.account === address);
    return {
      next,
      last,
      total,
      scannedFrom: total > 0n ? from : null,
      truncated: total > BigInt(MAX_DELAYED_SCAN),
      mine,
    };
  }

  async accountKind(address: Address) {
    try {
      return classifyCode(await this.rpc.getCode({ address }));
    } catch (error) {
      throw readFailure(error, "", `reading the code at ${address} on ${this.network.label}`);
    }
  }

  async nativeBalance(address: Address) {
    try {
      return await this.rpc.getBalance({ address });
    } catch (error) {
      throw readFailure(error, "", `reading the ${this.network.nativeSymbol} balance of ${address}`);
    }
  }
}

type Court = { id: bigint; parent: bigint; hiddenVotes: boolean; minStake: bigint; alpha: bigint; feeForJuror: bigint; jurorsForCourtJump: bigint; timesPerPeriod: bigint[] };

const EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;

export function implementationMismatch(network: Network, actual: Address | null) {
  return `the ${network.label} KlerosLiquid proxy ${getAddress(network.klerosLiquid)} now runs implementation ${actual ?? "(none)"}, not the ${network.klerosLiquidImplementation} this skill was verified against. The meaning of setStake, castCommit or castVote may have changed. Do not act through this skill — update the skill first.`;
}

export function stakeTokenImplementationMismatch(network: Network, actual: Address | null) {
  return `the ${network.label} ${network.stakeSymbol} proxy ${getAddress(network.stakeToken)} now runs implementation ${actual ?? "(none)"}, not the ${network.stakeTokenImplementation} this skill was verified against. deposit, withdraw or the controller hooks every stake relies on may have changed. Do not act through this skill — update the skill first.`;
}

async function readImplementationSlot(ctx: Ctx, proxy: Address, what: string): Promise<Address | null> {
  let word: Hex | undefined;
  try {
    word = await ctx.rpc.getStorageAt({ address: proxy, slot: EIP1967_IMPLEMENTATION_SLOT });
  } catch (error) {
    throw readFailure(error, "", `reading the ${what} EIP-1967 implementation slot on ${ctx.network.label}`);
  }
  return word && BigInt(word) !== 0n ? getAddress(`0x${word.slice(-40)}`) : null;
}

/// Bytecode, implementation pin and token wiring. Runs before every read or
/// prepared transaction; a failed or unreadable check stops the command.
async function verifyDeployment(ctx: Ctx): Promise<Check[]> {
  const { network, rpc, kl, token } = ctx;
  const checks: Check[] = [];
  let codes: [Hex | undefined, Hex | undefined];
  try {
    codes = await Promise.all([rpc.getCode({ address: kl }), rpc.getCode({ address: token })]);
  } catch (error) {
    throw readFailure(error, "", `reading contract code on ${network.label}`);
  }
  if (!codes[0] || codes[0] === "0x") throw new Error(`no bytecode at the allowlisted KlerosLiquid ${kl} on ${network.label}`);
  if (!codes[1] || codes[1] === "0x") throw new Error(`no bytecode at the allowlisted stake token ${token} on ${network.label}`);
  checks.push({ name: "bytecode", status: "ok", detail: `KlerosLiquid and ${network.stakeSymbol} are deployed on ${network.label}.` });

  if (network.klerosLiquidImplementation) {
    const actual = await readImplementationSlot(ctx, kl, "KlerosLiquid");
    if (actual !== getAddress(network.klerosLiquidImplementation)) throw new Error(implementationMismatch(network, actual));
    checks.push({ name: "kleros-liquid-implementation", status: "ok", detail: `KlerosLiquid proxy runs the pinned implementation ${actual}.` });
  }
  if (network.stakeTokenImplementation) {
    const actual = await readImplementationSlot(ctx, token, network.stakeSymbol);
    if (actual !== getAddress(network.stakeTokenImplementation)) throw new Error(stakeTokenImplementationMismatch(network, actual));
    checks.push({ name: "stake-token-implementation", status: "ok", detail: `${network.stakeSymbol} proxy runs the pinned implementation ${actual}.` });
  }

  const [pinakion, controller, decimals] = await Promise.all([
    ctx.kread<Address>("pinakion"),
    ctx.read<Address>(token, tokenAbi, "controller", [], `reading ${network.stakeSymbol}.controller()`),
    ctx.read<number>(token, tokenAbi, "decimals", [], `reading ${network.stakeSymbol}.decimals()`),
  ]);
  if (getAddress(pinakion) !== token) throw new Error(`KlerosLiquid.pinakion() is ${getAddress(pinakion)}, not the allowlisted ${network.stakeSymbol} ${token} on ${network.label}`);
  if (getAddress(controller) !== kl) throw new Error(`${network.stakeSymbol} ${token} is controlled by ${getAddress(controller)}, not KlerosLiquid ${kl}: stakes would not lock the tokens`);
  if (Number(decimals) !== TOKEN_DECIMALS) throw new Error(`${network.stakeSymbol} reports ${decimals} decimals, not ${TOKEN_DECIMALS}`);
  checks.push({ name: "token-wiring", status: "ok", detail: `KlerosLiquid.pinakion() == ${network.stakeSymbol} ${token}; ${network.stakeSymbol}.controller() == KlerosLiquid.` });
  return checks;
}

async function phaseState(ctx: Ctx) {
  const [phase, lastPhaseChange, minStakingTime, maxDrawingTime, disputesWithoutJurors] = await Promise.all([
    ctx.kread<number>("phase"),
    ctx.kread<bigint>("lastPhaseChange"),
    ctx.kread<bigint>("minStakingTime"),
    ctx.kread<bigint>("maxDrawingTime"),
    ctx.kread<bigint>("disputesWithoutJurors"),
  ]);
  const id = Number(phase);
  const note = id === 0
    ? `Stake changes apply immediately. The keeper may move to generating once ${minStakingTime} s have passed since the last phase change (earliest ${isoOf(lastPhaseChange + minStakingTime)}) and a dispute needs jurors (now ${disputesWithoutJurors}).`
    : id === 1
      ? "Waiting for the random number. setStake only QUEUES changes now; they are validated when applied in the next staking phase."
      : `Jurors are being drawn. setStake only QUEUES changes now. The keeper can return to staking once every dispute has its jurors (disputesWithoutJurors now ${disputesWithoutJurors}) or ${maxDrawingTime} s have passed (earliest ${isoOf(lastPhaseChange + maxDrawingTime)}).`;
  return { id, name: PHASES[id] ?? String(id), stakeChangesApplyNow: id === 0, note };
}

function client(network: Network, rpcUrl: string) {
  return createPublicClient({ chain: network.chain, transport: http(rpcUrl) }) as PublicClient;
}

async function open(cli: Cli) {
  const network = await resolveNetwork(cli.network, cli.rpcUrl as string);
  const ctx = new Ctx(network, client(network, cli.rpcUrl as string));
  const checks = await verifyDeployment(ctx);
  return { ctx, network, checks };
}

/// eth_call the prepared transaction from the sender. Only a node verdict on the
/// transaction (revert, sender/fee error) is reported as a failed simulation;
/// anything else is a network error that says nothing about it.
async function simulate(ctx: Ctx, from: Address, to: Address, data: Hex) {
  try {
    await ctx.rpc.call({ account: from, to, data });
  } catch (error) {
    if (!isTransactionVerdict(error)) throw readFailure(error, "", `simulating the transaction from ${from}`);
    return { ok: false as const, reason: shortError(error) };
  }
  let estimatedGas: bigint | null = null;
  try {
    estimatedGas = await ctx.rpc.estimateGas({ account: from, to, data });
  } catch {
    estimatedGas = null; // informative only; the call itself succeeded
  }
  return { ok: true as const, estimatedGas };
}

const CONTRACT_WALLET_WARNING = (address: Address, network: Network) => `${address} has contract code. KlerosLiquid pays ${network.nativeSymbol} fee rewards with send() (2,300 gas), which a smart-contract wallet can fail to receive; that failure is silent and the reward is lost. Use a plain EOA as the juror address.`;
const EIP7702_WARNING = (address: Address, delegate: Address, network: Network) => `${address} is an EIP-7702 delegated EOA (delegate ${delegate}), not a contract wallet: it can stake and vote. KlerosLiquid pays ${network.nativeSymbol} fee rewards with send() (2,300 gas), which runs the delegate's code; if that code needs more than 2,300 gas to accept a plain transfer, the reward is lost silently.`;
function walletWarnings(address: Address, account: { kind: string; delegate: Address | null }, network: Network) {
  if (account.kind === "contract") return [CONTRACT_WALLET_WARNING(address, network)];
  if (account.kind === "eip7702" && account.delegate) return [EIP7702_WARNING(address, account.delegate, network)];
  return [];
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
type Output = { ok: boolean; kind: string; blocking: string[]; warnings: string[] } & Record<string, unknown>;

function courtView(network: Network, court: Court) {
  return {
    id: court.id,
    parent: court.parent,
    hiddenVotes: court.hiddenVotes,
    voting: court.hiddenVotes ? "commit-reveal" : "open",
    minStake: tok(network, court.minStake),
    alphaBasisPoints: court.alpha,
    lockedPerSeat: tok(network, lockedPerSeat(court.minStake, court.alpha)),
    feeForJuror: nat(network, court.feeForJuror),
    jurorsForCourtJump: court.jurorsForCourtJump,
  };
}

async function status(cli: Cli): Promise<Output> {
  const { ctx, network, checks } = await open(cli);
  const address = cli.address as Address;
  const block = await ctx.now();
  const [phase, balance, juror, courtIds, pending, native, account, xPnkBalance] = await Promise.all([
    phaseState(ctx),
    ctx.read<bigint>(ctx.token, tokenAbi, "balanceOf", [address], `reading ${network.stakeSymbol}.balanceOf`),
    ctx.kread<readonly [bigint, bigint]>("jurors", [address]),
    ctx.kread<readonly bigint[]>("getJuror", [address]),
    ctx.pendingStakes(address),
    ctx.nativeBalance(address),
    ctx.accountKind(address),
    network.xPnk ? ctx.read<bigint>(getAddress(network.xPnk), tokenAbi, "balanceOf", [address], "reading xPNK.balanceOf") : Promise.resolve(null),
  ]);
  const [stakedTokens, lockedTokens] = juror;
  const courts = await mapLimit([...courtIds].map(BigInt), READ_CONCURRENCY, async (id) => ({
    id,
    stake: tok(network, await ctx.kread<bigint>("stakeOf", [address, id])),
    chain: (await ctx.parentChain(id)).map((one) => one.id),
  }));
  const drawable = [...new Set(courts.flatMap((one) => one.chain.map(String)))].map(BigInt).sort(sortBig);
  const warnings: string[] = [...walletWarnings(address, account, network)];
  if (lockedTokens > 0n) warnings.push(`${showTok(network, lockedTokens)} are locked in active disputes until those rounds are executed.`);
  if (balance < stakedTokens) warnings.push(`Balance ${showTok(network, balance)} is below the total stake ${showTok(network, stakedTokens)}: the next execute that penalises this juror (a missed or incoherent seat) unstakes it from its courts. A reward never unstakes. During the staking phase that unstake loop leaves roughly every other court staked — re-check with status after any penalty.`);
  if (pending.mine.length > 0) warnings.push(`${pending.mine.length} queued stake change(s) for this address will be applied (or dropped silently if invalid then) by executeDelayedSetStakes in a staking phase.`);
  if (pending.truncated) warnings.push(`The delayed-stake queue holds ${pending.total} entries; only the newest ${MAX_DELAYED_SCAN} (from index ${pending.scannedFrom}) were read.`);
  if (native === 0n) warnings.push(`${address} holds no ${network.nativeSymbol} for gas.`);
  const free = balance > stakedTokens ? balance - stakedTokens : 0n;
  const held = stakedTokens > lockedTokens ? stakedTokens : lockedTokens;
  return {
    ok: true,
    kind: "kleros-v1-juror-status",
    blocking: [],
    network: networkSummary(network),
    checks,
    address,
    block: { number: block.number, time: isoOf(block.timestamp) },
    phase,
    balance: tok(network, balance),
    stakedTokens: tok(network, stakedTokens),
    lockedTokens: tok(network, lockedTokens),
    unstakedBalance: tok(network, free),
    transferable: tok(network, balance > held ? balance - held : 0n),
    nativeBalance: nat(network, native),
    ...(xPnkBalance === null ? {} : { xPnkBalance: { wei: xPnkBalance, amount: formatUnits(xPnkBalance, TOKEN_DECIMALS), symbol: "xPNK" } }),
    courts: courts.map((one) => ({ id: one.id, stake: one.stake, alsoCountsIn: one.chain.slice(1) })),
    drawableInCourts: drawable,
    pendingStakeChanges: {
      queue: { next: pending.next, last: pending.last, total: pending.total, scannedFrom: pending.scannedFrom, truncated: pending.truncated },
      mine: pending.mine.map((row) => ({ index: row.index, courtId: row.courtId, stake: tok(network, row.stake) })),
    },
    contractWallet: account.kind === "contract",
    eip7702Delegate: account.delegate,
    warnings,
  };
}

type SeatState = { voteId: bigint; account: Address; commit: Hex; choice: bigint; voted: boolean };

/// The seats `address` owns in one round, read from contract state.
async function ownedSeats(ctx: Ctx, dispute: Awaited<ReturnType<Ctx["dispute"]>>, address: Address) {
  const seatCount = dispute.votesLengths[Number(dispute.round)];
  let seats: SeatState[];
  let source: string;
  if (seatCount <= BigInt(MAX_STATE_SCAN)) {
    const ids = Array.from({ length: Number(seatCount) }, (_, index) => BigInt(index));
    const votes = await mapLimit(ids, READ_CONCURRENCY, (voteId) => ctx.vote(dispute.id, dispute.round, voteId));
    seats = votes.filter((vote) => vote.account === address);
    source = `getVote over all ${seatCount} seats of round ${dispute.round}`;
  } else {
    const block = await ctx.now();
    const from = block.number > ctx.network.defaultLookbackBlocks ? block.number - ctx.network.defaultLookbackBlocks : 0n;
    const { logs } = await ctx.drawLogs(address, from, block.number, ctx.network.defaultChunkBlocks, dispute.id);
    const ids = [...new Set(logs.filter((log) => log.round === dispute.round).map((log) => log.voteId.toString()))].map(BigInt).sort(sortBig);
    const votes = await mapLimit(ids, READ_CONCURRENCY, (voteId) => ctx.vote(dispute.id, dispute.round, voteId));
    seats = votes.filter((vote) => vote.account === address);
    source = `Draw logs for ${address} in blocks ${from}-${block.number} (round of ${seatCount} seats), each confirmed with getVote`;
  }
  return { seats, source };
}

async function seatsCommand(cli: Cli): Promise<Output> {
  const { ctx, network, checks } = await open(cli);
  const address = cli.address as Address;
  const block = await ctx.now();
  const toBlock = block.number;
  const fromBlock = cli.fromBlock ?? (toBlock > network.defaultLookbackBlocks ? toBlock - network.defaultLookbackBlocks : 0n);
  if (fromBlock > toBlock) throw new Error(`--from-block ${fromBlock} is after the latest block ${toBlock}`);
  const chunk = cli.chunk ?? network.defaultChunkBlocks;
  const scan = await ctx.drawLogs(address, fromBlock, toBlock, chunk, cli.disputeId);

  // dispute -> round -> vote IDs
  const byDispute = new Map<string, Map<string, Set<string>>>();
  const add = (disputeId: bigint, round: bigint, voteId: bigint) => {
    const rounds = byDispute.get(disputeId.toString()) ?? new Map<string, Set<string>>();
    byDispute.set(disputeId.toString(), rounds);
    const ids = rounds.get(round.toString()) ?? new Set<string>();
    rounds.set(round.toString(), ids);
    ids.add(voteId.toString());
  };
  for (const log of scan.logs) add(log.disputeId, log.round, log.voteId);
  const warnings: string[] = [];
  // With --dispute, the current round is also read from state, so a seat drawn
  // before --from-block is still found.
  let stateNote: string | null = null;
  if (cli.disputeId !== undefined) {
    const dispute = await ctx.dispute(cli.disputeId);
    const { seats, source } = await ownedSeats(ctx, dispute, address);
    for (const seat of seats) add(dispute.id, dispute.round, seat.voteId);
    stateNote = `Current round also read from state (${source}).`;
  }
  const disputeIds = [...byDispute.keys()].map(BigInt).sort(sortBig);
  if (disputeIds.length > MAX_SEAT_DISPUTES) {
    warnings.push(`${disputeIds.length} disputes found; only the newest ${MAX_SEAT_DISPUTES} are detailed. Narrow with --from-block or --dispute.`);
  }
  const detailed = disputeIds.slice(-MAX_SEAT_DISPUTES);
  const results = await mapLimit(detailed, 4, async (disputeId) => {
    const dispute = await ctx.dispute(disputeId);
    const rounds = [...(byDispute.get(disputeId.toString()) ?? new Map()).entries()].map(([round, ids]) => ({ round: BigInt(round), ids: [...ids].map(BigInt).sort(sortBig) })).sort((a, b) => sortBig(a.round, b.round));
    const roundViews = await mapLimit(rounds, 2, async ({ round, ids }) => {
      const current = round === dispute.round;
      const votes = await mapLimit(ids, READ_CONCURRENCY, (voteId) => ctx.vote(disputeId, round, voteId));
      const seatViews = votes.map((vote) => {
        const owned = vote.account === address;
        const committed = vote.commit !== ZERO_BYTES32;
        return {
          voteId: vote.voteId,
          owned,
          committed,
          voted: vote.voted,
          choice: vote.voted ? vote.choice : null,
          action: owned ? seatAction({ hiddenVotes: dispute.court.hiddenVotes, period: dispute.period, ruled: dispute.ruled, current, committed, voted: vote.voted }) : "none" as SeatAction,
        };
      });
      return { round, current, tokensAtStakePerJuror: tok(network, dispute.tokensAtStakePerJuror[Number(round)] ?? 0n), seats: seatViews };
    });
    const currentSeats = roundViews.filter((view) => view.current).flatMap((view) => view.seats.filter((seat) => seat.owned));
    // Only the current round can still be acted on; an earlier round's missed
    // seat is reported apart so it never hides a commit / reveal due now.
    const actionRequired = disputeAction(currentSeats.map((seat) => seat.action));
    const missedEarlierRounds = roundViews.filter((view) => !view.current).flatMap((view) => view.seats.filter((seat) => seat.owned && seat.action === "missed").map((seat) => `${view.round}/${seat.voteId}`));
    const secondsLeft = dispute.deadline === null ? null : dispute.deadline - block.timestamp;
    return {
      disputeId,
      courtId: dispute.courtId,
      hiddenVotes: dispute.court.hiddenVotes,
      numberOfChoices: dispute.numberOfChoices,
      period: dispute.period,
      periodName: dispute.periodName,
      lastPeriodChange: dispute.lastPeriodChange,
      deadline: dispute.deadline,
      deadlineAt: dispute.deadline === null ? null : isoOf(dispute.deadline),
      secondsLeft,
      deadlineIsUpperBound: dispute.deadlineIsUpperBound,
      drawingComplete: dispute.drawingComplete,
      overdue: secondsLeft !== null && secondsLeft < 0n,
      ruled: dispute.ruled,
      currentRound: dispute.round,
      currentRoundVoteIds: currentSeats.map((seat) => seat.voteId),
      tokensAtStakePerJuror: tok(network, dispute.tokensAtStakePerJuror[Number(dispute.round)] ?? 0n),
      actionRequired,
      missedEarlierRounds,
      rounds: roundViews,
    };
  });
  const urgency = (action: SeatAction) => ACTION_PRIORITY.indexOf(action);
  results.sort((a, b) => urgency(a.actionRequired) - urgency(b.actionRequired) || sortBig(a.disputeId, b.disputeId));
  for (const one of results) {
    if (one.overdue && ["commit", "reveal", "vote"].includes(one.actionRequired)) {
      warnings.push(`Dispute ${one.disputeId}: the ${one.periodName} period's time is up (${one.deadlineAt}). The contract still accepts the ${one.actionRequired} until anyone calls passPeriod, which can happen at any moment.`);
    }
    if (one.deadlineIsUpperBound && one.currentRoundVoteIds.length > 0) {
      warnings.push(`Dispute ${one.disputeId} is in appeal round ${one.currentRound}: its evidence period has no minimum time and ends as soon as drawing completes (${one.drawingComplete ? "drawing is complete, so passPeriod can open the next period at any moment" : "drawing is not complete yet"}). The ${one.hiddenVotes ? "commit" : "vote"} period can open long before the deadline shown (${one.deadlineAt}, an upper bound): follow NewPeriod or poll seats often.`);
    }
    const missedNow = one.rounds.filter((view) => view.current).flatMap((view) => view.seats.filter((seat) => seat.owned && seat.action === "missed").map((seat) => `${view.round}/${seat.voteId}`));
    if (missedNow.length > 0) warnings.push(`Dispute ${one.disputeId}: seat(s) round/vote ${missedNow.join(", ")} can no longer vote (missed); an unvoted seat is penalised and unstakes the juror when executed. Re-check stakes with status afterwards.`);
    if (one.numberOfChoices > MAX_LIST_CHOICES && ["commit", "vote"].includes(one.actionRequired)) warnings.push(`Dispute ${one.disputeId} has numberOfChoices ${one.numberOfChoices} (> 1,000): the helper prepares only choice 0 there, even when the options are a list (every Reality.eth dispute has 2^256-1 or 2^256-2). Vote it in the Kleros Court interface.`);
    if (one.missedEarlierRounds.length > 0) warnings.push(`Dispute ${one.disputeId}: seat(s) round/vote ${one.missedEarlierRounds.join(", ")} of earlier round(s) were not voted (missed); they are penalised when those rounds are executed, which also unstakes the juror. This does not change actionRequired (${one.actionRequired}), which covers the current round ${one.currentRound} only.`);
  }
  return {
    ok: true,
    kind: "kleros-v1-juror-seats",
    blocking: [],
    network: networkSummary(network),
    checks,
    address,
    block: { number: block.number, time: isoOf(block.timestamp) },
    scanned: { fromBlock, toBlock, chunk: scan.chunk, requests: scan.requests, drawLogs: scan.logs.length, disputeFilter: cli.disputeId ?? null },
    disputes: results,
    note: [
      "Seats are Draw events; nothing notifies a juror off-chain.",
      `Only seats drawn in blocks ${fromBlock}-${toBlock} are listed${cli.disputeId === undefined ? "" : " (plus the current round of the filtered dispute, read from state)"}.`,
      "Vote IDs restart in every round. Deadlines are lastPeriodChange + timesPerPeriod[period]; a period only ends when someone calls passPeriod. In an appeal round the evidence period ends as soon as drawing completes, so its deadline is only an upper bound (deadlineIsUpperBound). actionRequired covers the current round only; earlier-round misses are in missedEarlierRounds. Tokens still locked: status lockedTokens.",
      stateNote,
    ].filter(Boolean).join(" "),
    warnings,
  };
}

function transactionView(network: Network, from: Address, to: Address, functionName: string, data: Hex | null, decodedArguments: Record<string, unknown>) {
  return { chainId: network.chainId, from, to, valueWei: 0n, functionName, data, decodedArguments };
}

async function stake(cli: Cli): Promise<Output> {
  const { ctx, network, checks } = await open(cli);
  const address = cli.address as Address;
  const courtId = cli.court as bigint;
  const amount = cli.amount as bigint;
  const chain = await ctx.parentChain(courtId); // refuses an unknown court in every phase
  const court = chain[0];
  const [phase, balance, juror, courtIds, current, maxStakePaths, pending, account, native] = await Promise.all([
    phaseState(ctx),
    ctx.read<bigint>(ctx.token, tokenAbi, "balanceOf", [address], `reading ${network.stakeSymbol}.balanceOf`),
    ctx.kread<readonly [bigint, bigint]>("jurors", [address]),
    ctx.kread<readonly bigint[]>("getJuror", [address]),
    ctx.kread<bigint>("stakeOf", [address, courtId]),
    ctx.kread<bigint>("MAX_STAKE_PATHS"),
    ctx.pendingStakes(address),
    ctx.accountKind(address),
    ctx.nativeBalance(address),
  ]);
  const [stakedTokens] = juror;
  const newTotal = stakedTokens - current + amount;
  const blocking: string[] = [];
  const warnings: string[] = [];
  const invalid: string[] = [];
  if (amount !== 0n && amount < court.minStake) invalid.push(`${showTok(network, amount)} is below court ${courtId}'s minStake ${showTok(network, court.minStake)} (use 0 to unstake).`);
  if (amount !== 0n && newTotal > balance) invalid.push(`The new total stake ${showTok(network, newTotal)} would exceed the balance ${showTok(network, balance)}.`);
  if (amount !== 0n && current === 0n && BigInt(courtIds.length) >= maxStakePaths) invalid.push(`${address} already stakes in ${courtIds.length} courts (${[...courtIds].join(", ")}); MAX_STAKE_PATHS is ${maxStakePaths}. Unstake one first.`);
  for (const reason of invalid) {
    blocking.push(phase.id === 0
      ? `${reason} setStake would revert.`
      : `${reason} Outside the staking phase setStake succeeds but only queues the change, and executeDelayedSetStakes drops an invalid change SILENTLY later — the stake would never apply.`);
  }
  if (phase.id !== 0) {
    const trap = `PHASE TRAP: KlerosLiquid is in the ${phase.name} phase. setStake will succeed but only QUEUE this change (delayedSetStakes[${pending.last + 1n}]); it is applied by executeDelayedSetStakes in the next staking phase and is validated only then (dropped silently if invalid). Wait for the staking phase (re-run status) or re-run with --allow-queued to accept queuing.`;
    if (cli.allowQueued) warnings.push(trap.replace(" Wait for the staking phase (re-run status) or re-run with --allow-queued to accept queuing.", " Accepted with --allow-queued: confirm later with status that it applied."));
    else blocking.push(trap);
  }
  if (amount === 0n && current === 0n) warnings.push(`${address} has no stake in court ${courtId}; unstaking it changes nothing.`);
  if (amount === current && amount !== 0n) warnings.push(`The stake in court ${courtId} is already ${showTok(network, amount)}.`);
  const queuedHere = pending.mine.filter((row) => row.courtId === courtId);
  if (queuedHere.length > 0) warnings.push(`A queued change for court ${courtId} is pending (${queuedHere.map((row) => `#${row.index}: ${showTok(network, row.stake)}`).join(", ")}); queued changes are applied in order and the last one wins.`);
  warnings.push(...walletWarnings(address, account, network));
  if (native === 0n) warnings.push(`${address} holds no ${network.nativeSymbol} for gas.`);

  const data = encodeFunctionData({ abi: klerosLiquidAbi, functionName: "setStake", args: [courtId, amount] });
  let simulation: Record<string, unknown> | null = null;
  if (blocking.length === 0) {
    const result = await simulate(ctx, address, ctx.kl, data);
    simulation = result.ok
      ? { ok: true, estimatedGas: result.estimatedGas, effect: phase.id === 0 ? "applies now (StakeSet expected)" : "queued (no StakeSet until applied)" }
      : { ok: false, reason: result.reason };
    if (!result.ok) blocking.push(`Simulation of setStake from ${address} failed: ${result.reason}. Do not sign.`);
  }
  const parents = chain.slice(1);
  return {
    ok: blocking.length === 0,
    kind: "kleros-v1-juror-stake",
    blocking,
    status: "REVIEW_ONLY_NOT_SUBMITTED",
    network: networkSummary(network),
    checks,
    address,
    phase,
    court: courtView(network, court),
    stake: {
      currentInCourt: tok(network, current),
      newInCourt: tok(network, amount),
      currentTotal: tok(network, stakedTokens),
      newTotal: tok(network, newTotal),
      balance: tok(network, balance),
      courtsStaked: [...courtIds].map(BigInt),
      maxStakePaths,
    },
    exposure: {
      drawableInCourts: chain.map((one) => one.id),
      lockedPerSeat: chain.map((one) => ({ courtId: one.id, amount: tok(network, lockedPerSeat(one.minStake, one.alpha)) })),
      note: parents.length === 0
        ? `Court ${courtId} is the root court: you can be drawn in its disputes, and a seat locks ${showTok(network, lockedPerSeat(chain[0].minStake, chain[0].alpha))}.`
        : `A stake in court ${courtId} also counts in ${parents.map((one) => `court ${one.id}`).join(" and ")}: you can be drawn in disputes of each, and a seat locks the DISPUTE court's amount (${chain.map((one) => `${one.id}: ${showTok(network, lockedPerSeat(one.minStake, one.alpha))}`).join(", ")}).`,
    },
    simulation,
    transaction: blocking.length === 0
      ? transactionView(network, address, ctx.kl, "setStake", data, { subcourtID: courtId, stake: amount, stakeAmount: formatUnits(amount, TOKEN_DECIMALS) })
      : null,
    warnings: [...warnings, ...blocking],
    nextStep: blocking.length === 0
      ? `Review. A separate explicit approval is required before signing. Send exactly this transaction from ${address}, then run receipt --tx <hash> and status to confirm the stake.`
      : "BLOCKED: do not sign. Resolve every blocking item and re-run stake.",
  };
}

async function wrap(cli: Cli): Promise<Output> {
  const { ctx, network, checks } = await open(cli);
  if (!network.xPnk) throw new Error(`wrap is Gnosis-only: ${network.label} stakes ${network.stakeSymbol} directly${network.faucet ? "; use faucet for test tokens" : ""}`);
  const address = cli.address as Address;
  const amount = cli.amount as bigint;
  const xPnk = getAddress(network.xPnk);
  let xCode: Hex | undefined;
  try {
    xCode = await ctx.rpc.getCode({ address: xPnk });
  } catch (error) {
    throw readFailure(error, "", `reading the code at xPNK ${xPnk}`);
  }
  if (!xCode || xCode === "0x") throw new Error(`no bytecode at the allowlisted xPNK ${xPnk}`);
  const xPinakion = await ctx.read<Address>(ctx.token, tokenAbi, "xPinakion", [], "reading stPNK.xPinakion()");
  if (getAddress(xPinakion) !== xPnk) throw new Error(`stPNK.xPinakion() is ${getAddress(xPinakion)}, not the allowlisted xPNK ${xPnk}`);
  checks.push({ name: "wrap-wiring", status: "ok", detail: `stPNK.xPinakion() == xPNK ${xPnk}.` });
  const [xBalance, allowance, account] = await Promise.all([
    ctx.read<bigint>(xPnk, tokenAbi, "balanceOf", [address], "reading xPNK.balanceOf"),
    ctx.read<bigint>(xPnk, tokenAbi, "allowance", [address, ctx.token], "reading xPNK.allowance"),
    ctx.accountKind(address),
  ]);
  const blocking: string[] = [];
  const warnings: string[] = [];
  if (amount === 0n) throw new Error("--amount must be greater than 0 for wrap");
  if (xBalance < amount) blocking.push(`${address} holds ${formatUnits(xBalance, TOKEN_DECIMALS)} xPNK, less than ${formatUnits(amount, TOKEN_DECIMALS)}. Bridge PNK to Gnosis first (references/stake-token.md).`);
  warnings.push(...walletWarnings(address, account, network));
  const approveData = encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [ctx.token, amount] });
  const depositData = encodeFunctionData({ abi: tokenAbi, functionName: "deposit", args: [amount] });
  const approveNeeded = allowance < amount;
  const simulation: Record<string, unknown> = {};
  if (blocking.length === 0) {
    if (approveNeeded) {
      const result = await simulate(ctx, address, xPnk, approveData);
      simulation.approve = result.ok ? { ok: true, estimatedGas: result.estimatedGas } : { ok: false, reason: result.reason };
      if (!result.ok) blocking.push(`Simulation of xPNK.approve from ${address} failed: ${result.reason}.`);
      simulation.deposit = { ok: null, reason: "Not simulated: deposit pulls xPNK with transferFrom, which needs the approve mined first. Re-run wrap after the approve confirms to simulate it." };
    } else {
      simulation.approve = { ok: null, reason: `Not needed: the current allowance ${formatUnits(allowance, TOKEN_DECIMALS)} xPNK already covers the amount.` };
      const result = await simulate(ctx, address, ctx.token, depositData);
      simulation.deposit = result.ok ? { ok: true, estimatedGas: result.estimatedGas } : { ok: false, reason: result.reason };
      if (!result.ok) blocking.push(`Simulation of stPNK.deposit from ${address} failed: ${result.reason}.`);
    }
  }
  const transactions = blocking.length === 0
    ? [
      ...(approveNeeded ? [{ step: 1, ...transactionView(network, address, xPnk, "approve", approveData, { spender: ctx.token, amount, amountTokens: formatUnits(amount, TOKEN_DECIMALS) }) }] : []),
      { step: approveNeeded ? 2 : 1, ...transactionView(network, address, ctx.token, "deposit", depositData, { amount, amountTokens: formatUnits(amount, TOKEN_DECIMALS) }) },
    ]
    : [];
  return {
    ok: blocking.length === 0,
    kind: "kleros-v1-juror-wrap",
    blocking,
    status: "REVIEW_ONLY_NOT_SUBMITTED",
    network: networkSummary(network),
    checks,
    address,
    xPnk: { address: xPnk, balance: formatUnits(xBalance, TOKEN_DECIMALS), allowanceToStPnk: formatUnits(allowance, TOKEN_DECIMALS) },
    amount: tok(network, amount),
    approveNeeded,
    simulation,
    transactions,
    warnings: [...warnings, ...blocking],
    nextStep: blocking.length === 0
      ? `Review. Send the transactions in order from ${address}, each only after the previous one confirmed, with explicit approval. Then stake with the stake command.`
      : "BLOCKED: do not sign. Resolve every blocking item and re-run wrap.",
  };
}

async function faucet(cli: Cli): Promise<Output> {
  const { ctx, network, checks } = await open(cli);
  if (!network.faucet) throw new Error(`faucet is Ethereum Sepolia-only: ${network.label} has no test-token faucet${network.xPnk ? "; get stPNK by wrapping xPNK (wrap)" : ""}`);
  const address = cli.address as Address;
  const faucetAddress = getAddress(network.faucet);
  let code: Hex | undefined;
  try {
    code = await ctx.rpc.getCode({ address: faucetAddress });
  } catch (error) {
    throw readFailure(error, "", `reading the code at the faucet ${faucetAddress}`);
  }
  if (!code || code === "0x") throw new Error(`no bytecode at the allowlisted faucet ${faucetAddress}`);
  const [faucetBalance, tokenBalance, already, myBalance] = await Promise.all([
    ctx.read<bigint>(faucetAddress, faucetAbi, "balance", [], "reading faucet.balance()"),
    ctx.read<bigint>(ctx.token, tokenAbi, "balanceOf", [faucetAddress], `reading ${network.stakeSymbol}.balanceOf(faucet)`),
    ctx.read<boolean>(faucetAddress, faucetAbi, "withdrewAlready", [address], "reading faucet.withdrewAlready"),
    ctx.read<bigint>(ctx.token, tokenAbi, "balanceOf", [address], `reading ${network.stakeSymbol}.balanceOf`),
  ]);
  checks.push({ name: "faucet", status: "ok", detail: `Faucet ${faucetAddress} holds ${showTok(network, tokenBalance)}.` });
  const blocking: string[] = [];
  if (already) blocking.push(`${address} already used the faucet; it pays once per address (withdrewAlready == true). Use another address.`);
  if (faucetBalance < FAUCET_AMOUNT) blocking.push(`The faucet holds ${showTok(network, faucetBalance)}, less than one ${showTok(network, FAUCET_AMOUNT)} payout.`);
  const data = encodeFunctionData({ abi: faucetAbi, functionName: "request" });
  let simulation: Record<string, unknown> | null = null;
  if (blocking.length === 0) {
    const result = await simulate(ctx, address, faucetAddress, data);
    simulation = result.ok ? { ok: true, estimatedGas: result.estimatedGas } : { ok: false, reason: result.reason };
    if (!result.ok) blocking.push(`Simulation of faucet.request() from ${address} failed: ${result.reason}.`);
  }
  return {
    ok: blocking.length === 0,
    kind: "kleros-v1-juror-faucet",
    blocking,
    status: "REVIEW_ONLY_NOT_SUBMITTED",
    network: networkSummary(network),
    checks,
    address,
    faucet: { address: faucetAddress, balance: tok(network, faucetBalance), payout: tok(network, FAUCET_AMOUNT), oncePerAddress: true, alreadyUsedByAddress: already },
    balanceBefore: tok(network, myBalance),
    simulation,
    transaction: blocking.length === 0 ? transactionView(network, address, faucetAddress, "request", data, {}) : null,
    warnings: [...blocking],
    nextStep: blocking.length === 0
      ? `Review. A separate explicit approval is required before signing. Send exactly this transaction from ${address}, then run receipt --tx <hash> and status.`
      : "BLOCKED: do not sign. Resolve every blocking item and re-run faucet.",
  };
}

async function newSalt(cli: Cli): Promise<Output> {
  const file = path.resolve(cli.out as string);
  let salt = 0n;
  while (salt === 0n) salt = BigInt(`0x${randomBytes(32).toString("hex")}`);
  registerSalt(salt);
  try {
    await writeFile(file, `0x${salt.toString(16).padStart(64, "0")}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "EEXIST") throw new CliError(`${JSON.stringify(file)} already exists; new-salt never overwrites a salt (it may hold an unrevealed commit). Choose a new file name.`, "input", { cause: error });
    throw new CliError(`cannot write ${JSON.stringify(file)}${code ? `: ${code}` : ""}`, "input", { cause: error });
  }
  const mode = (await stat(file)).mode & 0o777;
  return {
    ok: true,
    kind: "kleros-v1-juror-new-salt",
    blocking: [],
    file,
    bytes: 32,
    mode: `0${mode.toString(8)}`,
    warnings: mode & 0o077 ? [`${file} has mode 0${mode.toString(8)}; run chmod 600 on it.`] : [],
    note: "32 random bytes written as 0x-hex. The salt is never printed. Keep this file (with network, dispute, round, vote IDs and choice) until the vote is revealed: a lost salt cannot be revealed, and an unrevealed seat is penalised.",
  };
}

async function readSaltFile(file: string) {
  const resolved = path.resolve(file);
  let info;
  let text: string;
  try {
    info = await stat(resolved);
    if (!info.isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTFILE" });
    text = await readFile(resolved, "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw new CliError(`cannot read salt file ${JSON.stringify(resolved)}${code === "ENOENT" ? ": no such file" : code ? `: ${code}` : ""}`, "input", { cause: error });
  }
  const salt = parseSalt(text, resolved);
  registerSalt(salt);
  const mode = info.mode & 0o777;
  const warnings = mode & 0o077 ? [`Salt file ${resolved} is readable or writable by group/others (mode 0${mode.toString(8)}); run chmod 600 on it.`] : [];
  return { salt, file: resolved, warnings };
}

// One salt per dispute and round. Once a reveal publishes a salt, any other
// commit made with it falls to a brute force over the dispute's few choices. The
// first prepared commit records (network, dispute, round) in a sidecar next to
// the salt file, and every later commit with that file must match it. The
// sidecar holds a tagged hash of the salt (no salt, no choice) so that a file
// replaced at the same path is recognised as a new salt, not refused. A COPY of
// a salt file elsewhere is not detected: never copy or reuse one.
export const saltBindingPath = (saltFile: string) => `${saltFile}.commit.json`;
export function saltId(salt: bigint): Hex {
  return keccak256(encodePacked(["string", "uint256"], ["kleros-v1-juror salt binding v1", salt]));
}
type SaltBinding = { network: string; chainId: number; disputeId: string; round: string; saltId: string };

async function readSaltBinding(saltFile: string): Promise<SaltBinding | null> {
  const file = saltBindingPath(saltFile);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw new CliError(`cannot read the salt binding ${JSON.stringify(file)}: ${(error as { code?: string }).code ?? "unreadable"}`, "input", { cause: error });
  }
  try {
    const parsed = JSON.parse(text) as Partial<SaltBinding>;
    if (typeof parsed.chainId !== "number" || typeof parsed.disputeId !== "string" || typeof parsed.round !== "string" || typeof parsed.saltId !== "string") throw new Error("shape");
    return parsed as SaltBinding;
  } catch (error) {
    throw new CliError(`the salt binding ${JSON.stringify(file)} is not one this helper wrote; refusing to guess which dispute the salt file belongs to. Use a fresh salt (new-salt).`, "input", { cause: error });
  }
}

/// Refuse a salt file already used for another commit; say whether to record one.
export function checkSaltBinding(binding: SaltBinding | null, salt: bigint, chainId: number, disputeId: bigint, round: bigint, file: string) {
  const id = saltId(salt);
  if (!binding) return { status: "new" as const, id };
  if (binding.saltId.toLowerCase() !== id.toLowerCase()) return { status: "replaces-stale" as const, id }; // the file now holds another salt
  if (binding.chainId === chainId && binding.disputeId === disputeId.toString() && binding.round === round.toString()) return { status: "matches" as const, id };
  throw new CliError(`salt file ${JSON.stringify(file)} was already used for a commit on ${binding.network ?? `chain ${binding.chainId}`} dispute ${binding.disputeId} round ${binding.round} (${saltBindingPath(file)}). Use one fresh salt per dispute and round: once a reveal makes a salt public, every other commit made with it can be brute-forced over the few choices. Create a new one with new-salt.`, "input");
}

/// A new sidecar is created with O_EXCL ("wx": never follows or overwrites an existing
/// path). A stale one is replaced atomically: written to a fresh temp file in the
/// same directory, then renamed over the old path, so a symlink planted there is
/// replaced, never followed.
async function writeSaltBinding(file: string, replace: boolean, binding: SaltBinding) {
  const target = saltBindingPath(file);
  const text = `${JSON.stringify({ kind: "kleros-v1-juror-salt-binding", ...binding, note: "Written by commit. Holds no salt and no choice. Keep it next to the salt file." }, null, 2)}\n`;
  try {
    if (!replace) {
      await writeFile(target, text, { mode: 0o600, flag: "wx" });
    } else {
      const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(temp, text, { mode: 0o600, flag: "wx" });
        await rename(temp, target);
      } catch (error) {
        // A partial temp file never stays behind; one that already existed is not ours.
        if ((error as { code?: string }).code !== "EEXIST") await unlink(temp).catch(() => {});
        throw error;
      }
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw new CliError(`cannot write the salt binding ${JSON.stringify(target)}${code ? `: ${code}` : ""}; nothing to sign was printed. Make the salt file's directory writable and re-run commit.`, "input", { cause: error });
  }
  return target;
}

type DisputeState = Awaited<ReturnType<Ctx["dispute"]>>;

function disputeView(network: Network, dispute: DisputeState, now: bigint) {
  const secondsLeft = dispute.deadline === null ? null : dispute.deadline - now;
  return {
    id: dispute.id,
    courtId: dispute.courtId,
    hiddenVotes: dispute.court.hiddenVotes,
    numberOfChoices: dispute.numberOfChoices,
    period: dispute.period,
    periodName: dispute.periodName,
    deadline: dispute.deadline,
    deadlineAt: dispute.deadline === null ? null : isoOf(dispute.deadline),
    secondsLeft,
    deadlineIsUpperBound: dispute.deadlineIsUpperBound,
    ruled: dispute.ruled,
    round: dispute.round,
    tokensAtStakePerJuror: tok(network, dispute.tokensAtStakePerJuror[Number(dispute.round)] ?? 0n),
  };
}

function choiceCheck(choice: bigint, dispute: DisputeState) {
  if (choice > dispute.numberOfChoices) {
    throw new Error(`--choice ${choice} is out of range: dispute ${dispute.id} has ${dispute.numberOfChoices} choices (0 = refuse to arbitrate, 1..${dispute.numberOfChoices})`);
  }
}

/// commit and vote only (see MAX_LIST_CHOICES). Choice 0 and reveal (exactly
/// what was committed) stay allowed.
export function listBallotCheck(choice: bigint, dispute: { id: bigint; numberOfChoices: bigint }) {
  if (choice !== 0n && dispute.numberOfChoices > MAX_LIST_CHOICES) {
    throw new CliError(`dispute ${dispute.id} has numberOfChoices ${dispute.numberOfChoices} (> 1,000), where a choice can encode an answer (bytes32(answer) + 1): the helper refuses every non-zero choice there, even when the options are a list (every Reality.eth dispute has 2^256-1 or 2^256-2). Vote it in the Kleros Court interface; only choice 0 (refuse to arbitrate) is prepared here.`, "input");
  }
}

function overdueWarning(dispute: DisputeState, now: bigint, action: string) {
  if (dispute.deadline !== null && dispute.deadline < now) {
    return `The ${dispute.periodName} period's time is up (${isoOf(dispute.deadline)}). The contract still accepts the ${action} until anyone calls passPeriod, which can happen at any moment: send it now or it may be too late.`;
  }
  return null;
}

async function commit(cli: Cli): Promise<Output> {
  const salt = await readSaltFile(cli.saltFile as string);
  assertStrongSalt(salt.salt, salt.file);
  const { ctx, network, checks } = await open(cli);
  const address = cli.address as Address;
  const choice = cli.choice as bigint;
  const dispute = await ctx.dispute(cli.disputeId as bigint);
  if (!dispute.court.hiddenVotes) throw new Error(`dispute ${dispute.id} is in court ${dispute.courtId}, which uses open votes: there is no commit. Use vote in the vote period.`);
  choiceCheck(choice, dispute);
  listBallotCheck(choice, dispute);
  const binding = checkSaltBinding(await readSaltBinding(salt.file), salt.salt, network.chainId, dispute.id, dispute.round, salt.file);
  const block = await ctx.now();
  const { seats, source } = await ownedSeats(ctx, dispute, address);
  if (seats.length === 0) throw new Error(`${address} holds no seat in round ${dispute.round} of dispute ${dispute.id} (${source}).`);
  const committable = seats.filter((seat) => seat.commit === ZERO_BYTES32 && !seat.voted).map((seat) => seat.voteId);
  const blocking: string[] = [];
  const warnings = [...salt.warnings];
  if (dispute.ruled) blocking.push(`Dispute ${dispute.id} is already ruled.`);
  else if (dispute.period !== 1) blocking.push(`Dispute ${dispute.id} is in the "${dispute.periodName}" period, not "commit": castCommit would revert.${dispute.period === 0 ? " Wait for the commit period (seats → deadline)." : ""}`);
  if (committable.length === 0) blocking.push(`Every seat of ${address} in round ${dispute.round} is already committed (${seats.map((seat) => seat.voteId).join(", ")}); a vote ID commits once. Reveal it in the vote period.`);
  const overdue = overdueWarning(dispute, block.timestamp, "commit");
  if (overdue && dispute.period === 1) warnings.push(overdue);
  const hash = commitHash(choice, salt.salt);
  const data = encodeFunctionData({ abi: klerosLiquidAbi, functionName: "castCommit", args: [dispute.id, committable, hash] });
  let simulation: Record<string, unknown> | null = null;
  if (blocking.length === 0) {
    const result = await simulate(ctx, address, ctx.kl, data);
    simulation = result.ok ? { ok: true, estimatedGas: result.estimatedGas } : { ok: false, reason: result.reason };
    if (!result.ok) blocking.push(`Simulation of castCommit from ${address} failed: ${result.reason}. Do not sign.`);
  }
  // Bind the salt file to this dispute and round before any signable output exists.
  let saltBinding: Record<string, unknown> = { file: saltBindingPath(salt.file), status: binding.status === "matches" ? "matches" : "not-written (blocked)" };
  if (blocking.length === 0 && binding.status !== "matches") {
    const file = await writeSaltBinding(salt.file, binding.status === "replaces-stale", { network: network.key, chainId: network.chainId, disputeId: dispute.id.toString(), round: dispute.round.toString(), saltId: binding.id });
    saltBinding = { file, status: "created" };
  }
  return {
    ok: blocking.length === 0,
    kind: "kleros-v1-juror-commit",
    blocking,
    status: "REVIEW_ONLY_NOT_SUBMITTED",
    network: networkSummary(network),
    checks,
    address,
    dispute: disputeView(network, dispute, block.timestamp),
    seats: { source, owned: seats.map((seat) => ({ voteId: seat.voteId, committed: seat.commit !== ZERO_BYTES32, voted: seat.voted })), toCommit: committable },
    choice,
    commit: hash,
    saltFile: salt.file,
    saltBinding: {
      ...saltBinding,
      rule: saltBinding.status === "not-written (blocked)"
        ? "No binding was written: this salt file is not bound to any dispute yet. One fresh salt per dispute and round; never copy or reuse a salt file."
        : "One fresh salt per dispute and round: this salt file is now refused for any other dispute or round. Never copy or reuse a salt file.",
    },
    simulation,
    transaction: blocking.length === 0 ? transactionView(network, address, ctx.kl, "castCommit", data, { disputeID: dispute.id, voteIDs: committable, commit: hash }) : null,
    warnings: [...warnings, ...blocking],
    nextStep: blocking.length === 0
      ? `Before sending: the salt file and (network ${network.key}, dispute ${dispute.id}, round ${dispute.round}, vote IDs ${committable.join(",")}, choice ${choice}) must be stored durably — reveal needs exactly them. Then, with explicit approval, send exactly this transaction from ${address}; run receipt --tx <hash>; reveal as soon as the vote period opens.`
      : "BLOCKED: do not sign. Resolve every blocking item and re-run commit.",
  };
}

async function reveal(cli: Cli): Promise<Output> {
  const salt = await readSaltFile(cli.saltFile as string);
  const { ctx, network, checks } = await open(cli);
  const address = cli.address as Address;
  const choice = cli.choice as bigint;
  const dispute = await ctx.dispute(cli.disputeId as bigint);
  if (!dispute.court.hiddenVotes) throw new Error(`dispute ${dispute.id} is in court ${dispute.courtId}, which uses open votes: nothing was committed. Use vote.`);
  choiceCheck(choice, dispute);
  const block = await ctx.now();
  const { seats, source } = await ownedSeats(ctx, dispute, address);
  if (seats.length === 0) throw new Error(`${address} holds no seat in round ${dispute.round} of dispute ${dispute.id} (${source}).`);
  const expected = commitHash(choice, salt.salt);
  const pending = seats.filter((seat) => seat.commit !== ZERO_BYTES32 && !seat.voted);
  const matching = pending.filter((seat) => seat.commit.toLowerCase() === expected.toLowerCase()).map((seat) => seat.voteId);
  const other = pending.filter((seat) => seat.commit.toLowerCase() !== expected.toLowerCase()).map((seat) => seat.voteId);
  const neverCommitted = seats.filter((seat) => seat.commit === ZERO_BYTES32 && !seat.voted).map((seat) => seat.voteId);
  const blocking: string[] = [];
  const warnings = [...salt.warnings];
  if (dispute.ruled) blocking.push(`Dispute ${dispute.id} is already ruled.`);
  else if (dispute.period !== 2) blocking.push(`Dispute ${dispute.id} is in the "${dispute.periodName}" period, not "vote": castVote would revert.${dispute.period === 1 ? " Reveal once the vote period opens." : ""}`);
  if (matching.length === 0) {
    if (pending.length > 0) {
      blocking.push(`COMMIT MISMATCH: the stored commit of vote ID(s) ${other.join(", ")} is not keccak256(choice ${choice}, salt from ${salt.file}). This choice/salt pair is not what was committed; castVote would revert. Use exactly the choice and salt file of the commit.`);
    } else if (seats.every((seat) => seat.voted)) {
      blocking.push(`Every seat of ${address} in round ${dispute.round} has already voted.`);
    } else {
      blocking.push(`No seat of ${address} in round ${dispute.round} was committed, so none can be revealed (missed).`);
    }
  } else if (other.length > 0) {
    warnings.push(`Vote ID(s) ${other.join(", ")} hold a different commit: reveal them separately with the choice and salt they were committed with.`);
  }
  if (neverCommitted.length > 0) warnings.push(`Vote ID(s) ${neverCommitted.join(", ")} were never committed and cannot be revealed (missed).`);
  const overdue = overdueWarning(dispute, block.timestamp, "reveal");
  if (overdue && dispute.period === 2) warnings.push(overdue);
  const data = encodeFunctionData({ abi: klerosLiquidAbi, functionName: "castVote", args: [dispute.id, matching, choice, salt.salt] });
  let simulation: Record<string, unknown> | null = null;
  if (blocking.length === 0) {
    const result = await simulate(ctx, address, ctx.kl, data);
    simulation = result.ok ? { ok: true, estimatedGas: result.estimatedGas } : { ok: false, reason: result.reason };
    if (!result.ok) blocking.push(`Simulation of castVote (reveal) from ${address} failed: ${result.reason}. Do not sign.`);
  }
  let writtenTo: string | null = null;
  if (blocking.length === 0 && cli.txOut) {
    writtenTo = path.resolve(cli.txOut);
    const body = JSON.stringify({ chainId: network.chainId, from: address, to: ctx.kl, value: "0", data, functionName: "castVote", disputeId: dispute.id.toString(), round: dispute.round.toString(), voteIds: matching.map(String) }, null, 2);
    try {
      await writeFile(writtenTo, `${body}\n`, { mode: 0o600, flag: "wx" });
    } catch (error) {
      const code = (error as { code?: string }).code;
      throw new CliError(`cannot write --tx-out ${JSON.stringify(writtenTo)}${code === "EEXIST" ? ": the file already exists (never overwritten)" : code ? `: ${code}` : ""}`, "input", { cause: error });
    }
  }
  return {
    ok: blocking.length === 0,
    kind: "kleros-v1-juror-reveal",
    blocking,
    status: "REVIEW_ONLY_NOT_SUBMITTED",
    network: networkSummary(network),
    checks,
    address,
    dispute: disputeView(network, dispute, block.timestamp),
    seats: {
      source,
      owned: seats.map((seat) => ({ voteId: seat.voteId, committed: seat.commit !== ZERO_BYTES32, voted: seat.voted })),
      commitMatches: matching,
      commitDiffers: other,
      neverCommitted,
    },
    choice,
    saltFile: salt.file,
    simulation,
    transaction: blocking.length === 0
      ? {
        ...transactionView(network, address, ctx.kl, "castVote", null, { disputeID: dispute.id, voteIDs: matching, choice, salt: "<withheld>" }),
        dataWithheld: "The calldata contains the salt, so it is never printed. It is written only to --tx-out (mode 0600).",
        writtenTo,
      }
      : null,
    warnings: [...warnings, ...blocking],
    nextStep: blocking.length === 0
      ? writtenTo
        ? `Send exactly the transaction in ${writtenTo} from ${address} now (vote period), then run receipt --tx <hash> and delete the file.`
        : "Commit matches and simulation passed. Re-run with --tx-out <new file> to write the signable transaction (it contains the salt, so it never goes to stdout)."
      : "BLOCKED: do not sign. Resolve every blocking item and re-run reveal.",
  };
}

async function vote(cli: Cli): Promise<Output> {
  const { ctx, network, checks } = await open(cli);
  const address = cli.address as Address;
  const choice = cli.choice as bigint;
  const dispute = await ctx.dispute(cli.disputeId as bigint);
  if (dispute.court.hiddenVotes) throw new Error(`dispute ${dispute.id} is in court ${dispute.courtId}, which uses hidden votes: commit (commit period) then reveal (vote period).`);
  choiceCheck(choice, dispute);
  listBallotCheck(choice, dispute);
  const block = await ctx.now();
  const { seats, source } = await ownedSeats(ctx, dispute, address);
  if (seats.length === 0) throw new Error(`${address} holds no seat in round ${dispute.round} of dispute ${dispute.id} (${source}).`);
  const votable = seats.filter((seat) => !seat.voted).map((seat) => seat.voteId);
  const blocking: string[] = [];
  const warnings: string[] = [];
  if (dispute.ruled) blocking.push(`Dispute ${dispute.id} is already ruled.`);
  else if (dispute.period !== 2) blocking.push(`Dispute ${dispute.id} is in the "${dispute.periodName}" period, not "vote": castVote would revert.`);
  if (votable.length === 0) blocking.push(`Every seat of ${address} in round ${dispute.round} has already voted.`);
  const overdue = overdueWarning(dispute, block.timestamp, "vote");
  if (overdue && dispute.period === 2) warnings.push(overdue);
  const data = encodeFunctionData({ abi: klerosLiquidAbi, functionName: "castVote", args: [dispute.id, votable, choice, 0n] });
  let simulation: Record<string, unknown> | null = null;
  if (blocking.length === 0) {
    const result = await simulate(ctx, address, ctx.kl, data);
    simulation = result.ok ? { ok: true, estimatedGas: result.estimatedGas } : { ok: false, reason: result.reason };
    if (!result.ok) blocking.push(`Simulation of castVote from ${address} failed: ${result.reason}. Do not sign.`);
  }
  return {
    ok: blocking.length === 0,
    kind: "kleros-v1-juror-vote",
    blocking,
    status: "REVIEW_ONLY_NOT_SUBMITTED",
    network: networkSummary(network),
    checks,
    address,
    dispute: disputeView(network, dispute, block.timestamp),
    seats: { source, owned: seats.map((seat) => ({ voteId: seat.voteId, voted: seat.voted })), toVote: votable },
    choice,
    simulation,
    transaction: blocking.length === 0 ? transactionView(network, address, ctx.kl, "castVote", data, { disputeID: dispute.id, voteIDs: votable, choice, salt: 0n }) : null,
    warnings: [...warnings, ...blocking],
    nextStep: blocking.length === 0
      ? `With explicit approval, send exactly this transaction from ${address}, then run receipt --tx <hash>.`
      : "BLOCKED: do not sign. Resolve every blocking item and re-run vote.",
  };
}

async function readJustificationFile(file: string) {
  const resolved = path.resolve(file);
  let bytes: Uint8Array;
  try {
    if (!(await stat(resolved)).isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTFILE" });
    bytes = await readFile(resolved);
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw new CliError(`cannot read --text-file ${JSON.stringify(resolved)}${code === "ENOENT" ? ": no such file" : code ? `: ${code}` : ""}`, "input", { cause: error });
  }
  return { file: resolved, text: parseJustificationText(bytes, resolved) };
}

/// Off-chain and prepare-only: builds the justification the service verifies and
/// the exact message the juror signs, checks a signature, writes the request
/// body. It never signs and never posts.
async function justify(cli: Cli): Promise<Output> {
  const text = await readJustificationFile(cli.textFile as string);
  const { ctx, network, checks } = await open(cli);
  const address = cli.address as Address;
  const dispute = await ctx.dispute(cli.disputeId as bigint);
  const block = await ctx.now();
  const [{ seats, source }, account] = await Promise.all([ownedSeats(ctx, dispute, address), ctx.accountKind(address)]);
  if (seats.length === 0) throw new Error(`${address} holds no seat in round ${dispute.round} of dispute ${dispute.id} (${source}).`);
  const hidden = dispute.court.hiddenVotes;
  const action = hidden ? "reveal" : "vote";
  const committed = (seat: SeatState) => seat.commit !== ZERO_BYTES32;
  const foreign = (cli.voteIds ?? []).filter((voteId) => !seats.some((seat) => seat.voteId === voteId));
  if (foreign.length > 0) throw new Error(`--vote-ids ${foreign.join(",")}: not seats of ${address} in round ${dispute.round} of dispute ${dispute.id} (its seats there: ${seats.map((seat) => seat.voteId).join(", ")}). The service accepts only the poster's own seats.`);
  // Default: every seat of the current round that can still vote.
  const chosen = cli.voteIds ? seats.filter((seat) => cli.voteIds!.includes(seat.voteId)) : seats.filter((seat) => !seat.voted && (!hidden || committed(seat)));
  const voteIds = chosen.map((seat) => seat.voteId);
  const blocking: string[] = [];
  const warnings: string[] = [];
  if (dispute.ruled) blocking.push(`Dispute ${dispute.id} is already ruled.`);
  else if (dispute.period === 1) blocking.push(`Dispute ${dispute.id} is in the commit period: a justification is public as soon as it is posted, so it would expose the choice before the reveal. Post it in the vote period, right before the reveal.`);
  else if (dispute.period !== 2) blocking.push(`Dispute ${dispute.id} is in the "${dispute.periodName}" period, not "vote": ${dispute.period === 0 ? `voting has not started. Post a justification in the vote period, right before the ${action}.` : "voting is over, and the service accepts a justification only for a seat that has not voted."}`);
  const voted = chosen.filter((seat) => seat.voted).map((seat) => seat.voteId);
  const missed = hidden ? chosen.filter((seat) => !seat.voted && !committed(seat)).map((seat) => seat.voteId) : [];
  if (blocking.length === 0) { // vote period: which seats can still vote
    if (voteIds.length === 0) {
      blocking.push(seats.every((seat) => seat.voted)
        ? `Every seat of ${address} in round ${dispute.round} has already voted. A justification must be posted before castVote; the service refuses it now.`
        : `No seat of ${address} in round ${dispute.round} can still vote: none was committed (missed).`);
    }
    if (voted.length > 0) blocking.push(`Vote ID(s) ${voted.join(", ")} already voted. A justification must be posted before castVote; the service refuses a voted seat.`);
    if (missed.length > 0) blocking.push(`Vote ID(s) ${missed.join(", ")} were never committed, so they cannot be revealed (missed): a justification there would explain no vote.`);
  }
  if (account.kind === "contract") blocking.push(`${address} has contract code. The service accepts only an EIP-191 personal_sign signature that recovers to the juror address itself (no ERC-1271), which a contract wallet cannot make.`);
  const overdue = overdueWarning(dispute, block.timestamp, action);
  if (overdue && dispute.period === 2) warnings.push(`${overdue} Skip the justification: never delay the ${action} for one.`);

  const object = justificationObject(dispute.id, dispute.round, voteIds, text.text);
  const message = justificationMessage(object);
  const registration = justificationRegistrationMessage(address);
  const verify = async (flag: string, signed: string, value: Hex, what: string, fix: string) => {
    let recovered: Address | null = null;
    let reason = "";
    try {
      recovered = await recoverMessageAddress({ message: signed, signature: value });
    } catch (error) {
      reason = shortError(error);
    }
    if (recovered === address) checks.push({ name: flag.slice(2), status: "ok", detail: `The EIP-191 signature of ${what} recovers to ${address}.` });
    else blocking.push(`${flag} does not recover to ${address} for ${what} (${recovered ? `it recovers to ${recovered}` : reason}): the service would refuse it. Re-run justify without signatures and have ${address}'s own key sign ${fix}.`);
    return { value, recovered, matches: recovered === address };
  };
  let signature: Record<string, unknown> | null = null;
  let registrationSignature: Record<string, unknown> | null = null;
  if (blocking.length === 0 && cli.signature && cli.registrationSignature) {
    signature = await verify("--signature", message, cli.signature, "this exact justification message", "`signing.message`; the text file and vote IDs must be the ones signed");
    registrationSignature = await verify("--registration-signature", registration, cli.registrationSignature, "the registration message", "`signing.registration.message`");
  }
  const ready = blocking.length === 0;
  const body = { account: address, chainId: network.chainId, derived: address, derivedSignature: cli.registrationSignature ?? null, justification: object, signature: cli.signature ?? null };
  let writtenTo: string | null = null;
  if (ready && cli.signature && cli.registrationSignature && cli.out) {
    writtenTo = path.resolve(cli.out);
    try {
      await writeFile(writtenTo, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    } catch (error) {
      const code = (error as { code?: string }).code;
      throw new CliError(`cannot write --out ${JSON.stringify(writtenTo)}${code === "EEXIST" ? ": the file already exists (never overwritten)" : code ? `: ${code}` : ""}`, "input", { cause: error });
    }
  }
  return {
    ok: ready,
    kind: "kleros-v1-juror-justify",
    blocking,
    status: "REVIEW_ONLY_NOT_SUBMITTED",
    network: networkSummary(network),
    checks,
    address,
    dispute: disputeView(network, dispute, block.timestamp),
    seats: { source, owned: seats.map((seat) => ({ voteId: seat.voteId, committed: committed(seat), voted: seat.voted })), toJustify: voteIds },
    textFile: text.file,
    justification: ready ? object : null,
    signing: ready
      ? {
        method: "EIP-191 personal_sign",
        signer: address,
        message,
        messageHex: stringToHex(message),
        registration: { message: registration, messageHex: stringToHex(registration) },
        rule: "Sign both messages exactly (UTF-8; each `messageHex` is the same bytes) with the signer's key: an EOA or an EIP-7702 delegated EOA; a contract wallet cannot. `message` is the justification (→ --signature). `registration.message` registers the juror's own address as its justification signer, which the service requires before it accepts a post (→ --registration-signature); it grants nothing else.",
      }
      : null,
    signature,
    registrationSignature,
    request: ready ? { method: "POST", url: JUSTIFICATION_POST_URL, contentType: "application/json", body } : null,
    writtenTo,
    curl: writtenTo ? justificationCurl(writtenTo) : null,
    readBack: justificationReadUrl(network.chainId, dispute.id, dispute.round),
    note: "Off-chain and optional: the vote is complete without it. Public as soon as it is posted. Posting again for the same vote IDs replaces the text. This command never posts.",
    warnings: [...warnings, ...blocking],
    nextStep: !ready
      ? "BLOCKED: do not sign or post. Resolve every blocking item and re-run justify, or skip the justification: the vote is complete without one."
      : !cli.signature
        ? `Show the user the exact text and get approval. Then ${address}'s own key signs \`signing.message\` and \`signing.registration.message\` (EIP-191 personal_sign); re-run justify with the same flags plus --signature 0x… --registration-signature 0x… --out <new file>. Never delay the ${action} for it.`
        : writtenTo
          ? `Signatures verified. Post with \`curl\` (200 echoes the justification; 400 returns {"error": …} and does not block the vote), confirm with the readBack GET URL, then ${action} at once.`
          : "Signatures verified. Re-run with --out <new file> to write the request body and get the curl command.",
  };
}

/// The round a castCommit / castVote mined in block `minedIn` acted on, and the
/// state of its vote IDs there. Both act on the dispute's last round when they
/// run, read from getDispute at block `minedIn - 1` (`exact`). Vote IDs restart
/// every round, and in an open-vote round the same choice reflects any castVote,
/// so no later state can tell the rounds apart. When that block's state is not
/// served, the newest owned round that reflects the call is taken (else the newest
/// owned one), and `newerUnreflected` lists the newer owned rounds that do not
/// reflect it.
async function roundOwning(ctx: Ctx, disputeId: bigint, voteIds: readonly bigint[], from: Address, reflects: (vote: SeatState) => boolean, minedIn: bigint) {
  const dispute = await ctx.dispute(disputeId);
  const ownedVotes = async (round: bigint) => {
    const length = dispute.votesLengths[Number(round)];
    if (length === undefined || voteIds.some((voteId) => voteId >= length)) return null;
    const votes = await mapLimit([...voteIds], READ_CONCURRENCY, (voteId) => ctx.vote(disputeId, round, voteId));
    return votes.every((one) => one.account === from) ? votes : null;
  };
  let ranIn: bigint | null = null;
  let unreadable: string | null = null;
  try {
    ranIn = await ctx.lastRoundAt(disputeId, minedIn - 1n);
  } catch (error) {
    unreadable = shortError(error);
  }
  if (ranIn !== null) {
    const votes = await ownedVotes(ranIn);
    return { dispute, round: ranIn as bigint | null, exact: true, owned: votes !== null, votes: votes ?? [], newerUnreflected: [] as bigint[], unreadable };
  }
  const newerUnreflected: bigint[] = [];
  let newestOwned: { round: bigint; votes: SeatState[] } | null = null;
  for (let round = dispute.round; round >= 0n; round -= 1n) {
    const votes = await ownedVotes(round);
    if (votes === null) continue;
    if (votes.every(reflects)) return { dispute, round, exact: false, owned: true, votes, newerUnreflected, unreadable };
    newestOwned ??= { round, votes };
    newerUnreflected.push(round);
  }
  return { dispute, round: newestOwned?.round ?? null, exact: false, owned: newestOwned !== null, votes: newestOwned?.votes ?? [], newerUnreflected: [] as bigint[], unreadable };
}

type ReceiptLog = { address: Address; data: Hex; topics: readonly Hex[] };
type DecodedCall = { functionName: string; args?: readonly unknown[] };

function stakeSetEvents(ctx: Ctx, logs: readonly ReceiptLog[], account: Address) {
  return logs.flatMap((log) => {
    if (getAddress(log.address) !== ctx.kl) return [];
    try {
      const event = decodeEventLog({ abi: klerosLiquidAbi, data: log.data, topics: log.topics as never });
      if (event.eventName !== "StakeSet") return [];
      const args = event.args as { _address: Address; _subcourtID: bigint; _stake: bigint; _newTotalStake: bigint };
      return getAddress(args._address) === account ? [{ courtId: args._subcourtID, stake: args._stake, newTotalStake: args._newTotalStake }] : [];
    } catch {
      return [];
    }
  });
}

type TokenEvent = { token: Address; event: "Transfer" | "Approval"; from: Address | null; to: Address | null; owner: Address | null; spender: Address | null; value: bigint };
function tokenEvents(logs: readonly ReceiptLog[]): TokenEvent[] {
  return logs.flatMap((log) => {
    try {
      const event = decodeEventLog({ abi: tokenAbi, data: log.data, topics: log.topics as never });
      if (event.eventName !== "Transfer" && event.eventName !== "Approval") return [];
      const args = event.args as { from?: Address; to?: Address; owner?: Address; spender?: Address; value: bigint };
      const addr = (value?: Address) => (value ? getAddress(value) : null);
      return [{ token: getAddress(log.address), event: event.eventName, from: addr(args.from), to: addr(args.to), owner: addr(args.owner), spender: addr(args.spender), value: args.value }];
    } catch {
      return [];
    }
  });
}

function tokenSymbolOf(network: Network, token: Address) {
  if (token === getAddress(network.stakeToken)) return network.stakeSymbol;
  if (network.xPnk && token === getAddress(network.xPnk)) return "xPNK";
  return token;
}
const showEvents = (network: Network, events: readonly TokenEvent[]) => events.map((one) => ({
  token: one.token,
  symbol: tokenSymbolOf(network, one.token),
  event: one.event,
  ...(one.event === "Transfer" ? { from: one.from, to: one.to } : { owner: one.owner, spender: one.spender }),
  value: one.value,
  amount: formatUnits(one.value, TOKEN_DECIMALS),
}));

/// Confirm one juror call sent straight to KlerosLiquid from the receipt's
/// StakeSet logs or KlerosLiquid's state. `juror` is the sender; `minedIn` is the
/// transaction's block.
async function jurorCallEffect(ctx: Ctx, decoded: DecodedCall, juror: Address, logs: readonly ReceiptLog[], minedIn: bigint, succeeded: boolean, blocking: string[], warnings: string[]): Promise<Record<string, unknown>> {
  const { network } = ctx;
  const args = decoded.args ?? [];
  if (decoded.functionName === "setStake") {
    const [courtId, amount] = args as readonly [bigint, bigint];
    const events = stakeSetEvents(ctx, logs, juror);
    const matching = events.filter((one) => one.courtId === courtId && one.stake === amount);
    let stakeStatus: string;
    let queued: unknown = null;
    if (!succeeded) stakeStatus = "reverted";
    else if (matching.length > 0) stakeStatus = "applied";
    else if (events.length > 0) {
      stakeStatus = "unexpected";
      blocking.push(`The StakeSet event(s) for ${juror} (${events.map((one) => `court ${one.courtId}: ${showTok(network, one.stake)}`).join(", ")}) do not match setStake(court ${courtId}, ${showTok(network, amount)}).`);
    } else {
      const pending = await ctx.pendingStakes(juror);
      const match = pending.mine.find((row) => row.courtId === courtId && row.stake === amount);
      queued = match ? { index: match.index } : null;
      if (match) {
        stakeStatus = "queued";
        warnings.push(`No StakeSet: the change was QUEUED as delayedSetStakes[${match.index}] (the call ran outside the staking phase). executeDelayedSetStakes applies it in a staking phase and drops it SILENTLY if invalid then; confirm with status.`);
      } else {
        stakeStatus = "queued-no-longer-pending";
        warnings.push("No StakeSet: the change was queued (outside the staking phase) and is no longer pending — it was applied or dropped. Check status to see which.");
      }
    }
    return { function: "setStake", account: juror, courtId, stake: tok(network, amount), stakeStatus, stakeSet: events.map((one) => ({ courtId: one.courtId, stake: tok(network, one.stake), newTotalStake: tok(network, one.newTotalStake) })), queued };
  }
  // castCommit / castVote
  const disputeId = args[0] as bigint;
  const voteIds = [...(args[1] as readonly bigint[])];
  if (decoded.functionName === "castVote") registerSalt(args[3] as bigint); // never printed, even if echoed
  // A hidden-vote reveal also matches its round's commit: with one fresh salt per
  // round, the same choice voted again after an appeal does not reflect it.
  const reflects = (one: SeatState) => decoded.functionName === "castCommit"
    ? one.commit.toLowerCase() === (args[2] as Hex).toLowerCase()
    : one.voted && one.choice === (args[2] as bigint)
      && (one.commit === ZERO_BYTES32 || one.commit.toLowerCase() === commitHash(args[2] as bigint, args[3] as bigint).toLowerCase());
  const found = await roundOwning(ctx, disputeId, voteIds, juror, reflects, minedIn);
  const seats = found.votes.map((one) => ({
    voteId: one.voteId,
    committed: one.commit !== ZERO_BYTES32,
    voted: one.voted,
    choice: one.voted ? one.choice : null,
    matchesTransaction: reflects(one),
  }));
  const ids = voteIds.join(", ");
  const fn = decoded.functionName;
  if (succeeded && voteIds.length === 0) blocking.push(`This ${fn} lists no vote ID: it changed no seat.`);
  if (succeeded && found.exact && !found.owned) blocking.push(`${juror} does not own vote IDs ${ids} in round ${found.round} of dispute ${disputeId}, the round this ${fn} acted on (the last one at block ${minedIn - 1n}): it changed none of them.`);
  if (succeeded && !found.exact && found.round === null) blocking.push(`Could not find a round of dispute ${disputeId} in which ${juror} owns vote IDs ${ids}.`);
  if (succeeded && found.owned && seats.some((one) => !one.matchesTransaction)) blocking.push(`The chain state of vote IDs ${ids} in round ${found.round} does not reflect this ${fn}.`);
  if (!found.exact && found.round !== null) {
    warnings.push(`The dispute's state at block ${minedIn - 1n} could not be read (${found.unreadable}), so the round this ${fn} ran in was inferred from the current state: round ${found.round}. An RPC that still serves that block's state reads it exactly.`);
    const newer = found.newerUnreflected;
    const current = newer[0] === found.dispute.round;
    if (succeeded && newer.length > 0) {
      const also = `Vote IDs ${ids} are also ${juror}'s in the newer round${newer.length > 1 ? "s" : ""} ${newer.join(", ")}${current ? ` (round ${newer[0]} is the current round)` : ""}, whose state does not reflect this ${fn}.`;
      const next = `run seats --dispute ${disputeId}${current ? " and act on its actionRequired" : ""}.`;
      warnings.push(`${also} A direct call that succeeds changes the round it runs in, so this one ran in an earlier round: ${next}`);
    }
  }
  return {
    function: fn,
    account: juror,
    disputeId,
    round: found.round,
    roundExact: found.exact,
    voteIds,
    ...(decoded.functionName === "castCommit" ? { commit: args[2] } : { choice: args[2], salt: args[3] !== 0n ? "<withheld>" : 0n }),
    seats,
    period: found.dispute.periodName,
  };
}

/// A transaction sent straight to xPNK, the stake token or the faucet must be one
/// of the exact calls the helper prepares, with the event that proves it.
function tokenCallEffect(ctx: Ctx, hash: Hex, input: Hex, from: Address, to: Address, logs: readonly ReceiptLog[], succeeded: boolean, blocking: string[]): Record<string, unknown> {
  const { network } = ctx;
  const xPnk = network.xPnk ? getAddress(network.xPnk) : null;
  const faucetAddress = network.faucet ? getAddress(network.faucet) : null;
  const events = tokenEvents(logs);
  const target = to === xPnk ? "xPNK" : to === faucetAddress ? "faucet" : network.stakeSymbol;
  const decode = (abi: readonly unknown[]) => {
    try { return decodeFunctionData({ abi: abi as never, data: input }) as DecodedCall; } catch { return null; }
  };
  const name = (decode(to === faucetAddress ? faucetAbi : tokenAbi) ?? decode(tokenOtherAbi))?.functionName ?? `(unknown selector ${input.slice(0, 10)})`;
  const notPrepared = (detail = "") => {
    blocking.push(`Transaction ${hash} calls ${target}.${name}${detail}, which is not a transaction this helper prepared (it prepares only xPNK.approve(stPNK, amount), stPNK.deposit(amount) and the Ethereum Sepolia faucet's request()). Nothing about it is verified here.`);
    return { function: `${target}.${name}`, prepared: false, events: showEvents(network, events) };
  };
  if (to === xPnk) {
    const decoded = decode(tokenAbi);
    if (decoded?.functionName !== "approve") return notPrepared();
    const [spender, amount] = decoded.args as readonly [Address, bigint];
    if (getAddress(spender) !== ctx.token) return notPrepared(` to ${getAddress(spender)} (not stPNK ${ctx.token})`);
    const confirmed = events.some((one) => one.token === xPnk && one.event === "Approval" && one.owner === from && one.spender === ctx.token && one.value === amount);
    if (succeeded && !confirmed) blocking.push(`xPNK.approve(stPNK, ${formatUnits(amount, TOKEN_DECIMALS)}) emitted no matching Approval(${from}, stPNK, ${formatUnits(amount, TOKEN_DECIMALS)}) event.`);
    return { function: "xPNK.approve", spender: ctx.token, amount: { wei: amount, amount: formatUnits(amount, TOKEN_DECIMALS), symbol: "xPNK" }, confirmed, events: showEvents(network, events) };
  }
  if (to === ctx.token && xPnk) {
    const decoded = decode(tokenAbi);
    if (decoded?.functionName !== "deposit") return notPrepared();
    const [amount] = decoded.args as readonly [bigint];
    const minted = events.some((one) => one.token === ctx.token && one.event === "Transfer" && one.from === ZERO_ADDRESS && one.to === from && one.value === amount);
    const pulled = events.some((one) => one.token === xPnk && one.event === "Transfer" && one.from === from && one.to === ctx.token && one.value === amount);
    if (succeeded && !(minted && pulled)) blocking.push(`stPNK.deposit(${formatUnits(amount, TOKEN_DECIMALS)}) did not emit both the stPNK mint to ${from} and the xPNK transfer from ${from} to stPNK for that amount.`);
    return { function: `${network.stakeSymbol}.deposit`, amount: tok(network, amount), confirmed: minted && pulled, events: showEvents(network, events) };
  }
  if (to === faucetAddress) {
    const decoded = decode(faucetAbi);
    if (decoded?.functionName !== "request") return notPrepared();
    const payout = events.find((one) => one.token === ctx.token && one.event === "Transfer" && one.from === faucetAddress && one.to === from && one.value > 0n);
    if (succeeded && !payout) blocking.push(`faucet.request() emitted no ${network.stakeSymbol} Transfer from the faucet to ${from}.`);
    return { function: "faucet.request", received: payout ? tok(network, payout.value) : null, confirmed: Boolean(payout), events: showEvents(network, events) };
  }
  return notPrepared(); // e.g. a call straight to Sepolia test PNK: the helper prepares none
}

/// Confirms only transactions sent straight to one of the helper's contracts.
async function receipt(cli: Cli): Promise<Output> {
  const { ctx, network, checks } = await open(cli);
  const hash = cli.tx as Hex;
  let transactionReceipt;
  let transaction;
  try {
    [transactionReceipt, transaction] = await Promise.all([ctx.rpc.getTransactionReceipt({ hash }), ctx.rpc.getTransaction({ hash })]);
  } catch (error) {
    if ([...causeChain(error)].some((cause) => cause.name === "TransactionReceiptNotFoundError" || cause.name === "TransactionNotFoundError")) {
      throw new CliError(`transaction ${hash} is not known to this ${network.label} RPC: not mined yet, sent on another network, or older than the history this RPC keeps (public Ethereum Sepolia RPCs prune old blocks; retry with an archive RPC)`, "input", { cause: error });
    }
    throw readFailure(error, "", `reading transaction ${hash}`);
  }
  const from = getAddress(transaction.from);
  const to = transaction.to ? getAddress(transaction.to) : null;
  const logs = transactionReceipt.logs as unknown as ReceiptLog[];
  const blocking: string[] = [];
  const warnings: string[] = [];
  const succeeded = transactionReceipt.status === "success";
  if (!succeeded) blocking.push(`Transaction ${hash} REVERTED: it changed nothing. Do not report success.`);
  const tokenTargets: Address[] = [ctx.token, ...(network.xPnk ? [getAddress(network.xPnk)] : []), ...(network.faucet ? [getAddress(network.faucet)] : [])];
  let effect: Record<string, unknown> = {};
  if (to === ctx.kl) {
    let decoded: DecodedCall | null;
    try {
      decoded = decodeFunctionData({ abi: klerosLiquidAbi, data: transaction.input }) as DecodedCall;
    } catch {
      decoded = null;
    }
    if (decoded && (JUROR_CALLS as readonly string[]).includes(decoded.functionName)) {
      effect = await jurorCallEffect(ctx, decoded, from, logs, transactionReceipt.blockNumber, succeeded, blocking, warnings);
    } else {
      let name = `(unknown selector ${transaction.input.slice(0, 10)})`;
      try { name = decodeFunctionData({ abi: klerosLiquidOtherAbi, data: transaction.input }).functionName; } catch { if (decoded) name = decoded.functionName; }
      blocking.push(`Transaction ${hash} calls KlerosLiquid.${name}, which is not a juror transaction this helper verifies (setStake, castCommit, castVote).`);
      effect = { function: name };
    }
  } else if (to !== null && tokenTargets.includes(to)) {
    effect = tokenCallEffect(ctx, hash, transaction.input, from, to, logs, succeeded, blocking);
  } else {
    const targets = ["KlerosLiquid", network.stakeSymbol, ...(network.xPnk ? ["xPNK"] : []), ...(network.faucet ? ["the test-PNK faucet"] : [])];
    blocking.push(`Transaction ${hash} was sent to ${to ?? "no address (contract creation)"}. The helper confirms only transactions sent straight to ${targets.slice(0, -1).join(", ")} or ${targets[targets.length - 1]} on ${network.label}: check the result with seats --dispute ID (a vote) or status (a stake) instead.`);
  }
  warnings.push(...blocking);
  return {
    ok: blocking.length === 0,
    kind: "kleros-v1-juror-receipt",
    blocking,
    network: networkSummary(network),
    checks,
    transactionHash: hash,
    transactionUrl: `${network.explorer}/tx/${hash}`,
    status: transactionReceipt.status,
    blockNumber: transactionReceipt.blockNumber,
    from,
    to,
    effect,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// --human review text
// ---------------------------------------------------------------------------
const TITLES: Record<string, string> = {
  "kleros-v1-juror-status": "JUROR STATUS",
  "kleros-v1-juror-seats": "SEATS",
  "kleros-v1-juror-stake": "STAKE — REVIEW ONLY",
  "kleros-v1-juror-wrap": "WRAP xPNK → stPNK — REVIEW ONLY",
  "kleros-v1-juror-faucet": "TEST-PNK FAUCET — REVIEW ONLY",
  "kleros-v1-juror-commit": "COMMIT — REVIEW ONLY",
  "kleros-v1-juror-reveal": "REVEAL — REVIEW ONLY",
  "kleros-v1-juror-vote": "VOTE — REVIEW ONLY",
  "kleros-v1-juror-justify": "JUSTIFICATION — REVIEW ONLY",
  "kleros-v1-juror-receipt": "RECEIPT",
};
const fmt = (value: unknown): string => {
  if (value && typeof value === "object" && "amount" in value && "symbol" in value) return `${(value as { amount: string }).amount} ${(value as { symbol: string }).symbol}`;
  if (Array.isArray(value)) return value.map(fmt).join(", ");
  return String(value);
};

export function formatHuman(output: Output): string {
  const o = output as Output & Record<string, any>;
  const lines: string[] = [`KLEROS V1 JUROR — ${TITLES[o.kind] ?? o.kind}`, "Nothing was signed or sent by this command.", ""];
  if (o.blocking.length > 0) lines.push("!!! BLOCKED — DO NOT SIGN OR BROADCAST !!!", ...o.blocking.map((item: string) => `!!! ${item}`), "");
  if (o.network) lines.push(`NETWORK: ${o.network.label} (chain ${o.network.chainId})${o.network.production ? "" : " — TEST NETWORK"}`);
  if (o.checks?.length) lines.push("CHECKS", ...o.checks.map((c: Check) => `[${c.status.toUpperCase()}] ${c.name}: ${c.detail}`));
  lines.push("");
  if (o.phase) lines.push(`PHASE: ${o.phase.name} — ${o.phase.note}`);
  if (o.address) lines.push(`ADDRESS: ${o.address}`);
  switch (o.kind) {
    case "kleros-v1-juror-status":
      lines.push(`Balance ${fmt(o.balance)} · staked ${fmt(o.stakedTokens)} · locked ${fmt(o.lockedTokens)} · gas ${fmt(o.nativeBalance)}${o.xPnkBalance ? ` · ${fmt(o.xPnkBalance)}` : ""}`,
        `Courts: ${o.courts.length ? o.courts.map((c: any) => `${c.id}: ${fmt(c.stake)}${c.alsoCountsIn.length ? ` (also counts in ${c.alsoCountsIn.join(", ")})` : ""}`).join("; ") : "none"}`,
        `Queued changes: ${o.pendingStakeChanges.mine.length ? o.pendingStakeChanges.mine.map((r: any) => `#${r.index} court ${r.courtId} → ${fmt(r.stake)}`).join("; ") : "none"}`);
      break;
    case "kleros-v1-juror-seats":
      lines.push(`Scanned blocks ${o.scanned.fromBlock}-${o.scanned.toBlock} (${o.scanned.drawLogs} Draw logs)`);
      if (o.disputes.length === 0) lines.push("No seats found in that range.");
      for (const d of o.disputes) {
        lines.push(`DISPUTE ${d.disputeId} — court ${d.courtId}, ${d.hiddenVotes ? "commit-reveal" : "open"}, ${d.numberOfChoices} choices, period ${d.periodName}${d.deadlineAt ? `, time up ${d.deadlineAt} (${d.secondsLeft} s)${d.deadlineIsUpperBound ? " at the latest: appeal round, ends as soon as drawing completes" : ""}` : ""}, round ${d.currentRound}: ACTION ${String(d.actionRequired).toUpperCase()}${d.missedEarlierRounds.length ? ` (missed in earlier rounds: ${d.missedEarlierRounds.join(", ")})` : ""}`);
        for (const r of d.rounds) lines.push(`   round ${r.round}${r.current ? " (current)" : ""}: ${r.seats.map((s: any) => `vote ${s.voteId} ${s.voted ? `voted ${s.choice}` : s.committed ? "committed" : "open"} → ${s.action}`).join("; ")}`);
      }
      break;
    case "kleros-v1-juror-stake":
      lines.push(`COURT ${o.court.id}: ${fmt(o.stake.currentInCourt)} → ${fmt(o.stake.newInCourt)}; total ${fmt(o.stake.currentTotal)} → ${fmt(o.stake.newTotal)} of balance ${fmt(o.stake.balance)}`, `EXPOSURE: ${o.exposure.note}`);
      break;
    case "kleros-v1-juror-wrap":
      lines.push(`xPNK balance ${o.xPnk.balance}, allowance to stPNK ${o.xPnk.allowanceToStPnk}; wrapping ${fmt(o.amount)}`);
      break;
    case "kleros-v1-juror-faucet":
      lines.push(`Faucet holds ${fmt(o.faucet.balance)}; pays ${fmt(o.faucet.payout)} once per address; already used by this address: ${o.faucet.alreadyUsedByAddress}`);
      break;
    case "kleros-v1-juror-commit":
    case "kleros-v1-juror-reveal":
    case "kleros-v1-juror-vote":
    case "kleros-v1-juror-justify":
      lines.push(`DISPUTE ${o.dispute.id}: court ${o.dispute.courtId}, period ${o.dispute.periodName}${o.dispute.deadlineAt ? ` (time up ${o.dispute.deadlineAt}, ${o.dispute.secondsLeft} s${o.dispute.deadlineIsUpperBound ? ", at the latest: appeal round" : ""})` : ""}, round ${o.dispute.round}, ${o.dispute.numberOfChoices} choices, ${fmt(o.dispute.tokensAtStakePerJuror)} at stake per seat`,
        `Seats (${o.seats.source}): ${o.seats.owned.map((s: any) => s.voteId).join(", ")}`);
      if (o.choice !== undefined) lines.push(`Choice: ${o.choice}`);
      if (o.commit) lines.push(`Commit: ${o.commit}`);
      if (o.saltBinding) lines.push(`Salt binding: ${o.saltBinding.status} (${o.saltBinding.file}). ${o.saltBinding.rule}`);
      if (o.kind === "kleros-v1-juror-justify") {
        lines.push(`Vote IDs covered: ${o.seats.toJustify.join(", ") || "none"}`, `Text file: ${o.textFile}`);
        if (o.justification) {
          lines.push("", "TEXT — public as soon as it is posted; the user approves it before signing:", ...String(o.justification.justification).split("\n").map((line: string) => `| ${line}`),
            "", `MESSAGES TO SIGN — ${o.signing.method} by ${o.signing.signer} (an EOA or EIP-7702 delegated EOA; a contract wallet cannot):`,
            "1. Justification (→ --signature):", o.signing.message,
            "2. Registration of the juror's own address as its justification signer (→ --registration-signature):", o.signing.registration.message);
        }
        const sig = (s: { recovered?: string | null; matches?: boolean }) => `recovers to ${s.recovered ?? "(nothing)"} — ${s.matches ? "verified" : "DOES NOT MATCH the juror address"}`;
        if (o.signature) lines.push("", `Signature: ${sig(o.signature)}`);
        if (o.registrationSignature) lines.push(`Registration signature: ${sig(o.registrationSignature)}`);
        if (o.writtenTo) lines.push(`Request body written to ${o.writtenTo}`, `POST: ${o.curl}`);
        lines.push(`READ BACK: GET ${o.readBack}`);
      }
      break;
    case "kleros-v1-juror-receipt":
      lines.push(`Transaction ${o.transactionHash}: ${o.status} in block ${o.blockNumber}, from ${o.from} to ${o.to}`, `Explorer: ${o.transactionUrl}`, `Effect: ${JSON.stringify(o.effect, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
      break;
    default:
      break;
  }
  const txs = o.transactions ?? (o.transaction ? [o.transaction] : []);
  if (txs.length > 0) {
    lines.push("", "PREPARED TRANSACTION(S) — for the user's wallet, after explicit approval");
    for (const tx of txs) {
      lines.push(`${tx.step ? `Step ${tx.step}: ` : ""}chain ${tx.chainId} · from ${tx.from} · to ${tx.to} · ${tx.functionName} · value 0`, `Calldata: ${tx.data ?? `(withheld: contains the salt${tx.writtenTo ? `; written to ${tx.writtenTo}` : ""})`}`);
    }
  }
  if (o.simulation) lines.push(`Simulation: ${JSON.stringify(o.simulation, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  const other = o.warnings.filter((item: string) => !o.blocking.includes(item));
  if (other.length > 0) lines.push("", "WARNINGS", ...other.map((item: string) => `- ${item}`));
  if (o.blocking.length > 0) lines.push("", "BLOCKING", ...o.blocking.map((item: string) => `- ${item}`));
  lines.push("", o.ok ? `STATUS: ok${o.nextStep ? ` — ${o.nextStep}` : ""}` : `STATUS: ${o.nextStep ?? "BLOCKED"}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const USAGE = `usage: v1-juror.ts <command> [flags]

commands (all prepare-only: nothing is ever signed or sent):
  status    --address <0x…> --rpc-url <url> [--network <name>]
  seats     --address <0x…> --rpc-url <url> [--network <name>] [--from-block <n>] [--dispute <id>] [--chunk <n>]
  stake     --court <id> --amount <tokens> --address <0x…> --rpc-url <url> [--network <name>] [--allow-queued]
  wrap      --amount <tokens> --address <0x…> --rpc-url <url> [--network <name>]          (gnosis only)
  faucet    --address <0x…> --rpc-url <url> [--network <name>]                            (sepolia only)
  new-salt  --out <file>
  commit    --dispute <id> --choice <n> --salt-file <file> --address <0x…> --rpc-url <url> [--network <name>]
  reveal    --dispute <id> --choice <n> --salt-file <file> --address <0x…> --rpc-url <url> [--network <name>] [--tx-out <file>]
  vote      --dispute <id> --choice <n> --address <0x…> --rpc-url <url> [--network <name>]
  justify   --dispute <id> --text-file <file> --address <0x…> --rpc-url <url> [--network <name>] [--vote-ids <a,b>] [--signature <0x…> --registration-signature <0x…> [--out <file>]]
            (off-chain justification: prints the two messages to sign; with both signatures verifies them and writes the body to POST; never posts)
  receipt   --tx <hash> --rpc-url <url> [--network <name>]
  Every command except new-salt also takes --human (review text instead of JSON).

networks: ${Object.values(NETWORKS).map((n) => `${n.key} (${n.chainId})`).join(", ")}; ethereum (1) is not enabled in this skill.
The RPC chain ID is authoritative; --network is an optional assertion against it.

output: one JSON object on stdout with top-level "ok" (--human: text).
exit:   0 ok · 2 completed but blocking (ok:false, see "blocking")
        1 error ({"ok":false,"error","kind":"input|network|internal"})
        64 usage error ({"ok":false,"kind":"usage"}) · --help/-h: this text, 0`;

const RPC = ["--rpc-url", "--network"];
export const COMMAND_FLAGS: Record<string, { value: readonly string[]; boolean: readonly string[]; required: readonly string[] }> = {
  status: { value: ["--address", ...RPC], boolean: ["--human"], required: ["--address", "--rpc-url"] },
  seats: { value: ["--address", ...RPC, "--from-block", "--dispute", "--chunk"], boolean: ["--human"], required: ["--address", "--rpc-url"] },
  stake: { value: ["--court", "--amount", "--address", ...RPC], boolean: ["--allow-queued", "--human"], required: ["--court", "--amount", "--address", "--rpc-url"] },
  wrap: { value: ["--amount", "--address", ...RPC], boolean: ["--human"], required: ["--amount", "--address", "--rpc-url"] },
  faucet: { value: ["--address", ...RPC], boolean: ["--human"], required: ["--address", "--rpc-url"] },
  "new-salt": { value: ["--out"], boolean: [], required: ["--out"] },
  commit: { value: ["--dispute", "--choice", "--salt-file", "--address", ...RPC], boolean: ["--human"], required: ["--dispute", "--choice", "--salt-file", "--address", "--rpc-url"] },
  reveal: { value: ["--dispute", "--choice", "--salt-file", "--address", ...RPC, "--tx-out"], boolean: ["--human"], required: ["--dispute", "--choice", "--salt-file", "--address", "--rpc-url"] },
  vote: { value: ["--dispute", "--choice", "--address", ...RPC], boolean: ["--human"], required: ["--dispute", "--choice", "--address", "--rpc-url"] },
  justify: { value: ["--dispute", "--text-file", "--address", ...RPC, "--vote-ids", "--signature", "--registration-signature", "--out"], boolean: ["--human"], required: ["--dispute", "--text-file", "--address", "--rpc-url"] },
  receipt: { value: ["--tx", ...RPC], boolean: ["--human"], required: ["--tx", "--rpc-url"] },
};

export function parseArgs(command: string | undefined, tokens: readonly string[]) {
  const spec = command === undefined ? undefined : COMMAND_FLAGS[command];
  if (!spec) throw new CliError(`unknown command: ${command ?? "(none)"}; commands: ${Object.keys(COMMAND_FLAGS).join(", ")}`, "usage");
  const args = new Map<string, string | true>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith("--")) throw new Error(`unexpected argument ${JSON.stringify(token)} for ${command}`);
    const eq = token.indexOf("=");
    const name = eq === -1 ? token : token.slice(0, eq);
    if (args.has(name)) throw new Error(`${name} given more than once`);
    if (spec.boolean.includes(name)) {
      if (eq !== -1) throw new Error(`${name} is a switch and takes no value`);
      args.set(name, true);
    } else if (spec.value.includes(name)) {
      const value = eq === -1 ? tokens[index + 1] : token.slice(eq + 1);
      if (value === undefined || value === "" || (eq === -1 && value.startsWith("--"))) throw new Error(`${name} needs a value`);
      args.set(name, value);
      if (eq === -1) index += 1;
    } else {
      throw new Error(`unknown flag ${name} for ${command}; allowed: ${[...spec.value, ...spec.boolean].join(", ")}`);
    }
  }
  for (const name of spec.required) if (!args.has(name)) throw new Error(`${name} is required for ${command}`);
  return args;
}

type Cli = ReturnType<typeof parseCommandLineUnchecked>;

/// Everything that can be checked without the network, checked first. Every
/// failure here is a usage error (exit 64), except a refused network (input).
export function parseCommandLine(argv: readonly string[]) {
  try {
    return parseCommandLineUnchecked(argv);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError((error as Error).message, "usage", { cause: error });
  }
}

function parseCommandLineUnchecked(argv: readonly string[]) {
  const [command, ...tokens] = argv;
  const args = parseArgs(command, tokens);
  const get = (name: string) => {
    const value = args.get(name);
    return typeof value === "string" ? value : undefined;
  };
  const rpcUrl = get("--rpc-url");
  if (rpcUrl !== undefined) {
    registerSecretUrl(rpcUrl);
    let protocol = "";
    try { protocol = new URL(rpcUrl).protocol; } catch { /* reported below */ }
    if (protocol !== "http:" && protocol !== "https:") throw new Error("--rpc-url must be an http(s) URL");
  }
  const network = get("--network");
  if (network !== undefined) networkByAlias(network);
  const address = get("--address");
  if (address !== undefined && !isAddress(address, { strict: true })) {
    throw new Error(`--address must be a 0x-prefixed 20-byte address with a valid checksum (or all lowercase), got ${JSON.stringify(address)}`);
  }
  const court = get("--court");
  const amount = get("--amount");
  const dispute = get("--dispute");
  const choice = get("--choice");
  const fromBlock = get("--from-block");
  const chunk = get("--chunk");
  const voteIds = get("--vote-ids");
  const tx = get("--tx");
  const signature = get("--signature");
  const registrationSignature = get("--registration-signature");
  for (const [flag, value] of [["--signature", signature], ["--registration-signature", registrationSignature]] as const) {
    if (value !== undefined && !/^0x[0-9a-fA-F]{130}$/.test(value)) throw new Error(`${flag} must be a 65-byte signature: 0x followed by 130 hex characters (got ${value.length} characters)`);
  }
  if ((signature === undefined) !== (registrationSignature === undefined)) throw new Error("--signature and --registration-signature go together: the service needs both (sign `signing.message` and `signing.registration.message`)");
  if (command === "justify" && get("--out") !== undefined && signature === undefined) throw new Error("--out writes the signed request body: pass it together with --signature and --registration-signature");
  const chunkValue = chunk === undefined ? undefined : parseDecimalId(chunk, "--chunk", 10_000_000n);
  if (chunkValue !== undefined && chunkValue < 1n) throw new Error("--chunk must be at least 1");
  return {
    command: command as string,
    human: args.get("--human") === true,
    allowQueued: args.get("--allow-queued") === true,
    rpcUrl,
    network,
    address: address === undefined ? undefined : getAddress(address),
    court: court === undefined ? undefined : parseDecimalId(court, "--court", UINT96_MAX),
    amount: amount === undefined ? undefined : parseAmount(amount),
    disputeId: dispute === undefined ? undefined : parseDecimalId(dispute, "--dispute"),
    choice: choice === undefined ? undefined : parseDecimalId(choice, "--choice"),
    fromBlock: fromBlock === undefined ? undefined : parseDecimalId(fromBlock, "--from-block"),
    chunk: chunkValue,
    voteIds: voteIds === undefined ? undefined : parseVoteIds(voteIds),
    tx: tx === undefined ? undefined : parseTxHash(tx, "--tx"),
    saltFile: get("--salt-file"),
    textFile: get("--text-file"),
    signature: signature as Hex | undefined,
    registrationSignature: registrationSignature as Hex | undefined,
    out: get("--out"),
    txOut: get("--tx-out"),
  };
}

/// Map any thrown value to the one JSON error object the CLI prints.
export function describeFailure(error: unknown): { ok: false; error: string; kind: ErrorKind } {
  let kind: ErrorKind;
  let message: string;
  if (error instanceof CliError) {
    kind = error.kind;
    message = error.message;
  } else if (error instanceof BaseError) {
    kind = isContractRevert(error) ? "input" : "network";
    message = shortError(error);
  } else if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    kind = "network";
    message = error.message;
  } else if (error instanceof Error && error.constructor === Error) {
    // Plain Errors are this script's own refusals (validation, chain-state checks).
    kind = "input";
    message = error.message;
  } else {
    kind = "internal";
    message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  return { ok: false, error: redact(message), kind };
}

const json = (value: unknown) => JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), 2);
const say = (text: string) => console.log(scrubSalt(text));
const sayErr = (text: string) => console.error(scrubSalt(text));

const COMMANDS: Record<string, (cli: Cli) => Promise<Output>> = {
  status,
  seats: seatsCommand,
  stake,
  wrap,
  faucet,
  "new-salt": newSalt,
  commit,
  reveal,
  vote,
  justify,
  receipt,
};

async function runCommand(argv: readonly string[]) {
  const cli = parseCommandLine(argv);
  const output = await COMMANDS[cli.command](cli);
  // The one place the test-network warning is emitted.
  const network = output.network as ReturnType<typeof networkSummary> | undefined;
  if (network && !network.production) output.warnings.push(`${network.label} is a test network: stakes, votes and rewards there have no production value.`);
  say(cli.human ? formatHuman(output) : json(output));
  return output.ok ? 0 : 2;
}

/// The only entry point. Never throws: every failure becomes one JSON object on
/// stdout plus one redacted line on stderr (stack only with DEBUG). Nothing it
/// prints ever contains a salt. Exit 0 ok · 2 blocking · 1 error · 64 usage.
export async function main(argv: readonly string[]): Promise<number> {
  clearSalts();
  if (argv.length === 0 || argv.some((token) => token === "--help" || token === "-h") || argv[0] === "help") {
    console.log(USAGE);
    return 0;
  }
  try {
    return await runCommand(argv);
  } catch (error) {
    const failure = describeFailure(error);
    say(json(failure.kind === "usage" ? { ...failure, usage: USAGE } : failure));
    sayErr(`v1-juror: ${failure.kind} error: ${failure.error.replace(/\s*\n\s*/g, " ")}${failure.kind === "usage" ? " (run with --help for usage)" : ""}`);
    if (process.env.DEBUG && error instanceof Error && error.stack) sayErr(redact(error.stack));
    return failure.kind === "usage" ? 64 : 1;
  } finally {
    clearSalts();
  }
}

// Run only as a CLI, so tests can import the functions above.
const invokedDirectly = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (invokedDirectly) process.exitCode = await main(process.argv.slice(2));
