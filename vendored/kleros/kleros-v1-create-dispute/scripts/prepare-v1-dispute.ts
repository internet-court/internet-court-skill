import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BaseError,
  createPublicClient,
  decodeAbiParameters,
  decodeEventLog,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  getAddress,
  http,
  isAddress,
  parseAbi,
  parseEther,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { gnosis, sepolia } from "viem/chains";
import { z } from "zod";

// Deployment allowlist for Kleros V1 (KlerosLiquid + ArbitrableProxy). Nothing
// else is ever a destination: commands take no address or calldata from the caller.
// Addresses come from the @kleros/agentkit 0.3.0 registry and the Dispute Resolver
// chain table (kleros/dispute-resolver@8767ba8), cross-checked on chain. Every rule
// this helper relies on comes from the KlerosLiquid source verified on Sourcify:
// extraData = abi.encode(uint256 court, uint256 minJurors); an unknown court silently
// becomes court 0; arbitrationCost = feeForJuror x minJurors; seats = msg.value /
// feeForJuror.
// - Gnosis KlerosLiquid is an upgradeable proxy pinned to the implementation those
//   rules were read from. An upgrade can change any of them silently, so any other
//   implementation is refused until the skill is re-verified.
// - Sepolia KlerosLiquid is not a proxy; it runs the original Ethereum source, whose
//   createDispute, arbitrationCost and extraData decoding match the Gnosis source.
// - ArbitrableProxy 2.0.0 (kleros/arbitrable-proxy-contracts@c3aff0e) is not
//   upgradeable and its arbitrator is immutable.
// - Ethereum mainnet (chain 1) is not enabled: refused by chain ID and by name.
export const NETWORKS = {
  gnosis: {
    key: "gnosis",
    label: "Gnosis",
    chain: gnosis,
    chainId: 100,
    klerosLiquid: "0x9C1dA9A04925bDfDedf0f6421bC7EEa8305F9002",
    klerosLiquidImplementation: "0x87E1bfEB31Ac4FA857a08471847122ec338F3cF2",
    arbitrableProxy: "0xC7aDD3C961f7935CB4914E37DA991D2f1Cd7986c",
    currency: "xDAI",
    explorer: "https://gnosisscan.io",
    agentkitChain: "gnosis",
    production: true,
  },
  sepolia: {
    key: "sepolia",
    label: "Ethereum Sepolia",
    chain: sepolia,
    chainId: 11155111,
    klerosLiquid: "0x90992fb4E15ce0C59aEFfb376460Fda4Ee19C879",
    klerosLiquidImplementation: null,
    arbitrableProxy: "0x009cA5A0B816156F91B29A93d7688c52480BaB24",
    currency: "ETH",
    explorer: "https://sepolia.etherscan.io",
    agentkitChain: null,
    production: false,
  },
} as const;

type Network = (typeof NETWORKS)[keyof typeof NETWORKS];

const NETWORK_ALIASES: Record<string, Network> = {
  gnosis: NETWORKS.gnosis,
  "gnosis-chain": NETWORKS.gnosis,
  gnosischain: NETWORKS.gnosis,
  xdai: NETWORKS.gnosis,
  "100": NETWORKS.gnosis,
  sepolia: NETWORKS.sepolia,
  "ethereum-sepolia": NETWORKS.sepolia,
  "11155111": NETWORKS.sepolia,
};
const ETHEREUM_ALIASES = new Set(["ethereum", "mainnet", "ethereum-mainnet", "eth", "1"]);
const ETHEREUM_REFUSAL = "Ethereum mainnet (chain 1) is not enabled in this skill. Use gnosis (chain 100, production) or sepolia (chain 11155111, test).";
const NETWORK_CHOICES = Object.values(NETWORKS).map((n) => n.key).join(" or ");

const KLEROS_IPFS_HTTP_GATEWAY = "https://cdn.kleros.link";
// Review freshness, not an on-chain expiry: the fee follows the court's
// feeForJuror, which governance can change at any time. Below the cost the
// transaction reverts; above it the excess seats extra jurors and is never
// refunded. Five minutes is long enough to read a preflight, short enough that a
// stale quote is re-run instead of signed.
const QUOTE_TTL_MS = 300_000;
// Per-attempt gateway timeout (two attempts). A cold cdn.kleros.link miss can take
// 10-20 s for a freshly pinned upload. Heuristic.
const IPFS_TIMEOUT_MS = 25_000;
// UTF-8 byte caps for the JSON files this helper reads: a MetaEvidence or evidence
// file is a short JSON that references larger files through fileURI.
export const MAX_METAEVIDENCE_BYTES = 64 * 1024;
export const MAX_EVIDENCE_BYTES = 64 * 1024;
export const MAX_JURORS = 10_001;
// The Dispute Resolver app writes this dynamicScriptURI into every MetaEvidence it
// creates; the script only sets a https://resolve.kleros.io/interact/<disputeID>
// link. Accepted in an existing, on-chain MetaEvidence (so a rehearsal can reuse
// one), never in a file authored for a new case.
export const DISPUTE_RESOLVER_SCRIPT = "/ipfs/QmZZHwVaXWtvChdFPG4UeXStKaC9aHamwQkNTEAfRmT2Fj";

export type ErrorKind = "usage" | "input" | "network" | "internal";
/// An error that already knows how to be reported: usage → exit 64, else exit 1.
export class CliError extends Error {
  constructor(message: string, readonly kind: ErrorKind, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CliError";
  }
}

// Signatures from the verified sources. The proxy's local dispute ID is the
// evidence group and the MetaEvidence ID; it is NOT the KlerosLiquid dispute ID
// (Sepolia dispute 458 has evidence group 80).
const klerosLiquidAbi = parseAbi([
  "function arbitrationCost(bytes _extraData) view returns (uint256 cost)",
  "function courts(uint256) view returns (uint96 parent, bool hiddenVotes, uint256 minStake, uint256 alpha, uint256 feeForJuror, uint256 jurorsForCourtJump)",
  "function getSubcourt(uint96 _subcourtID) view returns (uint256[] children, uint256[4] timesPerPeriod)",
  "function disputes(uint256) view returns (uint96 subcourtID, address arbitrated, uint256 numberOfChoices, uint8 period, uint256 lastPeriodChange, uint256 drawsInRound, uint256 commitsInRound, bool ruled)",
  "function getDispute(uint256 _disputeID) view returns (uint256[] votesLengths, uint256[] tokensAtStakePerJuror, uint256[] totalFeesForJurors, uint256[] votesInEachRound, uint256[] repartitionsInEachRound, uint256[] penaltiesInEachRound)",
  "function phase() view returns (uint8)",
  "function lastPhaseChange() view returns (uint256)",
  "function minStakingTime() view returns (uint256)",
  "event DisputeCreation(uint256 indexed _disputeID, address indexed _arbitrable)",
]);
const proxyAbi = parseAbi([
  "function createDispute(bytes _arbitratorExtraData, string _metaevidenceURI, uint256 _numberOfRulingOptions) payable returns (uint256 disputeID)",
  "function submitEvidence(uint256 _localDisputeID, string _evidenceURI)",
  "function arbitrator() view returns (address)",
  "function externalIDtoLocalID(uint256) view returns (uint256)",
  "function disputes(uint256) view returns (bytes arbitratorExtraData, bool isRuled, uint256 ruling, uint256 disputeIDOnArbitratorSide)",
  "function numberOfRulingOptions(uint256) view returns (uint256)",
  "event MetaEvidence(uint256 indexed _metaEvidenceID, string _evidence)",
  "event Dispute(address indexed _arbitrator, uint256 indexed _disputeID, uint256 _metaEvidenceID, uint256 _evidenceGroupID)",
  "event Evidence(address indexed _arbitrator, uint256 indexed _evidenceGroupID, address indexed _party, string _evidence)",
]);
const PERIODS = ["evidence", "commit", "vote", "appeal", "execution"] as const;
const PHASES = ["staking", "generating", "drawing"] as const;
// ArbitrableProxy turns numberOfRulingOptions 0 into type(uint256).max - 1: the open
// answer space the Dispute Resolver uses for uint and datetime questions.
const OPEN_ANSWER_SPACE = (1n << 256n) - 2n;

// Ruling 0 belongs to the protocol: the V1 Court shows it on every ballot as
// "Refuse to Arbitrate", and a tie also rules 0. A MetaEvidence title of the same
// kind would put a second refuse option on the ballot.
export const RESERVED_RULING = {
  ruling: "0",
  title: "Refuse to Arbitrate",
  description: "Shown by the Court on every V1 ballot. Jurors pick it when the dispute cannot be ruled on; a tie also rules 0. It is not part of this MetaEvidence and cannot be removed.",
  pattern: /refuse to arbitrate|refuse to rule|unable to rule|^\s*(refuse|invalid)\s*$|^\s*refuse\s*\/\s*invalid\s*$/i,
} as const;

const UINT96_MAX = (1n << 96n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;

/// Decimal-only identifiers. `BigInt("0x10")` is 16 and `BigInt(" 1")` is 1, so
/// BigInt alone would silently accept hex and padding; "021" normalises to 21.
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

/// `--max-fee` in the network's native coin (xDAI or ETH), validated before any
/// network or IPFS call so a typo can never silently drop the user's cap.
export function parseMaxFee(raw: string): bigint {
  if (!/^\d+(\.\d{1,18})?$/.test(raw)) {
    throw new Error(`--max-fee must be a decimal amount of the native coin (xDAI on Gnosis, ETH on Sepolia) such as 2.25, got ${JSON.stringify(raw)}`);
  }
  return parseEther(raw);
}

/// Kleros V1 interfaces read IPFS references as `/ipfs/<CID>[/path]` through the
/// Kleros gateway. The `ipfs://` scheme is refused, never rewritten: the string that
/// reaches the chain is exactly the one the user wrote and this helper checked.
/// No whitespace, invisible characters, "?", "#", "%", "\\", "." or ".." segments,
/// or trailing slash (a URL parser would decode `%2e%2e` or `\\` into another CID).
// CID: CIDv0 (`Qm` + 44 base58btc characters) or a lowercase base32 CIDv1 (`b…`),
// the two forms the V1 Court and the Kleros gateway accept.
const CID = "(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58,})";
export const IPFS_URI_PATTERN = new RegExp(`^/ipfs/${CID}(/[^\\s/?#%\\\\]+)*$`);
// Control characters (C0, DEL, C1) and U+2028/U+2029 would repaint or split the
// review where the URI is printed.
const CONTROL = /[\p{Cc}\u2028\u2029]/u;
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\u2800]/u;
export function normalizeIpfsUri(raw: string, field: string) {
  const uri = raw.trim();
  if (/^ipfs:\/\//i.test(uri)) {
    throw new Error(`${field} uses the ipfs:// scheme, which Kleros V1 interfaces do not read; write it as /ipfs/${uri.slice(7)}`);
  }
  if (!IPFS_URI_PATTERN.test(uri) || INVISIBLE.test(uri) || CONTROL.test(uri) || uri.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new Error(`${field} must be a content-addressed IPFS reference of the form /ipfs/<CID> or /ipfs/<CID>/<path> (CIDv0 "Qm…" or lowercase base32 "b…"; no whitespace, control or invisible characters, "?", "#", "%", "\\", "." or ".." segments, or trailing slash), got ${JSON.stringify(raw)}`);
  }
  return uri;
}

/// The fileURI of a MetaEvidence that is already on chain. The Dispute Resolver
/// writes file names with spaces and accents ("/ipfs/<CID>/DOGE case references.pdf"),
/// and many of its Gnosis files carry a mis-encoded name such as
/// "Poli\u00cc\u0081tica.pdf" (UTF-8 of a combining accent read as Latin-1: C1 controls,
/// U+0080-U+009F). The gateway serves both once percent-encoded, so both are
/// tolerated; the rules are otherwise those of normalizeIpfsUri. C0 controls and DEL
/// stay refused: URL parsers strip or rewrite them, so the fetched URL would not be
/// the one jurors' links use. checkIpfsResolves decides whether the file is there.
const ONCHAIN_FILE_URI_PATTERN = new RegExp(`^/ipfs/${CID}(/[^/?#%\\\\\\x00-\\x1f\\x7f]+)*$`, "u");
const C1_CONTROL = /[\u0080-\u009f]/u;
export function checkOnchainFileUri(raw: string, field: string) {
  if (/^ipfs:\/\//i.test(raw)) throw new Error(`${field} ${JSON.stringify(raw)} uses the ipfs:// scheme, which Kleros V1 interfaces do not read`);
  if (!ONCHAIN_FILE_URI_PATTERN.test(raw) || INVISIBLE.test(raw) || /[\u2028\u2029]/u.test(raw) || raw.split("/").some((segment) => segment === "." || segment === ".." || segment.trim() !== segment)) {
    throw new Error(`${field} must be a content-addressed IPFS reference /ipfs/<CID>[/<path>], got ${JSON.stringify(raw)}`);
  }
  return raw;
}

const gatewayUrl = (uri: string) => new URL(`${KLEROS_IPFS_HTTP_GATEWAY}${uri}`).href;

/// Comparison key for option titles: NFKC, invisible characters removed, whitespace
/// collapsed, locale-independent lower case.
export function titleKey(title: string) {
  return title.normalize("NFKC").replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, "").replace(/\s+/gu, " ").trim().toLowerCase();
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

type Check = { name: string; status: "ok" | "warn" | "fail"; detail: string };

/// GET `uri` through the Kleros gateway: two attempts, none after a 4xx (a
/// malformed CID), the body always released. `read` turns an OK response into the
/// result; a CliError it throws stops at once, any other failure is retried.
async function fetchFromGateway<T>(uri: string, field: string, fetchImpl: typeof fetch, read: (response: Response, url: string) => Promise<T>): Promise<T> {
  const url = gatewayUrl(uri);
  let reason = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let response: Response | undefined;
    try {
      response = await fetchImpl(url, { signal: AbortSignal.timeout(IPFS_TIMEOUT_MS) });
      if (response.ok) return await read(response, url);
      reason = `HTTP ${response.status}`;
      if (response.status >= 400 && response.status < 500) break;
    } catch (error) {
      if (error instanceof CliError) throw error;
      reason = (error as Error).name === "TimeoutError" ? `timed out after ${IPFS_TIMEOUT_MS / 1000}s` : (error as Error).message;
    } finally {
      await response?.body?.cancel().catch(() => {});
    }
  }
  throw new CliError(`${field} ${uri} could not be retrieved from the Kleros IPFS gateway (${reason}). Upload the real file with the kleros-ipfs-upload skill and use the CID it returns; never write a CID you did not receive from an upload. Checked: ${url}`, "input");
}

/// The pinned Kleros CLI, run from this skill's scripts/ folder (its own package.json
/// stops npm's prefix search there): from any other folder `npx`
/// can resolve a same-named package from an enclosing project and agentkit loads that
/// folder's .env / .env.local. Close the parenthesis after the arguments.
const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const AGENTKIT = `(cd '${SCRIPTS_DIR.replace(/'/g, "'\\''")}' && npx -y @kleros/agentkit@0.3.0`;

/// A CID-shaped string proves nothing: an invented one is still CID-shaped. The
/// Kleros gateway answers 4xx for garbage and 5xx/timeout for a CID nobody pinned,
/// and an empty upload resolves to zero bytes (identity CIDs such as `bafkqaaa` never
/// get here: the CID pattern refuses them). Content the
/// gateway cannot serve is content jurors cannot read: every outcome but non-empty
/// bytes is a hard stop.
export function checkIpfsResolves(uri: string, field: string, fetchImpl: typeof fetch = fetch): Promise<Check> {
  return fetchFromGateway<Check>(uri, field, fetchImpl, async (response, url) => {
    const length = response.headers.get("content-length");
    let empty: boolean;
    if (length !== null && /^\d+$/.test(length.trim())) {
      empty = Number(length) === 0;
    } else {
      // Read until the first non-empty chunk or the end of the stream, never further.
      empty = true;
      const reader = response.body?.getReader();
      if (reader) {
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (chunk.value && chunk.value.byteLength > 0) { empty = false; break; }
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      }
    }
    if (empty) {
      throw new CliError(`${field} ${uri} resolves to EMPTY content on the Kleros gateway (HTTP ${response.status}, 0 bytes). Jurors would see nothing. Upload the real file with the kleros-ipfs-upload skill and use the CID it returns. Checked: ${url}`, "input");
    }
    return { name: `${field}-resolves`, status: "ok", detail: `${url} → HTTP ${response.status}, ${response.headers.get("content-type") ?? "unknown type"}, non-empty.` };
  });
}

/// Fetch a JSON file (MetaEvidence or evidence) through the Kleros gateway, reading
/// at most `maxBytes` + 1 bytes. What jurors' interfaces read is what this returns.
export function fetchIpfsJson(uri: string, field: string, maxBytes: number, fetchImpl: typeof fetch = fetch): Promise<{ value: unknown; bytes: number; url: string }> {
  return fetchFromGateway(uri, field, fetchImpl, async (response, url) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body?.getReader();
    if (reader) {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          total += chunk.value.byteLength;
          if (total > maxBytes) {
            throw new CliError(`${field} ${uri} is larger than the ${maxBytes}-byte cap for this JSON file; keep it short and reference long documents through fileURI. Checked: ${url}`, "input");
          }
          chunks.push(chunk.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    if (total === 0) {
      throw new CliError(`${field} ${uri} resolves to EMPTY content on the Kleros gateway; jurors would see nothing. Checked: ${url}`, "input");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    } catch {
      throw new CliError(`${field} ${uri} is not UTF-8 text, so it is not a JSON file. Checked: ${url}`, "input");
    }
    try {
      return { value: JSON.parse(text.replace(/^\uFEFF/, "")) as unknown, bytes: total, url };
    } catch (error) {
      throw new CliError(`${field} ${uri} is not valid JSON (${(error as Error).message}). Checked: ${url}`, "input");
    }
  });
}

// ---------------------------------------------------------------------------
// Case file, MetaEvidence and evidence: offline validation
// ---------------------------------------------------------------------------
const caseSchema = z.object({
  court: z.string(), // decimal-only, checked and normalised in validateCase()
  jurors: z.number().int().positive().max(MAX_JURORS).default(3),
  metaEvidenceURI: z.string().optional(), // required from quote on; absent while the MetaEvidence is still being drafted
}).strict();

/// `abi.encode(uint256 subcourtID, uint256 minJurors)`: exactly 64 bytes. Shorter
/// extra data means court 0 with 3 jurors; minJurors 0 means 3
/// (xKlerosLiquid extraDataToSubcourtIDAndMinJurors).
export function encodeExtraData(court: bigint, jurors: bigint): Hex {
  const data = encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [court, jurors]);
  if ((data.length - 2) / 2 !== 64) throw new Error(`internal: arbitrator extra data must be 64 bytes, got ${(data.length - 2) / 2}`);
  return data;
}

export function validateCase(value: unknown) {
  const input = caseSchema.parse(value);
  const court = parseDecimalId(input.court, "court", UINT96_MAX);
  if (input.jurors % 2 === 0) {
    throw new Error(`jurors must be odd, got ${input.jurors}: KlerosLiquid accepts an even count, and an even panel can tie (a tie rules 0, refuse to arbitrate)`);
  }
  const metaEvidenceURI = input.metaEvidenceURI === undefined ? undefined : normalizeIpfsUri(input.metaEvidenceURI, "metaEvidenceURI");
  const warnings: string[] = [];
  if (court === 0n) warnings.push("Court 0 is the General Court (the root court, usually the slowest and most expensive). Confirm that it is the court you mean.");
  if (metaEvidenceURI === undefined) warnings.push("metaEvidenceURI is not set yet: upload the MetaEvidence file, then set metaEvidenceURI to the /ipfs/<CID> the upload returns. quote, preflight, prepare and simulate need it.");
  return {
    court,
    jurors: input.jurors,
    metaEvidenceURI,
    extraData: encodeExtraData(court, BigInt(input.jurors)),
    warnings,
  };
}

const META_KEYS = ["title", "description", "question", "rulingOptions", "category", "fileURI", "fileTypeExtension", "aliases", "dynamicScriptURI", "evidenceDisplayInterfaceURI"];
const RULING_OPTION_KEYS = ["type", "titles", "descriptions"];

/// ERC-1497 MetaEvidence as the V1 Court reads it, single-select only.
/// mode "author": a file about to be uploaded for a new case — every quality rule
///   is an error, and dynamic scripts / evidence display interfaces are refused.
/// mode "onchain": the file behind the case's metaEvidenceURI — anything that would
///   break the ballot, and any field this review does not show, is an error;
///   quality issues are warnings, and the Dispute
///   Resolver's own script is tolerated so an existing MetaEvidence can be reused.
export function checkMetaEvidence(value: unknown, mode: "author" | "onchain", bytes: number, label: string) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const soft = (message: string) => (mode === "author" ? errors : warnings).push(message);
  if (bytes > MAX_METAEVIDENCE_BYTES) errors.push(`it is ${bytes} bytes, over the ${MAX_METAEVIDENCE_BYTES}-byte cap; move long text into the policy file`);
  if (!isPlainObject(value)) throw new Error(`${label} must be a JSON object (ERC-1497 MetaEvidence)`);
  const me = value;
  for (const key of Object.keys(me)) {
    if (!META_KEYS.includes(key)) errors.push(`unknown field "${key}" (the V1 Court reads ${META_KEYS.slice(0, 8).join(", ")}): this review does not show it, but the Court may render it (e.g. arbitrableInterfaceURI, realityQuestion), so jurors could see something the user never approved. ${mode === "onchain" ? "Reuse a MetaEvidence without it, or upload a new one." : "Remove it."}`);
  }
  if (typeof me.title !== "string" || me.title.trim() === "") errors.push("title must be a non-empty string");
  else if (mode === "author" && me.title.length > 240) errors.push("title is longer than 240 characters");
  if (me.description !== undefined && typeof me.description !== "string") errors.push("description must be a string (Markdown)");
  else if (typeof me.description !== "string" || me.description.trim() === "") soft("description is missing or empty: jurors read it as the case summary (Markdown)");
  else if (mode === "author" && me.description.length > 20_000) errors.push("description is longer than 20,000 characters; move detail into the policy file");
  if (typeof me.question !== "string" || me.question.trim() === "") errors.push("question must be a non-empty string: it is the single question jurors answer");
  else if (mode === "author" && me.question.length > 2_000) errors.push("question is longer than 2,000 characters");

  const titles: string[] = [];
  const descriptions: string[] = [];
  const ro = me.rulingOptions;
  if (!isPlainObject(ro)) {
    errors.push('rulingOptions must be an object { "type": "single-select", "titles": [...], "descriptions": [...] }');
  } else {
    for (const key of Object.keys(ro)) if (!RULING_OPTION_KEYS.includes(key)) errors.push(`unknown field "rulingOptions.${key}": the Court may render it (rulingOptions.reserved adds ballot entries) but this review does not show it`);
    if (ro.type !== "single-select") {
      errors.push(`rulingOptions.type must be "single-select" (got ${JSON.stringify(ro.type)}): this skill only creates single-select cases, whose numberOfRulingOptions is the number of titles; uint, datetime and multiple-select answers use a different encoding`);
    }
    if (!Array.isArray(ro.titles)) {
      errors.push("rulingOptions.titles must be an array of 2 to 32 option titles");
    } else {
      if (ro.titles.length < 2 || ro.titles.length > 32) errors.push(`rulingOptions.titles has ${ro.titles.length} entries; a single-select case needs 2 to 32 (the Dispute Resolver's limit)`);
      const seen = new Set<string>([titleKey(RESERVED_RULING.title)]);
      ro.titles.forEach((title, index) => {
        if (typeof title !== "string" || title.trim() === "") {
          errors.push(`rulingOptions.titles[${index}] must be a non-empty string`);
          return;
        }
        const key = titleKey(title);
        if (RESERVED_RULING.pattern.test(key)) {
          errors.push(`rulingOptions.titles[${index}] "${title}" repeats ruling 0, which the Court already shows on every ballot as "${RESERVED_RULING.title}"; remove it, jurors can always refuse`);
        } else if (seen.has(key)) {
          errors.push(`rulingOptions.titles[${index}] "${title}" duplicates another title (compared after Unicode NFKC, invisible-character removal and case folding)`);
        }
        seen.add(key);
        titles.push(title);
      });
    }
    if (ro.descriptions === undefined) {
      soft("rulingOptions.descriptions is missing: give each option one description, in the same order as titles");
    } else if (!Array.isArray(ro.descriptions)) {
      errors.push("rulingOptions.descriptions must be an array of strings");
    } else {
      if (Array.isArray(ro.titles) && ro.descriptions.length !== ro.titles.length) {
        soft(`rulingOptions.descriptions has ${ro.descriptions.length} entries for ${ro.titles.length} titles; each option needs exactly one description, in the same order`);
      }
      ro.descriptions.forEach((description, index) => {
        if (typeof description !== "string") errors.push(`rulingOptions.descriptions[${index}] must be a string`);
        else {
          if (description.trim() === "") soft(`rulingOptions.descriptions[${index}] is empty`);
          descriptions.push(description);
        }
      });
    }
  }

  if (me.category !== undefined) {
    if (typeof me.category !== "string") errors.push("category must be a string");
    else if (me.category.trim() === "") soft("category is empty: omit it or name a category");
  }
  let fileURI: string | undefined;
  if (me.fileURI !== undefined) {
    if (typeof me.fileURI !== "string") errors.push("fileURI must be a string");
    else if (me.fileURI === "") soft(mode === "author" ? "fileURI is empty: omit it, or reference the uploaded policy as /ipfs/<CID>" : "fileURI is empty: no policy document is attached, so jurors get no written rules");
    else {
      try {
        fileURI = mode === "author" ? normalizeIpfsUri(me.fileURI, "fileURI") : checkOnchainFileUri(me.fileURI, "fileURI");
        if (mode === "author" && fileURI !== me.fileURI) errors.push("fileURI has leading or trailing whitespace");
        if (mode === "onchain" && C1_CONTROL.test(fileURI)) {
          warnings.push(`fileURI ${JSON.stringify(fileURI)} has a mis-encoded file name (C1 control characters); the Kleros gateway serves it percent-encoded, and whether it resolves is checked separately.`);
        }
      } catch (error) {
        errors.push((error as Error).message);
      }
    }
  } else {
    warnings.push("no fileURI: the case has no policy document, so jurors get no written rules beyond the description");
  }
  if (me.fileTypeExtension !== undefined) {
    if (typeof me.fileTypeExtension !== "string") errors.push("fileTypeExtension must be a string");
    else if (me.fileTypeExtension.trim() === "") soft('fileTypeExtension is empty: omit it or give the policy file\'s extension, such as "pdf"');
  }
  if (me.aliases !== undefined) {
    if (!isPlainObject(me.aliases)) errors.push("aliases must be an object mapping lowercase 0x addresses to party names");
    else {
      for (const [address, name] of Object.entries(me.aliases)) {
        if (!/^0x[0-9a-f]{40}$/.test(address)) soft(`aliases key ${JSON.stringify(address)} must be a lowercase 0x address (40 hex characters)`);
        if (typeof name !== "string" || name.trim() === "") soft(`aliases[${JSON.stringify(address)}] must be a non-empty party name`);
      }
    }
  }
  let dynamicScript: "none" | "dispute-resolver" = "none";
  if (me.dynamicScriptURI !== undefined) {
    if (mode === "onchain" && me.dynamicScriptURI === DISPUTE_RESOLVER_SCRIPT) {
      dynamicScript = "dispute-resolver";
      warnings.push(`dynamicScriptURI is the Dispute Resolver's own script (${DISPUTE_RESOLVER_SCRIPT}; it only sets a resolve.kleros.io link). Accepted in an existing MetaEvidence; leave it out of new ones.`);
    } else {
      errors.push(`dynamicScriptURI is not allowed${mode === "onchain" ? ` (${JSON.stringify(me.dynamicScriptURI)} is not the Dispute Resolver's own script)` : ""}: the V1 Court shows "Invalid or tampered case data" for a script that is not on its whitelist, and reading tools never run it. Remove the field.`);
    }
  }
  if (me.evidenceDisplayInterfaceURI !== undefined) {
    errors.push("evidenceDisplayInterfaceURI is not allowed: it belongs to Curate-style arbitrables, and cases created through ArbitrableProxy use the Court's own evidence display. Remove the field.");
  }
  if (errors.length > 0) throw new Error(`${label} is not usable: ${errors.join("; ")}`);
  return {
    title: me.title as string,
    description: typeof me.description === "string" ? me.description : "",
    question: me.question as string,
    category: typeof me.category === "string" ? me.category : null,
    fileURI: fileURI ?? null,
    aliases: isPlainObject(me.aliases) ? (me.aliases as Record<string, string>) : {},
    dynamicScript,
    ballot: [
      { ruling: RESERVED_RULING.ruling, title: RESERVED_RULING.title, description: RESERVED_RULING.description, reserved: true },
      ...titles.map((title, index) => ({ ruling: String(index + 1), title, description: descriptions[index] ?? "", reserved: false })),
    ],
    numberOfRulingOptions: BigInt(titles.length),
    warnings,
  };
}

const evidenceSchema = z.object({
  name: z.string().trim().min(1).max(240),
  description: z.string().trim().min(1).max(20_000),
  fileURI: z.string().optional(),
  fileTypeExtension: z.string().trim().min(1).max(16).optional(),
  evidenceSide: z.number().int().nonnegative().optional(),
}).strict();

/// ERC-1497 evidence JSON, uploaded to IPFS and submitted by URI (V1 takes a URI,
/// unlike V2's inline JSON). The same rules apply before upload and after fetch.
export function checkEvidence(value: unknown, bytes: number, label: string) {
  if (bytes > MAX_EVIDENCE_BYTES) throw new Error(`${label} is ${bytes} bytes, over the ${MAX_EVIDENCE_BYTES}-byte cap; move long text into the attached file and summarise it in description`);
  const input = evidenceSchema.parse(value);
  if (input.fileURI !== undefined) {
    if (input.fileURI === "") throw new Error(`${label}: fileURI is empty; omit it when the evidence has no file`);
    // Never trim silently: interfaces read the uploaded bytes, so a padded fileURI
    // would be checked here in one form and linked for jurors in another.
    if (normalizeIpfsUri(input.fileURI, "fileURI") !== input.fileURI) {
      throw new Error(`${label}: fileURI has leading or trailing whitespace (${JSON.stringify(input.fileURI)}); remove it from the file before uploading, then use the new CID`);
    }
  }
  return input;
}

// ---------------------------------------------------------------------------
// Networks
// ---------------------------------------------------------------------------
export function networkByAlias(raw: string) {
  const name = raw.trim().toLowerCase();
  if (ETHEREUM_ALIASES.has(name)) throw new CliError(ETHEREUM_REFUSAL, "input");
  const network = NETWORK_ALIASES[name];
  if (!network) throw new Error(`unknown --network "${raw}"; use ${NETWORK_CHOICES}`);
  return network;
}

const testNetworkWarnings = (network: Network) => network.production ? [] : [`${network.label} is a test network: the dispute, its fee and its ruling have no production value.`];

/// With an RPC the chain ID is authoritative; --network is only an assertion.
async function resolveNetwork(requested: string | undefined, rpcUrl?: string): Promise<Network> {
  const asked = requested ? networkByAlias(requested) : undefined;
  if (!rpcUrl) {
    if (!asked) throw new CliError(`--network is required without --rpc-url; use ${NETWORK_CHOICES}`, "usage");
    return asked;
  }
  let chainId: number;
  try {
    chainId = await createPublicClient({ transport: http(rpcUrl) }).getChainId();
  } catch (error) {
    throw new CliError(`could not read the chain ID from --rpc-url (${shortError(error)}); check the URL and retry with a working RPC`, "network", { cause: error });
  }
  if (chainId === 1) throw new CliError(ETHEREUM_REFUSAL, "input");
  const detected = Object.values(NETWORKS).find((n) => n.chainId === chainId);
  if (!detected) {
    throw new Error(`RPC chain ${chainId} has no Kleros V1 deployment in this skill; supported: ${Object.values(NETWORKS).map((n) => `${n.label} (${n.chainId})`).join(", ")}`);
  }
  if (asked && asked.key !== detected.key) throw new Error(`--network ${asked.key} (${asked.chainId}) contradicts the RPC chain ${chainId} (${detected.label})`);
  return detected;
}

function client(network: Network, rpcUrl: string) {
  return createPublicClient({ chain: network.chain, transport: http(rpcUrl) }) as PublicClient;
}

function networkSummary(network: Network) {
  return {
    key: network.key,
    label: network.label,
    chainId: network.chainId,
    production: network.production,
    currency: network.currency,
    klerosLiquid: getAddress(network.klerosLiquid),
    arbitrableProxy: getAddress(network.arbitrableProxy),
    explorerUrl: network.explorer,
  };
}

// ---------------------------------------------------------------------------
// Error classification: a copy of the V2 helper's rules, matched by error name
// along the cause chain, plus two V1 node answers (INVALID_OPCODE, SENDER_CANNOT_PAY).
// ---------------------------------------------------------------------------
type ErrorLike = { name?: string; cause?: unknown; code?: unknown; data?: unknown; details?: unknown; shortMessage?: unknown; message?: unknown; reason?: unknown };
function* causeChain(error: unknown) {
  for (let cause = error as ErrorLike | undefined, depth = 0; cause && typeof cause === "object" && depth < 16; cause = cause.cause as ErrorLike | undefined, depth += 1) yield cause;
}
// V1 only: KlerosLiquid is solc 0.4, so an out-of-range array read (courts(99),
// Sepolia disputes(99)) executes INVALID (0xfe), not REVERT. The public Sepolia node
// answers -32003 "EVM error: InvalidFEOpcode", geth "invalid opcode: INVALID". Either
// way the node executed the call and the contract failed: a verdict, not transport.
const INVALID_OPCODE = /invalid opcode|InvalidFEOpcode/i;
/// True only when the node executed the call and the contract failed (or had no
/// matching function and returned nothing), never for transport failures.
export function isContractRevert(error: unknown) {
  const chain = [...causeChain(error)];
  if (chain.some((cause) => cause.name === "ContractFunctionZeroDataError")) return true;
  if (chain.some((cause) => cause.name === "ExecutionRevertedError")) return true;
  if (chain.some((cause) => [cause.details, cause.shortMessage, cause.message].some((text) => typeof text === "string" && INVALID_OPCODE.test(text)))) return true;
  const reverted = chain.find((cause) => cause.name === "ContractFunctionRevertedError");
  if (!reverted) return false;
  // viem maps a bare JSON-RPC -32603 to ContractFunctionRevertedError too; only count
  // it with revert evidence: decoded data, code 3, or a -32603 that says "revert".
  if (reverted.data !== undefined) return true;
  return chain.some((cause) => cause.code === 3
    || (cause.code === -32603 && [cause.details, cause.shortMessage, cause.message].some((text) => typeof text === "string" && /revert/i.test(text))));
}

const TX_VERDICT_ERROR_NAMES = new Set(["InsufficientFundsError", "IntrinsicGasTooHighError", "IntrinsicGasTooLowError", "FeeCapTooHighError", "FeeCapTooLowError", "TipAboveFeeCapError"]);
// V1 only: the public Gnosis and Sepolia nodes answer a sender that cannot pay the
// value with -32003 "EVM error: OutOfFunds", which viem does not map to
// InsufficientFundsError. It is still the node's verdict on this transaction.
const SENDER_CANNOT_PAY = /\bOutOfFunds\b|insufficient funds/i;
/// A node verdict on the transaction itself (revert, or the sender cannot pay).
/// Only these may become "would fail / do not sign".
export function isTransactionVerdict(error: unknown) {
  return isContractRevert(error) || [...causeChain(error)].some((cause) => (typeof cause.name === "string" && TX_VERDICT_ERROR_NAMES.has(cause.name))
    || [cause.details, cause.shortMessage, cause.message].some((text) => typeof text === "string" && SENDER_CANNOT_PAY.test(text)));
}

// ---------------------------------------------------------------------------
// Redaction: RPC URLs routinely embed API keys and viem errors echo the URL.
// A copy of the V2 helper's two-tier scheme: every --rpc-url part is registered,
// 6+ character parts scrubbed as substrings, shorter ones as whole tokens; the
// network words and bare numbers below are never treated as secrets.
// ---------------------------------------------------------------------------
const secrets = new Set<string>();
const shortSecrets = new Set<string>();
const NON_SECRET_URL_TOKENS = new Set([
  "v1", "v2", "v3", "v4", "rpc", "api", "jsonrpc", "http", "https", "ws", "wss", "public",
  "gnosis", "xdai", "gnosischain", "chiado", "ethereum", "eth", "sepolia", "mainnet", "testnet", "publicnode",
]);
function registerSecretPart(part: string) {
  let decoded = part;
  try { decoded = decodeURIComponent(part); } catch { /* keep the raw form */ }
  for (const candidate of new Set([part, decoded])) {
    // Up to 8 digits (V2: 7) so an RPC path holding Sepolia's chain ID, 11155111,
    // cannot redact that ID out of this helper's own error messages.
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

const SAFE_URL_HOSTS = new Set([new URL(KLEROS_IPFS_HTTP_GATEWAY).host, "gnosisscan.io", "sepolia.etherscan.io"]);
/// Strip credentials, query, fragment and path from every URL except the public ones
/// this script prints (IPFS gateway, explorers), then remove any registered secret.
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

/// A failed read only means "does not exist / would fail" when the node executed it
/// and the contract failed. Anything else proves nothing and is a network error.
export function readFailure(error: unknown, ifReverted: string, what: string): CliError {
  if (isContractRevert(error)) return new CliError(ifReverted, "input", { cause: error });
  return new CliError(`${what} failed for a reason other than a contract revert (${shortError(error)}); this says nothing about the chain state. Retry with a working RPC.`, "network", { cause: error });
}

// ---------------------------------------------------------------------------
// Chain reads
// ---------------------------------------------------------------------------
const EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;

/// Bytecode, wiring and (Gnosis) the KlerosLiquid implementation pin. Every
/// on-chain command runs this first; a failed or unreadable check stops the run.
async function verifyDeployment(rpc: PublicClient, network: Network): Promise<Check[]> {
  const kl = getAddress(network.klerosLiquid);
  const proxy = getAddress(network.arbitrableProxy);
  const checks: Check[] = [];
  let codes: [Hex | undefined, Hex | undefined];
  try {
    codes = await Promise.all([rpc.getCode({ address: kl }), rpc.getCode({ address: proxy })]);
  } catch (error) {
    throw readFailure(error, "", `reading contract code on ${network.label}`);
  }
  if (!codes[0] || codes[0] === "0x") throw new Error(`no bytecode at the allowlisted KlerosLiquid ${kl} on ${network.label}`);
  if (!codes[1] || codes[1] === "0x") throw new Error(`no bytecode at the allowlisted ArbitrableProxy ${proxy} on ${network.label}`);
  checks.push({ name: "bytecode", status: "ok", detail: `KlerosLiquid and ArbitrableProxy are deployed on ${network.label}.` });

  let arbitrator: Address;
  try {
    arbitrator = await rpc.readContract({ address: proxy, abi: proxyAbi, functionName: "arbitrator" }) as Address;
  } catch (error) {
    throw readFailure(error, `ArbitrableProxy ${proxy} reverted on arbitrator() on ${network.label}`, `reading ArbitrableProxy.arbitrator() on ${network.label}`);
  }
  if (getAddress(arbitrator) !== kl) throw new Error(`ArbitrableProxy ${proxy} points at arbitrator ${arbitrator}, not the allowlisted KlerosLiquid ${kl}`);
  checks.push({ name: "proxy-arbitrator", status: "ok", detail: `ArbitrableProxy.arbitrator() == ${kl}.` });

  if (network.klerosLiquidImplementation) {
    let word: Hex | undefined;
    try {
      word = await rpc.getStorageAt({ address: kl, slot: EIP1967_IMPLEMENTATION_SLOT });
    } catch (error) {
      throw readFailure(error, "", `reading the KlerosLiquid EIP-1967 implementation slot on ${network.label}`);
    }
    const actual = word && BigInt(word) !== 0n ? getAddress(`0x${word.slice(-40)}`) : null;
    if (actual !== getAddress(network.klerosLiquidImplementation)) {
      throw new Error(`the ${network.label} KlerosLiquid proxy ${kl} now runs implementation ${actual ?? "(none)"}, not the ${network.klerosLiquidImplementation} this skill was verified against. KlerosLiquid was upgraded and its court, fee or extra-data rules may have changed. Do not create or submit through this skill: update the skill first.`);
    }
    checks.push({ name: "kleros-liquid-implementation", status: "ok", detail: `KlerosLiquid proxy runs the pinned implementation ${actual} (EIP-1967 slot).` });
  }
  return checks;
}

type Court = { id: bigint; parent: bigint; hiddenVotes: boolean; minStake: bigint; alpha: bigint; feeForJuror: bigint; jurorsForCourtJump: bigint; timesPerPeriod: readonly bigint[] };

/// courts(id) must answer: KlerosLiquid itself never refuses an unknown court, it
/// silently creates the dispute in court 0 at court 0's fee.
async function readCourt(rpc: PublicClient, network: Network, id: bigint): Promise<Court> {
  const kl = getAddress(network.klerosLiquid);
  let row: readonly [bigint, boolean, bigint, bigint, bigint, bigint];
  try {
    row = await rpc.readContract({ address: kl, abi: klerosLiquidAbi, functionName: "courts", args: [id] }) as typeof row;
  } catch (error) {
    throw readFailure(error, `court ${id} does not exist on ${network.label} (courts(${id}) failed). KlerosLiquid would not refuse it: an unknown court ID silently becomes court 0, the General Court, at court 0's fee. Pick an existing court.`, `reading courts(${id}) on ${network.label}`);
  }
  let timesPerPeriod: readonly bigint[];
  try {
    [, timesPerPeriod] = await rpc.readContract({ address: kl, abi: klerosLiquidAbi, functionName: "getSubcourt", args: [id] }) as readonly [readonly bigint[], readonly bigint[]];
  } catch (error) {
    throw readFailure(error, `getSubcourt(${id}) failed on ${network.label} although courts(${id}) answered; refusing`, `reading getSubcourt(${id}) on ${network.label}`);
  }
  const [parent, hiddenVotes, minStake, alpha, feeForJuror, jurorsForCourtJump] = row;
  if (feeForJuror === 0n) throw new Error(`court ${id} has feeForJuror 0 on ${network.label}; createDispute divides by it and would fail`);
  return { id, parent, hiddenVotes, minStake, alpha, feeForJuror, jurorsForCourtJump, timesPerPeriod };
}

type QuoteOptions = { network?: string; maxFeeWei?: bigint };

async function loadMetaEvidence(uri: string) {
  const fetched = await fetchIpfsJson(uri, "metaEvidenceURI", MAX_METAEVIDENCE_BYTES);
  const metaEvidence = checkMetaEvidence(fetched.value, "onchain", fetched.bytes, `MetaEvidence ${uri}`);
  const checks: Check[] = [{
    name: "metaevidence",
    status: "ok",
    detail: `${fetched.url} → ${fetched.bytes} bytes, single-select, ${metaEvidence.numberOfRulingOptions} options (numberOfRulingOptions = ${metaEvidence.numberOfRulingOptions}).`,
  }];
  if (metaEvidence.fileURI) checks.push(await checkIpfsResolves(metaEvidence.fileURI, "fileURI"));
  return { metaEvidence, checks };
}

async function quote(value: unknown, rpcUrl: string, options: QuoteOptions = {}) {
  // Offline checks first: a bad case fails before any RPC or gateway call.
  const validated = validateCase(value);
  if (validated.metaEvidenceURI === undefined) {
    throw new Error("the case has no metaEvidenceURI: upload the MetaEvidence file (kleros-ipfs-upload), then set metaEvidenceURI to the /ipfs/<CID> the upload returned");
  }
  const network = await resolveNetwork(options.network, rpcUrl);
  const rpc = client(network, rpcUrl);
  const checks = await verifyDeployment(rpc, network);
  const court = await readCourt(rpc, network, validated.court);
  checks.push({
    name: "court",
    status: "ok",
    detail: `Court ${court.id} exists on ${network.label} (parent ${court.parent}), feeForJuror ${formatEther(court.feeForJuror)} ${network.currency}, hiddenVotes ${court.hiddenVotes}.`,
  });
  const loaded = await loadMetaEvidence(validated.metaEvidenceURI);
  checks.push(...loaded.checks);

  let valueWei: bigint;
  let blockNumber: bigint;
  try {
    [valueWei, blockNumber] = await Promise.all([
      rpc.readContract({ address: getAddress(network.klerosLiquid), abi: klerosLiquidAbi, functionName: "arbitrationCost", args: [validated.extraData] }) as Promise<bigint>,
      rpc.getBlockNumber(),
    ]);
  } catch (error) {
    throw readFailure(error, `arbitrationCost reverted on ${network.label} for court ${validated.court}, ${validated.jurors} jurors`, `reading arbitrationCost on ${network.label}`);
  }
  // Cross-check: the arbitrator must price exactly this court and juror count. Any
  // other answer means the extra data is not read the way this skill assumes.
  const expected = court.feeForJuror * BigInt(validated.jurors);
  if (valueWei !== expected) {
    throw new Error(`arbitrationCost(${validated.extraData}) on ${network.label} is ${formatEther(valueWei)} ${network.currency}, not feeForJuror x jurors = ${formatEther(expected)} ${network.currency} for court ${validated.court}; the arbitrator is not pricing the court and juror count this case asks for. Refusing.`);
  }
  checks.push({ name: "arbitration-cost", status: "ok", detail: `arbitrationCost == feeForJuror x ${validated.jurors} jurors = ${formatEther(valueWei)} ${network.currency}.` });
  if (options.maxFeeWei !== undefined && valueWei > options.maxFeeWei) {
    throw new Error(`arbitration fee ${formatEther(valueWei)} ${network.currency} exceeds --max-fee ${formatEther(options.maxFeeWei)} ${network.currency}`);
  }
  const warnings = [...validated.warnings, ...loaded.metaEvidence.warnings, ...testNetworkWarnings(network)];
  const quotedAt = new Date();
  return {
    network,
    validated,
    court,
    metaEvidence: loaded.metaEvidence,
    checks,
    valueWei,
    blockNumber,
    quotedAt: quotedAt.toISOString(),
    expiresAt: new Date(quotedAt.getTime() + QUOTE_TTL_MS).toISOString(),
    warnings,
  };
}

async function prepare(value: unknown, rpcUrl: string, options: QuoteOptions = {}) {
  const priced = await quote(value, rpcUrl, options);
  const n = priced.metaEvidence.numberOfRulingOptions;
  if (n < 2n) throw new Error("internal: numberOfRulingOptions below 2"); // never 0: the proxy would turn 0 into 2^256-2
  const args = [priced.validated.extraData, priced.validated.metaEvidenceURI as string, n] as const;
  return {
    priced,
    chainId: priced.network.chainId,
    to: getAddress(priced.network.arbitrableProxy),
    value: priced.valueWei, // wei, what a wallet sends
    data: encodeFunctionData({ abi: proxyAbi, functionName: "createDispute", args }),
    decoded: { arbitratorExtraData: args[0], metaevidenceURI: args[1], numberOfRulingOptions: args[2] },
    quote: { blockNumber: priced.blockNumber, quotedAt: priced.quotedAt, expiresAt: priced.expiresAt },
    warnings: priced.warnings,
  };
}

/// Simulate exactly the printed transaction: arguments decoded back out of
/// `prepared.data` (they must re-encode to the same bytes), `prepared.value` to
/// `prepared.to`. Only a node verdict on the transaction blocks.
async function simulatePrepared(prepared: Awaited<ReturnType<typeof prepare>>, rpcUrl: string, from: Address) {
  const { functionName, args } = decodeFunctionData({ abi: proxyAbi, data: prepared.data });
  if (functionName !== "createDispute" || encodeFunctionData({ abi: proxyAbi, functionName, args }) !== prepared.data) {
    throw new CliError("internal: prepared calldata does not round-trip through createDispute", "internal");
  }
  const blocking: string[] = [];
  let simulation: { from: Address; nextDisputeId: bigint } | { from: Address; reverted: true; reason: string };
  try {
    const simulated = await client(prepared.priced.network, rpcUrl).simulateContract({ account: from, address: prepared.to, abi: proxyAbi, functionName, args, value: prepared.value });
    simulation = { from, nextDisputeId: simulated.result as bigint };
  } catch (error) {
    if (!isTransactionVerdict(error)) throw readFailure(error, "", "simulating createDispute");
    simulation = { from, reverted: true, reason: shortError(error) };
    blocking.push(`Simulation from ${from} failed: ${shortError(error)}. The transaction would not create a dispute; do not sign.`);
  }
  return { simulation, blocking };
}

/// `--expect-calldata`: the Calldata line of the approved preflight. The calldata
/// depends only on the case file (extra data, MetaEvidence URI, option count), so
/// any difference means the case changed after approval.
export function parseExpectedCalldata(raw: string): Hex {
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(raw)) {
    throw new Error(`--expect-calldata must be the 0x-prefixed hex Calldata line from the approved preflight, got ${JSON.stringify(raw.length > 80 ? `${raw.slice(0, 80)}…` : raw)}`);
  }
  return raw.toLowerCase() as Hex;
}

/// The prepared createDispute call from `account`: what preflight estimates.
const createDisputeCall = (prepared: Awaited<ReturnType<typeof prepare>>, account: Address) => ({
  account,
  address: prepared.to,
  abi: proxyAbi,
  functionName: "createDispute",
  args: [prepared.decoded.arbitratorExtraData, prepared.decoded.metaevidenceURI, prepared.decoded.numberOfRulingOptions],
  value: prepared.value,
} as const);

const formatSeconds = (seconds: bigint) => {
  const s = Number(seconds);
  const one = (value: number) => value.toFixed(1).replace(/\.0$/, "");
  if (s < 120) return `${s} s`;
  if (s < 3600) return `${s} s (${one(s / 60)} min)`;
  if (s < 172_800) return `${s} s (${one(s / 3600)} h)`;
  return `${s} s (${one(s / 86_400)} days)`;
};

/// Arbitrator phase, for timing only: jurors are drawn in the drawing phase, which
/// follows a staking phase of at least minStakingTime since the LAST phase change.
async function readTiming(rpc: PublicClient, network: Network) {
  const kl = getAddress(network.klerosLiquid);
  const [phase, lastPhaseChange, minStakingTime, block] = await Promise.all([
    rpc.readContract({ address: kl, abi: klerosLiquidAbi, functionName: "phase" }) as Promise<number>,
    rpc.readContract({ address: kl, abi: klerosLiquidAbi, functionName: "lastPhaseChange" }) as Promise<bigint>,
    rpc.readContract({ address: kl, abi: klerosLiquidAbi, functionName: "minStakingTime" }) as Promise<bigint>,
    rpc.getBlock(),
  ]);
  const elapsed = block.timestamp > lastPhaseChange ? block.timestamp - lastPhaseChange : 0n;
  return {
    phase: PHASES[phase] ?? String(phase),
    lastPhaseChange: new Date(Number(lastPhaseChange) * 1000).toISOString(),
    secondsSincePhaseChange: elapsed,
    minStakingTimeSeconds: minStakingTime,
    note: "Jurors are drawn only in KlerosLiquid's drawing phase, and the evidence period cannot end before every seat is drawn. The staking phase must last minStakingTime since the last phase change (not since this dispute), then the random number must be ready. A keeper (Kleros's bot, or anyone) advances phases and periods.",
  };
}

async function preflight(value: unknown, rpcUrl: string, options: QuoteOptions & { from?: Address } = {}) {
  const prepared = await prepare(value, rpcUrl, options);
  const { network, validated, court, metaEvidence } = prepared.priced;
  const rpc = client(network, rpcUrl);
  const blocking: string[] = [];
  const warnings = [...prepared.warnings];

  let timing: Awaited<ReturnType<typeof readTiming>> | { available: false; reason: string };
  try {
    timing = await readTiming(rpc, network);
  } catch (error) {
    timing = { available: false, reason: shortError(error) };
    warnings.push(`Could not read the arbitrator phase (${shortError(error)}); timing is unknown, nothing else is affected.`);
  }

  let networkFee:
    | { available: true; estimatedGas: bigint; maxFeePerGasWei: bigint; estimatedFeeWei: bigint; estimatedFee: string; estimatedTotalWei: bigint; estimatedTotal: string; balanceWei: bigint; balance: string; sufficientBalance: boolean; from: Address; warning: string }
    | { available: false; reason: string };
  if (options.from) {
    const from = options.from;
    let fees: { maxFeePerGas: bigint };
    let balanceWei: bigint;
    let gasResult: { gas: bigint } | { error: Error };
    try {
      [gasResult, fees, balanceWei] = await Promise.all([
        rpc.estimateContractGas(createDisputeCall(prepared, from)).then((gas) => ({ gas }), (error: Error) => ({ error })),
        rpc.estimateFeesPerGas({ type: "eip1559", chain: undefined }) as Promise<{ maxFeePerGas: bigint }>,
        rpc.getBalance({ address: from }),
      ]);
    } catch (error) {
      throw readFailure(error, "", `reading fees and the balance of ${from}`);
    }
    if ("error" in gasResult && !isTransactionVerdict(gasResult.error)) throw readFailure(gasResult.error, "", `estimating gas from ${from}`);
    if ("error" in gasResult) {
      networkFee = { available: false, reason: `gas estimation from ${from} failed (balance ${formatEther(balanceWei)} ${network.currency}, fee ${formatEther(prepared.value)} ${network.currency}): ${shortError(gasResult.error)}` };
      blocking.push(`The transaction would fail from ${from}: ${networkFee.reason}. Do not sign; fix the cause and re-run preflight.`);
    } else {
      const estimatedFeeWei = gasResult.gas * fees.maxFeePerGas;
      const estimatedTotalWei = prepared.value + estimatedFeeWei;
      networkFee = {
        available: true,
        estimatedGas: gasResult.gas,
        maxFeePerGasWei: fees.maxFeePerGas,
        estimatedFeeWei,
        estimatedFee: formatEther(estimatedFeeWei),
        estimatedTotalWei,
        estimatedTotal: formatEther(estimatedTotalWei),
        balanceWei,
        balance: formatEther(balanceWei),
        sufficientBalance: balanceWei >= estimatedTotalWei,
        from,
        warning: "Gas and total are estimates (gas x EIP-1559 maxFeePerGas, an upper bound on the fee), not spending guarantees; the wallet re-estimates before signing.",
      };
      if (!networkFee.sufficientBalance) {
        blocking.push(`${from} holds ${networkFee.balance} ${network.currency}, less than the estimated total ${networkFee.estimatedTotal} ${network.currency}. Do not sign until the wallet is funded; then re-run preflight.`);
      }
    }
  } else {
    networkFee = { available: false, reason: "Pass --from <wallet-address> to estimate network gas, balance and total cost without submitting." };
  }

  warnings.push(...blocking);
  return {
    kind: "kleros-v1-dispute-preflight",
    ok: blocking.length === 0,
    blocking,
    status: "REVIEW_ONLY_NOT_SUBMITTED",
    network: networkSummary(network),
    checks: prepared.priced.checks,
    case: {
      metaEvidenceURI: validated.metaEvidenceURI,
      openableUrl: gatewayUrl(validated.metaEvidenceURI as string),
      title: metaEvidence.title,
      category: metaEvidence.category,
      description: metaEvidence.description,
      jurorQuestion: metaEvidence.question,
      ballot: metaEvidence.ballot,
      numberOfRulingOptions: metaEvidence.numberOfRulingOptions,
      parties: metaEvidence.aliases,
      dynamicScript: metaEvidence.dynamicScript,
    },
    policy: {
      fileURI: metaEvidence.fileURI,
      openableUrl: metaEvidence.fileURI ? gatewayUrl(metaEvidence.fileURI) : null,
      initialEvidence: "Not included: createDispute creates the case; evidence is submitted afterwards with submitEvidence, keyed by the evidence group.",
    },
    arbitration: {
      network: network.label,
      chainId: network.chainId,
      court: validated.court,
      courtParent: court.parent,
      jurorsToDrawInitially: validated.jurors,
      hiddenVotes: court.hiddenVotes,
      feeForJurorWei: court.feeForJuror,
      feeForJuror: formatEther(court.feeForJuror),
      minStakeWei: court.minStake,
      alphaBasisPoints: court.alpha,
      jurorsForCourtJump: court.jurorsForCourtJump,
      timesPerPeriodSeconds: { evidence: court.timesPerPeriod[0], commit: court.timesPerPeriod[1], vote: court.timesPerPeriod[2], appeal: court.timesPerPeriod[3] },
      klerosLiquid: getAddress(network.klerosLiquid),
      arbitrableProxy: getAddress(network.arbitrableProxy),
      extraData: validated.extraData,
    },
    timing,
    price: {
      currency: network.currency,
      arbitrationFeeWei: prepared.value,
      arbitrationFee: formatEther(prepared.value),
      networkFee,
      quoteBlock: prepared.quote.blockNumber,
      quotedAt: prepared.quote.quotedAt,
      expiresAt: prepared.quote.expiresAt,
    },
    transaction: {
      chainId: network.chainId,
      to: prepared.to,
      valueWei: prepared.value,
      value: formatEther(prepared.value),
      functionName: "createDispute",
      calldata: prepared.data,
      decodedArguments: prepared.decoded,
    },
    warnings,
    nextStep: blocking.length === 0
      ? "Review every field. A separate explicit approval is required before any signature or broadcast."
      : "BLOCKED: do not ask for approval or sign. Resolve every blocking item and re-run preflight.",
  };
}

type Preflight = Awaited<ReturnType<typeof preflight>>;

/// MetaEvidence text in `preflight --human` is party-written. C0/C1 controls (ESC
/// sequences can repaint earlier lines, CR overwrites a line), U+2028/U+2029 and bidi
/// controls are printed as visible \u{…} escapes; continuation lines get `   | `, so
/// the text can never pass for a section header, a check or the BLOCKED banner. The
/// JSON output and the transaction keep the exact text.
const UNSAFE_DISPLAY = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu;
export function displayText(value: string, continuation = "   | ") {
  return value
    .replace(/\r\n/g, "\n")
    .replace(UNSAFE_DISPLAY, (char) => `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`)
    .split("\n").join(`\n${continuation}`);
}

function formatHumanPreflight(review: Preflight) {
  const cur = review.price.currency;
  const times = review.arbitration.timesPerPeriodSeconds;
  const lines = [
    "KLEROS V1 DISPUTE PREFLIGHT — REVIEW ONLY",
    "Nothing was uploaded, signed, or submitted by this command.",
    "",
    ...(review.blocking.length > 0 ? ["!!! BLOCKED — DO NOT SIGN OR BROADCAST !!!", ...review.blocking.map((item) => `!!! ${displayText(item, "!!!   | ")}`), ""] : []),
    "NETWORK",
    `Target: ${review.network.label} (chain ${review.network.chainId})${review.network.production ? "" : " — TEST NETWORK"}`,
    "",
    "PREFLIGHT CHECKS",
    ...review.checks.map((check) => `[${check.status.toUpperCase()}] ${check.name}: ${displayText(check.detail)}`),
    "",
    "CASE (from the MetaEvidence)",
    `MetaEvidence: ${displayText(review.case.metaEvidenceURI)} — ${displayText(review.case.openableUrl)}`,
    `Title: ${displayText(review.case.title)}`,
    `Category: ${displayText(review.case.category ?? "(none)")}`,
    `Description: ${displayText(review.case.description || "(empty)")}`,
    `Juror question: ${displayText(review.case.jurorQuestion)}`,
    "",
    `JUROR BALLOT (${review.case.ballot.length} choices: ruling 0 plus ${review.case.numberOfRulingOptions.toString()} options)`,
  ];
  for (const option of review.case.ballot) {
    lines.push(`[ruling ${option.ruling}] ${displayText(option.title)}${option.reserved ? "  — shown by the Court, not from this MetaEvidence" : ""}`);
    lines.push(`   ${displayText(option.description || "(no description)")}`);
  }
  const parties = Object.entries(review.case.parties);
  lines.push(
    "",
    "POLICY AND EVIDENCE",
    `Policy file: ${displayText(review.policy.fileURI ?? "(none)")}${review.policy.openableUrl ? ` — ${displayText(review.policy.openableUrl)}` : ""}`,
    `Parties (aliases): ${parties.length > 0 ? parties.map(([address, name]) => `${displayText(String(name))} = ${displayText(address)}`).join("; ") : "(none)"}`,
    `Initial evidence: ${review.policy.initialEvidence}`,
    "",
    "ARBITRATION SETUP",
    `Court: ID ${review.arbitration.court.toString()} (parent ${review.arbitration.courtParent.toString()})`,
    `Jurors to draw initially: ${review.arbitration.jurorsToDrawInitially}`,
    `Hidden votes (commit-reveal): ${review.arbitration.hiddenVotes}`,
    `Periods: evidence ${formatSeconds(times.evidence)}, commit ${formatSeconds(times.commit)}, vote ${formatSeconds(times.vote)}, appeal ${formatSeconds(times.appeal)}`,
    `Fee per juror: ${review.arbitration.feeForJuror} ${cur}`,
    `KlerosLiquid: ${review.arbitration.klerosLiquid}`,
    `ArbitrableProxy: ${review.arbitration.arbitrableProxy}`,
    `Encoded extra data: ${review.arbitration.extraData}`,
    "",
    "TIMING",
  );
  if ("available" in review.timing) {
    lines.push(`Arbitrator phase: unavailable — ${review.timing.reason}`);
  } else {
    lines.push(
      `Arbitrator phase: ${review.timing.phase} since ${review.timing.lastPhaseChange} (${formatSeconds(review.timing.secondsSincePhaseChange)} ago); minStakingTime ${formatSeconds(review.timing.minStakingTimeSeconds)}`,
      review.timing.note,
    );
  }
  lines.push("", "LIVE PRICE", `Arbitration fee: ${review.price.arbitrationFee} ${cur} (${review.price.arbitrationFeeWei.toString()} wei)`);
  if (review.price.networkFee.available) {
    const fee = review.price.networkFee;
    lines.push(
      `Estimated network fee: ${fee.estimatedFee} ${cur} (${fee.estimatedFeeWei.toString()} wei)`,
      `Estimated total: ${fee.estimatedTotal} ${cur} (${fee.estimatedTotalWei.toString()} wei)`,
      `Gas estimate / max fee per gas (EIP-1559): ${fee.estimatedGas.toString()} / ${fee.maxFeePerGasWei.toString()} wei`,
      `Estimate account: ${fee.from}`,
      `Account balance: ${fee.balance} ${cur} — ${fee.sufficientBalance ? "covers the estimated total" : "DOES NOT cover the estimated total"}`,
      `Price warning: ${fee.warning}`,
    );
  } else {
    lines.push(`Estimated network fee: unavailable — ${review.price.networkFee.reason}`, "Estimated total: unavailable until network gas is estimated.");
  }
  lines.push(
    `Quote block: ${review.price.quoteBlock.toString()}`,
    `Quoted at: ${review.price.quotedAt}`,
    `Quote expires at: ${review.price.expiresAt}`,
    "",
    "PREPARED TRANSACTION",
    `Chain ID: ${review.transaction.chainId}`,
    `To: ${review.transaction.to} (ArbitrableProxy)`,
    `Function: ${review.transaction.functionName}(extraData, metaevidenceURI, numberOfRulingOptions = ${review.transaction.decodedArguments.numberOfRulingOptions.toString()})`,
    `Native value: ${review.transaction.value} ${cur} (${review.transaction.valueWei.toString()} wei)`,
    `Calldata: ${review.transaction.calldata}`,
  );
  const otherWarnings = review.warnings.filter((warning) => !review.blocking.includes(warning));
  if (otherWarnings.length > 0) lines.push("", "WARNINGS", ...otherWarnings.map((warning) => `- ${displayText(warning)}`));
  if (review.blocking.length > 0) lines.push("", "BLOCKING (resolve before any approval)", ...review.blocking.map((item) => `- ${displayText(item)}`));
  lines.push("", `STATUS: ${review.status}${review.ok ? "" : " — BLOCKED"}`, review.nextStep);
  return lines.join("\n");
}

/// The proxy's Dispute events: the only place where the KlerosLiquid dispute ID and
/// the local ID (evidence group, MetaEvidence ID) appear together.
function decodeProxyDisputes(network: Network, logs: readonly Log[]) {
  const proxy = getAddress(network.arbitrableProxy);
  const kl = getAddress(network.klerosLiquid);
  const found: { disputeId: bigint; localId: bigint; metaEvidenceId: bigint }[] = [];
  for (const log of logs) {
    if (getAddress(log.address) !== proxy) continue;
    try {
      const event = decodeEventLog({ abi: proxyAbi, data: log.data, topics: log.topics });
      if (event.eventName !== "Dispute") continue;
      const args = event.args as { _arbitrator: Address; _disputeID: bigint; _metaEvidenceID: bigint; _evidenceGroupID: bigint };
      if (getAddress(args._arbitrator) !== kl) continue;
      found.push({ disputeId: args._disputeID, localId: args._evidenceGroupID, metaEvidenceId: args._metaEvidenceID });
    } catch {
      // not a Dispute log
    }
  }
  return found;
}

/// A receipt, or a clear reason why there is none. Public nodes prune old receipts
/// (the public Sepolia pool was seen dropping them after about 1.5 days while still
/// serving eth_getTransactionByHash): a property of the RPC, not of the transaction.
async function getReceipt(rpc: PublicClient, network: Network, hash: Hex): Promise<TransactionReceipt> {
  try {
    return await rpc.getTransactionReceipt({ hash });
  } catch (error) {
    const missing = error instanceof BaseError && error.walk((cause) => (cause as Error).name === "TransactionReceiptNotFoundError") !== null;
    if (!missing) throw readFailure(error, "", `reading the receipt of ${hash} on ${network.label}`);
    let tx: { blockNumber: bigint | null } | null = null;
    try {
      tx = await rpc.getTransaction({ hash });
    } catch (lookup) {
      const unknown = lookup instanceof BaseError && lookup.walk((cause) => (cause as Error).name === "TransactionNotFoundError") !== null;
      if (!unknown) throw readFailure(lookup, "", `looking up transaction ${hash} on ${network.label}`);
    }
    if (tx && tx.blockNumber !== null) {
      throw new CliError(`${hash} is mined on ${network.label} (block ${tx.blockNumber}), but this RPC returned no receipt for it: it has pruned old receipts and logs. Retry with an RPC that serves full history; this says nothing about the transaction.`, "network");
    }
    if (tx) throw new CliError(`${hash} is not mined yet on ${network.label}; wait for it to confirm, then re-run`, "input");
    throw new CliError(`no transaction ${hash} on ${network.label}: check the hash and the network`, "input");
  }
}

type KlDispute = { subcourtID: bigint; arbitrated: Address; period: number; lastPeriodChange: bigint; ruled: boolean };
async function readKlDispute(rpc: PublicClient, network: Network, disputeId: bigint): Promise<KlDispute> {
  let row: readonly [bigint, Address, bigint, number, bigint, bigint, bigint, boolean];
  const missing = `dispute ${disputeId} does not exist on ${network.label} KlerosLiquid — check the ID and the network`;
  try {
    row = await rpc.readContract({ address: getAddress(network.klerosLiquid), abi: klerosLiquidAbi, functionName: "disputes", args: [disputeId] }) as typeof row;
  } catch (error) {
    throw readFailure(error, missing, `reading KlerosLiquid dispute ${disputeId} on ${network.label}`);
  }
  // Gnosis stores disputes in a mapping: an unknown ID reads as all zeros.
  if (BigInt(row[1]) === 0n) throw new Error(missing);
  return { subcourtID: row[0], arbitrated: getAddress(row[1]), period: row[3], lastPeriodChange: row[4], ruled: row[7] };
}

export type EvidenceDeadline = {
  period: string | null;
  /// Current round, 0-based (0 = the original round, ≥1 = an appeal round); null if unread.
  round: number | null;
  evidencePeriodOpen: boolean | null;
  /// false when the reads failed: no deadline is reported rather than a guessed one.
  deadlineAvailable: boolean;
  evidenceDeadline: string | null;
  evidenceDeadlineUnix: number | null;
  secondsLeft: number | null;
  deadlineAsOfBlock: string | null;
  deadlineDetail: string;
};

/// The evidence period's earliest close: lastPeriodChange + timesPerPeriod[0].
/// KlerosLiquid lets anyone call passPeriod from that moment on (once every juror
/// is drawn), so it is the deadline to beat, not a guaranteed cutoff. That
/// minimum applies to round 0 only: in an appeal round passPeriod skips the
/// time check (`votes.length > 1 || elapsed >= timesPerPeriod`), so the
/// period can close as soon as the jurors are drawn and no deadline exists.
/// Outside the evidence period lastPeriodChange dates a later period, so no
/// deadline is derived from it: it has passed. `rounds` is
/// getDispute(id).votesLengths.length;
/// `now` is the latest block's timestamp.
export function computeEvidenceDeadline(input: { disputeId: bigint; period: string; lastPeriodChange: bigint; evidenceSeconds: bigint; rounds: bigint; now: bigint; blockNumber: bigint }): EvidenceDeadline {
  const { disputeId, period, lastPeriodChange, evidenceSeconds, rounds, now, blockNumber } = input;
  const iso = (unix: bigint) => new Date(Number(unix) * 1000).toISOString();
  const asOf = `block ${blockNumber} (${iso(now)})`;
  const round = rounds > 0n ? Number(rounds - 1n) : 0;
  const base = { period, round, deadlineAvailable: true, deadlineAsOfBlock: blockNumber.toString() };
  if (period !== "evidence") {
    return {
      ...base, evidencePeriodOpen: false, evidenceDeadline: null, evidenceDeadlineUnix: null, secondsLeft: null,
      deadlineDetail: `Dispute ${disputeId}: the evidence deadline has passed — the case is in the "${period}" period since ${iso(lastPeriodChange)} (as of ${asOf}).${period === "appeal" ? " A funded appeal opens a new round, whose evidence period can close as soon as its jurors are drawn." : ""}`,
    };
  }
  if (round > 0) {
    return {
      ...base, evidencePeriodOpen: true, evidenceDeadline: null, evidenceDeadlineUnix: null, secondsLeft: null,
      deadlineDetail: `Dispute ${disputeId}: appeal round ${round} is in its evidence period since ${iso(lastPeriodChange)} (as of ${asOf}), and an appeal round's evidence period has no minimum length — anyone can close it with passPeriod as soon as the jurors are drawn. There is no deadline to count on: send evidence now.`,
    };
  }
  const deadline = lastPeriodChange + evidenceSeconds;
  const secondsLeft = Number(deadline - now);
  return {
    ...base, evidencePeriodOpen: true, evidenceDeadline: iso(deadline), evidenceDeadlineUnix: Number(deadline), secondsLeft,
    deadlineDetail: secondsLeft > 0
      ? `Dispute ${disputeId}: evidence period closes at the earliest ${iso(deadline)}, ${secondsLeft} s after ${asOf}. It ends when someone calls passPeriod after that (once jurors are drawn); evidence sent before ${iso(deadline)} is in time, anything later is not guaranteed to be.`
      : `Dispute ${disputeId}: the evidence period's earliest close ${iso(deadline)} passed ${-secondsLeft} s before ${asOf}; it is still open only until someone calls passPeriod, which can happen at any moment. Send evidence now.`,
  };
}

/// The warning a deadline adds to `warnings`, if any: an appeal round's evidence
/// period without a minimum, or a deadline that could not be read.
export function evidenceDeadlineWarning(deadline: EvidenceDeadline): string | null {
  if (!deadline.deadlineAvailable) return deadline.deadlineDetail;
  if (deadline.evidencePeriodOpen && deadline.evidenceDeadline === null) return deadline.deadlineDetail;
  return null;
}

/// Read what computeEvidenceDeadline needs at the latest block: the dispute
/// (unless already read), its subcourt's timesPerPeriod via getSubcourt and its
/// round count via getDispute. A failure never fails the command and never
/// yields a guessed value: it degrades to "deadline unavailable"
/// (deadlineAvailable: false, every deadline field null).
async function readEvidenceDeadline(rpc: PublicClient, network: Network, disputeId: bigint, known?: KlDispute): Promise<EvidenceDeadline> {
  const kl = getAddress(network.klerosLiquid);
  try {
    const block = await rpc.getBlock({ blockTag: "latest" });
    let state: { subcourtID: bigint; period: number; lastPeriodChange: bigint } | undefined = known;
    if (!state) {
      const row = await rpc.readContract({ address: kl, abi: klerosLiquidAbi, functionName: "disputes", args: [disputeId], blockNumber: block.number }) as readonly [bigint, Address, bigint, number, bigint, bigint, bigint, boolean];
      state = { subcourtID: row[0], period: row[3], lastPeriodChange: row[4] };
    }
    const [[, times], [votesLengths]] = await Promise.all([
      rpc.readContract({ address: kl, abi: klerosLiquidAbi, functionName: "getSubcourt", args: [state.subcourtID], blockNumber: block.number }) as Promise<readonly [readonly bigint[], readonly bigint[]]>,
      rpc.readContract({ address: kl, abi: klerosLiquidAbi, functionName: "getDispute", args: [disputeId], blockNumber: block.number }) as Promise<readonly (readonly bigint[])[]>,
    ]);
    return computeEvidenceDeadline({
      disputeId, period: PERIODS[state.period] ?? String(state.period), lastPeriodChange: state.lastPeriodChange,
      evidenceSeconds: times[0], rounds: BigInt(votesLengths.length), now: block.timestamp, blockNumber: block.number,
    });
  } catch (error) {
    const period = known ? PERIODS[known.period] ?? String(known.period) : null;
    return {
      period, round: null, evidencePeriodOpen: period === null ? null : period === "evidence", deadlineAvailable: false,
      evidenceDeadline: null, evidenceDeadlineUnix: null, secondsLeft: null, deadlineAsOfBlock: null,
      deadlineDetail: `Dispute ${disputeId}: evidence deadline unavailable — reading the evidence deadline of dispute ${disputeId} on ${network.label} failed (${shortError(error)}). No deadline is reported rather than a guessed one: treat the evidence period as able to close at any moment and send evidence now; rerun with a working RPC to read the deadline.`,
    };
  }
}

type ProxyDispute = { arbitratorExtraData: Hex; isRuled: boolean; disputeIDOnArbitratorSide: bigint };
async function readProxyDispute(rpc: PublicClient, network: Network, localId: bigint): Promise<ProxyDispute> {
  try {
    const [arbitratorExtraData, isRuled, , disputeIDOnArbitratorSide] = await rpc.readContract({
      address: getAddress(network.arbitrableProxy), abi: proxyAbi, functionName: "disputes", args: [localId],
    }) as readonly [Hex, boolean, bigint, bigint];
    return { arbitratorExtraData, isRuled, disputeIDOnArbitratorSide };
  } catch (error) {
    throw readFailure(error, `ArbitrableProxy has no local dispute ${localId} on ${network.label}`, `reading ArbitrableProxy.disputes(${localId}) on ${network.label}`);
  }
}

/// The local ID (evidence group) of a dispute this proxy created, from the chain
/// only: the creation transaction's Dispute event and/or the proxy's own mapping,
/// which answers 0 for disputes it never created and is therefore cross-checked
/// against disputes(localID).disputeIDOnArbitratorSide. Two readings must agree.
async function deriveCase(rpc: PublicClient, network: Network, target: { disputeId?: bigint; creationTx?: Hex }) {
  const proxy = getAddress(network.arbitrableProxy);
  const sources: string[] = [];
  let fromEvent: { disputeId: bigint; localId: bigint; metaEvidenceId: bigint } | undefined;
  if (target.creationTx) {
    const creation = await getReceipt(rpc, network, target.creationTx);
    if (creation.status !== "success") throw new Error(`${target.creationTx} reverted on ${network.label}: it created no dispute`);
    const created = decodeProxyDisputes(network, creation.logs);
    if (created.length === 0) throw new Error(`${target.creationTx} emits no Dispute event from the ArbitrableProxy on ${network.label}; it did not create a dispute through this skill's deployment`);
    const matching = target.disputeId === undefined ? created : created.filter((one) => one.disputeId === target.disputeId);
    if (matching.length === 0) throw new Error(`${target.creationTx} created dispute ${created.map((one) => one.disputeId).join(", ")}, not ${target.disputeId}: the transaction and the dispute ID disagree`);
    if (matching.length > 1) throw new Error(`${target.creationTx} created ${matching.length} disputes; add --dispute <id> to say which one`);
    fromEvent = matching[0];
    if (fromEvent.metaEvidenceId !== fromEvent.localId) throw new Error(`the Dispute event in ${target.creationTx} has MetaEvidence ID ${fromEvent.metaEvidenceId} but evidence group ${fromEvent.localId}; ArbitrableProxy always emits the same local ID twice, so this is not the contract this skill was verified against`);
    sources.push(`the ArbitrableProxy Dispute event in ${target.creationTx}`);
  }
  const disputeId = fromEvent?.disputeId ?? target.disputeId;
  if (disputeId === undefined) throw new Error("needs --dispute <dispute id>, --creation-tx <hash>, or both");

  const kl = await readKlDispute(rpc, network, disputeId);
  if (kl.arbitrated !== proxy) {
    throw new Error(`dispute ${disputeId} belongs to arbitrable ${kl.arbitrated}, not this skill's ArbitrableProxy ${proxy}. Evidence for it goes through that arbitrable's own flow, not this helper.`);
  }
  let localId: bigint;
  try {
    localId = await rpc.readContract({ address: proxy, abi: proxyAbi, functionName: "externalIDtoLocalID", args: [disputeId] }) as bigint;
  } catch (error) {
    throw readFailure(error, `ArbitrableProxy.externalIDtoLocalID(${disputeId}) reverted on ${network.label}`, `reading ArbitrableProxy.externalIDtoLocalID(${disputeId}) on ${network.label}`);
  }
  const proxyDispute = await readProxyDispute(rpc, network, localId);
  if (proxyDispute.disputeIDOnArbitratorSide !== disputeId) {
    throw new Error(`ArbitrableProxy.externalIDtoLocalID(${disputeId}) answered ${localId}, but local dispute ${localId} is KlerosLiquid dispute ${proxyDispute.disputeIDOnArbitratorSide}. The mapping answers 0 for disputes the proxy never created; do not submit until that is explained.`);
  }
  sources.push("ArbitrableProxy.externalIDtoLocalID, confirmed by disputes(localID).disputeIDOnArbitratorSide");
  if (fromEvent && fromEvent.localId !== localId) {
    throw new Error(`the creation transaction and the ArbitrableProxy disagree about the evidence group of dispute ${disputeId} (${fromEvent.localId} vs ${localId}); do not submit until that is explained`);
  }
  return { disputeId, localId, kl, proxyDispute, sources };
}

async function prepareEvidence(evidenceUri: string, target: { disputeId?: bigint; creationTx?: Hex }, rpcUrl: string, requested?: string) {
  const network = await resolveNetwork(requested, rpcUrl);
  const rpc = client(network, rpcUrl);
  const checks = await verifyDeployment(rpc, network);
  const warnings: string[] = [];

  const fetched = await fetchIpfsJson(evidenceUri, "evidenceURI", MAX_EVIDENCE_BYTES);
  const evidence = checkEvidence(fetched.value, fetched.bytes, `evidence JSON ${evidenceUri}`);
  checks.push({ name: "evidence-json", status: "ok", detail: `${fetched.url} → ${fetched.bytes} bytes, valid evidence JSON (name, description${evidence.fileURI ? ", fileURI" : ""}).` });
  if (evidence.fileURI) checks.push(await checkIpfsResolves(evidence.fileURI, "fileURI"));

  const derived = await deriveCase(rpc, network, target);
  const { disputeId, localId, kl, proxyDispute } = derived;
  if (proxyDispute.isRuled || kl.ruled) {
    throw new Error(`dispute ${disputeId} is already ruled on ${network.label}; evidence can no longer affect it (submitEvidence reverts once the proxy records the ruling)`);
  }
  const period = PERIODS[kl.period] ?? String(kl.period);
  checks.push({ name: "dispute", status: "ok", detail: `Dispute ${disputeId} exists on ${network.label}: court ${kl.subcourtID}, period "${period}", created through this skill's ArbitrableProxy, not ruled.` });
  checks.push({
    name: "evidence-group",
    status: "ok",
    detail: `Dispute ${disputeId} is keyed to local ID / evidence group ${localId}, read from ${derived.sources.join(" and ")}${localId === disputeId ? " — equal here by coincidence, never by rule" : ""}.`,
  });
  const deadline = await readEvidenceDeadline(rpc, network, disputeId, kl);
  checks.push({ name: "evidence-deadline", status: deadline.evidencePeriodOpen && deadline.secondsLeft !== null && deadline.secondsLeft > 0 ? "ok" : "warn", detail: deadline.deadlineDetail });
  const deadlineWarning = evidenceDeadlineWarning(deadline);
  if (deadlineWarning) warnings.push(deadlineWarning);
  if (period !== "evidence") warnings.push(`Dispute ${disputeId} is in the "${period}" period, not "evidence". The submission is still recorded on chain, but jurors may already have voted.`);
  warnings.push(...testNetworkWarnings(network));
  const data = encodeFunctionData({ abi: proxyAbi, functionName: "submitEvidence", args: [localId, evidenceUri] });

  return {
    kind: "kleros-v1-evidence-preflight",
    ok: true,
    blocking: [] as string[],
    status: "REVIEW_ONLY_NOT_SUBMITTED",
    network: networkSummary(network),
    checks,
    disputeId: disputeId.toString(),
    evidenceGroupId: localId.toString(),
    period,
    round: deadline.round,
    evidencePeriodOpen: deadline.evidencePeriodOpen,
    deadlineAvailable: deadline.deadlineAvailable,
    evidenceDeadline: deadline.evidenceDeadline,
    evidenceDeadlineUnix: deadline.evidenceDeadlineUnix,
    secondsLeft: deadline.secondsLeft,
    deadlineAsOfBlock: deadline.deadlineAsOfBlock,
    evidenceURI: evidenceUri,
    evidence,
    // `data` is the field a wallet sends; `calldata` repeats it under the V2 helper's name.
    transaction: {
      chainId: network.chainId,
      to: getAddress(network.arbitrableProxy),
      valueWei: 0n,
      functionName: "submitEvidence",
      data,
      calldata: data,
      decodedArguments: { localDisputeID: localId, evidenceURI: evidenceUri },
    },
    warnings,
    nextStep: `${deadline.deadlineDetail} Review the rendered name, description and fileURI. Explicit approval is required before any signature or broadcast; an approval given with the case counts only if it named this same evidence. Once it confirms, run \`receipt --tx <evidence hash> --dispute ${disputeId}\` to prove the Evidence event carries evidence group ${localId}, then confirm it is visible on the case — a confirmed transaction is not yet visible evidence.`,
  };
}

/// Decode arbitrator extra data the way KlerosLiquid does (64+ bytes: court, jurors).
function decodeExtraData(data: Hex) {
  if ((data.length - 2) / 2 < 64) return { court: 0n, jurors: 3n, defaulted: true };
  const [court, jurors] = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], `0x${data.slice(2, 130)}`) as [bigint, bigint];
  return { court, jurors: jurors === 0n ? 3n : jurors, defaulted: false };
}

/// Turn a confirmed transaction into the IDs it produced. Reads only, safe to re-run.
/// With --dispute it is the verification step of an evidence submission.
async function receipt(hash: Hex, rpcUrl: string, requested?: string, expectDisputeId?: bigint) {
  const network = await resolveNetwork(requested, rpcUrl);
  const kl = getAddress(network.klerosLiquid);
  const proxy = getAddress(network.arbitrableProxy);
  const rpc = client(network, rpcUrl);
  const checks = await verifyDeployment(rpc, network);
  const transactionReceipt = await getReceipt(rpc, network, hash);

  let expected: { disputeId: bigint; localId: bigint } | undefined;
  if (expectDisputeId !== undefined) {
    const derived = await deriveCase(rpc, network, { disputeId: expectDisputeId });
    expected = { disputeId: derived.disputeId, localId: derived.localId };
  }

  const creations: { disputeId: bigint; arbitrable: Address }[] = [];
  const proxyDisputes = decodeProxyDisputes(network, transactionReceipt.logs);
  const metaEvidenceUris = new Map<bigint, string>();
  const evidenceEvents: { group: bigint; party: Address; evidence: string; arbitrator: Address }[] = [];
  for (const log of transactionReceipt.logs) {
    const address = getAddress(log.address);
    try {
      if (address === kl) {
        const event = decodeEventLog({ abi: klerosLiquidAbi, data: log.data, topics: log.topics });
        if (event.eventName === "DisputeCreation") {
          const args = event.args as { _disputeID: bigint; _arbitrable: Address };
          creations.push({ disputeId: args._disputeID, arbitrable: getAddress(args._arbitrable) });
        }
      } else if (address === proxy) {
        const event = decodeEventLog({ abi: proxyAbi, data: log.data, topics: log.topics });
        if (event.eventName === "MetaEvidence") {
          const args = event.args as { _metaEvidenceID: bigint; _evidence: string };
          metaEvidenceUris.set(args._metaEvidenceID, args._evidence);
        } else if (event.eventName === "Evidence") {
          const args = event.args as { _arbitrator: Address; _evidenceGroupID: bigint; _party: Address; _evidence: string };
          evidenceEvents.push({ group: args._evidenceGroupID, party: getAddress(args._party), evidence: args._evidence, arbitrator: getAddress(args._arbitrator) });
        }
      }
    } catch {
      // another event of the same contract: ignore
    }
  }

  const blocking: string[] = [];
  const warnings: string[] = [];
  const disputes = [];
  const deadlines: string[] = []; // each created case's evidence deadline, read live
  for (const creation of creations) {
    const fromProxy = creation.arbitrable === proxy;
    const match = proxyDisputes.find((one) => one.disputeId === creation.disputeId);
    if (!fromProxy) {
      disputes.push({ disputeId: creation.disputeId.toString(), arbitrable: creation.arbitrable, viaAllowlistedProxy: false, evidenceGroupId: null });
      continue;
    }
    if (!match) {
      blocking.push(`KlerosLiquid created dispute ${creation.disputeId} for the ArbitrableProxy, but the proxy emitted no Dispute event for it in ${hash}; the evidence group cannot be read from this transaction.`);
      continue;
    }
    let reads: [ProxyDispute, bigint, KlDispute, readonly (readonly bigint[])[]];
    try {
      reads = await Promise.all([
        readProxyDispute(rpc, network, match.localId),
        rpc.readContract({ address: proxy, abi: proxyAbi, functionName: "numberOfRulingOptions", args: [match.localId] }) as Promise<bigint>,
        readKlDispute(rpc, network, creation.disputeId),
        rpc.readContract({ address: kl, abi: klerosLiquidAbi, functionName: "getDispute", args: [creation.disputeId] }) as Promise<readonly (readonly bigint[])[]>,
      ]);
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw readFailure(error, `reading dispute ${creation.disputeId} reverted on ${network.label}`, `reading dispute ${creation.disputeId} on ${network.label}`);
    }
    const [proxyDispute, options, klDispute, [votesLengths]] = reads;
    // A failed read degrades to "deadline unavailable": the receipt still proves the dispute ID.
    const read = await readEvidenceDeadline(rpc, network, creation.disputeId, klDispute);
    const { deadlineDetail, ...deadline } = read;
    deadlines.push(deadlineDetail);
    const deadlineWarning = evidenceDeadlineWarning(read);
    if (deadlineWarning) warnings.push(deadlineWarning);
    const requested = decodeExtraData(proxyDispute.arbitratorExtraData);
    const seats = votesLengths[0] ?? 0n;
    if (klDispute.subcourtID !== requested.court) {
      warnings.push(`Dispute ${creation.disputeId}: the extra data asked for court ${requested.court}, KlerosLiquid records court ${klDispute.subcourtID} (an unknown court ID silently falls back to court 0; an appeal can also jump to a parent court).`);
    }
    if (seats > requested.jurors) {
      warnings.push(`Dispute ${creation.disputeId}: ${seats} juror seats in round 0 for ${requested.jurors} requested — the value paid was above the arbitration cost and bought extra jurors (never refunded).`);
    }
    if (options === OPEN_ANSWER_SPACE) {
      warnings.push(`Dispute ${creation.disputeId} has the open answer space (numberOfRulingOptions 0 → 2^256-2, used for uint and datetime questions); it is not a single-select case.`);
    }
    disputes.push({
      disputeId: creation.disputeId.toString(),
      evidenceGroupId: match.localId.toString(),
      metaEvidenceId: match.metaEvidenceId.toString(),
      metaEvidenceURI: metaEvidenceUris.get(match.metaEvidenceId) ?? null,
      arbitrable: creation.arbitrable,
      viaAllowlistedProxy: true,
      court: requested.court.toString(),
      jurors: requested.jurors.toString(),
      currentCourt: klDispute.subcourtID.toString(),
      seatsRound0: seats.toString(),
      numberOfRulingOptions: options.toString(),
      ...deadline,
      deadlineDetail,
      readBack: network.agentkitChain ? `${AGENTKIT} dispute brief ${creation.disputeId} --chain ${network.agentkitChain})` : null,
    });
  }
  for (const one of proxyDisputes) {
    if (!creations.some((creation) => creation.disputeId === one.disputeId && creation.arbitrable === proxy)) {
      blocking.push(`The ArbitrableProxy emitted Dispute ${one.disputeId} in ${hash} with no matching KlerosLiquid DisputeCreation; the two contracts disagree, so do not rely on these IDs.`);
    }
  }

  const evidence = [];
  for (const item of evidenceEvents) {
    let disputeId: bigint | null = proxyDisputes.find((one) => one.localId === item.group)?.disputeId ?? null;
    if (disputeId === null) disputeId = (await readProxyDispute(rpc, network, item.group)).disputeIDOnArbitratorSide;
    let isIpfsUri = true;
    try { normalizeIpfsUri(item.evidence, "evidence"); } catch { isIpfsUri = false; }
    evidence.push({
      evidenceGroupId: item.group.toString(),
      disputeId: disputeId.toString(),
      keyedToExpectedDispute: expected ? item.group === expected.localId : null,
      party: item.party,
      evidenceURI: item.evidence,
      isIpfsUri,
      openableUrl: isIpfsUri ? gatewayUrl(item.evidence) : null,
    });
    if (item.arbitrator !== kl) blocking.push(`An Evidence event in ${hash} names arbitrator ${item.arbitrator}, not KlerosLiquid ${kl}.`);
  }

  if (transactionReceipt.status !== "success") blocking.push(`Transaction ${hash} REVERTED: nothing was created or submitted. Do not report success.`);
  if (transactionReceipt.status === "success" && disputes.length === 0 && evidence.length === 0) {
    blocking.push(`Transaction ${hash} emitted no KlerosLiquid DisputeCreation and no ArbitrableProxy Evidence on ${network.label}; it is not a dispute creation or evidence submission for this deployment.`);
  }
  if (disputes.length > 0 && disputes.every((one) => !one.viaAllowlistedProxy) && evidence.length === 0) {
    blocking.push(`Transaction ${hash} created dispute ${disputes.map((one) => one.disputeId).join(", ")} through another arbitrable, not this skill's ArbitrableProxy; this skill does not handle it.`);
  }
  if (expected && evidence.length === 0) blocking.push(`--dispute ${expected.disputeId} asks to verify evidence, but ${hash} contains no ArbitrableProxy Evidence event.`);
  if (expected && evidence.some((item) => !item.keyedToExpectedDispute)) {
    blocking.push(`MIS-KEYED evidence: dispute ${expected.disputeId} is evidence group ${expected.localId}, and at least one Evidence event uses a different group. It will never appear on that case; resubmit against the correct group.`);
  }
  if (evidence.some((item) => !item.isIpfsUri)) blocking.push("An Evidence event does not carry an /ipfs/<CID> URI; the Court cannot fetch it. Upload the evidence JSON and resubmit its URI.");
  warnings.push(...blocking);

  return {
    kind: "kleros-v1-dispute-receipt",
    ok: blocking.length === 0,
    blocking,
    warnings,
    checks,
    network: networkSummary(network),
    transactionHash: hash,
    transactionUrl: `${network.explorer}/tx/${hash}`,
    status: transactionReceipt.status,
    blockNumber: transactionReceipt.blockNumber,
    gasUsed: transactionReceipt.gasUsed,
    to: transactionReceipt.to ? getAddress(transactionReceipt.to) : null,
    sentToAllowlistedProxy: transactionReceipt.to ? getAddress(transactionReceipt.to) === proxy : false,
    disputes,
    evidence,
    expected: expected ? { disputeId: expected.disputeId.toString(), evidenceGroupId: expected.localId.toString() } : null,
    note: [
      disputes.length === 0
        ? "No KlerosLiquid DisputeCreation in this transaction."
        : "Dispute ID from KlerosLiquid's DisputeCreation; evidence group (local ID) from the ArbitrableProxy Dispute event in the same transaction; court and jurors from the extra data the proxy stored.",
      ...deadlines,
      network.agentkitChain ? null : `agentkit does not advertise ${network.label} V1 reads; read the case with KlerosLiquid.disputes(id) or a block explorer.`,
      evidence.length === 0 || !expected
        ? null
        : evidence.every((item) => item.keyedToExpectedDispute)
          ? `Every Evidence event is keyed to evidence group ${expected.localId}, which is dispute ${expected.disputeId}.`
          : `MIS-KEYED: dispute ${expected.disputeId} is evidence group ${expected.localId}, and at least one Evidence event here uses a different group.`,
      evidence.length === 0 ? null : "A confirmed transaction is not visible evidence. Confirm the case shows it before reporting success.",
    ].filter(Boolean).join(" "),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const USAGE = `usage: prepare-v1-dispute.ts <command> [flags]

commands:
  validate   --case <file> --network <name> [--metaevidence <file>] [--evidence <file>]
             (--case may be left out to check only a MetaEvidence or evidence file before upload)
  quote      --case <file> --rpc-url <url> [--network <name>] [--max-fee <amount>]
  preflight  --case <file> --rpc-url <url> [--network <name>] [--max-fee <amount>] [--from <address>] [--human]
  prepare    --case <file> --rpc-url <url> [--network <name>] [--max-fee <amount>] [--expect-calldata <0x…>] [--from <address>]
  simulate   --case <file> --rpc-url <url> --from <address> [--network <name>] [--max-fee <amount>]
  evidence   --evidence-uri </ipfs/CID> --rpc-url <url> (--dispute <id> | --creation-tx <hash>) [--network <name>]
  receipt    --tx <hash> --rpc-url <url> [--network <name>] [--dispute <id>]

networks: ${Object.values(NETWORKS).map((n) => `${n.key} (${n.chainId}, ${n.currency})`).join(", ")}; Ethereum mainnet (1) is not enabled in this skill.
With --rpc-url the RPC chain ID is authoritative and --network is an optional
assertion against it; validate has no RPC, so --network is required there.
--max-fee is in the native coin (xDAI on Gnosis, ETH on Sepolia).

output: one JSON object on stdout with top-level "ok" (preflight --human: text).
exit:   0 ok · 2 completed but blocking (ok:false, see "blocking")
        1 error ({"ok":false,"error","kind":"input|network|internal"})
        64 usage error ({"ok":false,"kind":"usage"}) · --help/-h: this text, 0`;

/// Per-command flag allowlist: a misspelt or valueless safety flag is an error,
/// never silently ignored.
export const COMMAND_FLAGS: Record<string, { value: readonly string[]; boolean: readonly string[]; required: readonly string[] }> = {
  validate: { value: ["--case", "--network", "--metaevidence", "--evidence"], boolean: [], required: ["--network"] },
  quote: { value: ["--case", "--rpc-url", "--network", "--max-fee"], boolean: [], required: ["--case", "--rpc-url"] },
  preflight: { value: ["--case", "--rpc-url", "--network", "--max-fee", "--from"], boolean: ["--human"], required: ["--case", "--rpc-url"] },
  prepare: { value: ["--case", "--rpc-url", "--network", "--max-fee", "--expect-calldata", "--from"], boolean: [], required: ["--case", "--rpc-url"] },
  simulate: { value: ["--case", "--rpc-url", "--network", "--max-fee", "--from"], boolean: [], required: ["--case", "--rpc-url", "--from"] },
  evidence: { value: ["--evidence-uri", "--rpc-url", "--network", "--dispute", "--creation-tx"], boolean: [], required: ["--evidence-uri", "--rpc-url"] },
  receipt: { value: ["--tx", "--rpc-url", "--network", "--dispute"], boolean: [], required: ["--tx", "--rpc-url"] },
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

/// Everything that can be checked without the network, checked first. Failures
/// are usage errors (exit 64), except refusing Ethereum mainnet (exit 1, input).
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
  const from = get("--from");
  if (from !== undefined && !isAddress(from, { strict: true })) {
    throw new Error(`--from must be a 0x-prefixed 20-byte address with a valid checksum (or all lowercase), got ${JSON.stringify(from)}`);
  }
  const maxFee = get("--max-fee");
  const dispute = get("--dispute");
  const tx = get("--tx");
  const creationTx = get("--creation-tx");
  const evidenceUri = get("--evidence-uri");
  const expectCalldata = get("--expect-calldata");
  if (command === "evidence" && dispute === undefined && creationTx === undefined) {
    throw new Error("evidence needs --dispute <dispute id> or --creation-tx <hash>");
  }
  if (command === "validate" && !["--case", "--metaevidence", "--evidence"].some((name) => args.has(name))) {
    throw new Error("validate needs --case, --metaevidence or --evidence (or several)");
  }
  return {
    command: command as string,
    human: args.get("--human") === true,
    casePath: get("--case"),
    metaEvidencePath: get("--metaevidence"),
    evidencePath: get("--evidence"),
    evidenceUri: evidenceUri === undefined ? undefined : normalizeIpfsUri(evidenceUri, "--evidence-uri"),
    rpcUrl,
    network,
    from: from === undefined ? undefined : getAddress(from),
    maxFeeWei: maxFee === undefined ? undefined : parseMaxFee(maxFee),
    disputeId: dispute === undefined ? undefined : parseDecimalId(dispute, "--dispute"),
    tx: tx === undefined ? undefined : parseTxHash(tx, "--tx"),
    creationTx: creationTx === undefined ? undefined : parseTxHash(creationTx, "--creation-tx"),
    expectCalldata: expectCalldata === undefined ? undefined : parseExpectedCalldata(expectCalldata),
  };
}

/// Read and parse a JSON input file, naming the file on failure; keeps the byte size.
export async function readJsonFile(file: string, label: string): Promise<{ value: unknown; bytes: number }> {
  let buffer: Buffer;
  try {
    buffer = await readFile(file);
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw new CliError(`cannot read ${label} file ${JSON.stringify(file)}${code === "ENOENT" ? ": no such file" : code ? `: ${code}` : ""}`, "input", { cause: error });
  }
  try {
    return { value: JSON.parse(buffer.toString("utf8").replace(/^\uFEFF/, "")) as unknown, bytes: buffer.byteLength };
  } catch (error) {
    throw new CliError(`${label} file ${JSON.stringify(file)} is not valid JSON: ${(error as Error).message}`, "input", { cause: error });
  }
}

/// zod issues as "path: message" pairs instead of the raw issue dump.
export function formatZodError(error: z.ZodError) {
  const issues = error.issues.map((issue) => {
    const where = issue.path.reduce<string>((acc, key) => typeof key === "number" ? `${acc}[${key}]` : acc ? `${acc}.${String(key)}` : String(key), "");
    return `${where || "(root)"}: ${issue.message}`;
  });
  return `invalid input: ${issues.join("; ")}`;
}

/// Map any thrown value to the one JSON error object the CLI prints.
export function describeFailure(error: unknown): { ok: false; error: string; kind: ErrorKind } {
  let kind: ErrorKind;
  let message: string;
  if (error instanceof CliError) {
    kind = error.kind;
    message = error.message;
  } else if (error instanceof z.ZodError) {
    kind = "input";
    message = formatZodError(error);
  } else if (error instanceof BaseError) {
    // No receipt-not-found case as in V2: getReceipt turns a missing receipt into a CliError.
    kind = isContractRevert(error) ? "input" : "network";
    message = shortError(error);
  } else if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    kind = "network";
    message = error.message;
  } else if (error instanceof Error && error.constructor === Error) {
    kind = "input"; // plain Errors are this script's own refusals
    message = error.message;
  } else {
    kind = "internal";
    message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  return { ok: false, error: redact(message), kind };
}

const json = (value: unknown) => JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item, 2);

async function runCommand(argv: readonly string[]) {
  const cli = parseCommandLine(argv);
  const { command } = cli;
  const rpcUrl = cli.rpcUrl as string;
  const quoteOptions: QuoteOptions = { network: cli.network, maxFeeWei: cli.maxFeeWei };
  const readCase = async () => (await readJsonFile(cli.casePath as string, "case")).value;

  let output: { ok: boolean; blocking: string[] } & Record<string, unknown>;
  if (command === "validate") {
    const network = await resolveNetwork(cli.network);
    const warnings: string[] = [];
    const result: Record<string, unknown> = {};
    if (cli.casePath !== undefined) {
      const validated = validateCase(await readCase());
      result.case = { court: validated.court, jurors: validated.jurors, metaEvidenceURI: validated.metaEvidenceURI ?? null, extraData: validated.extraData };
      warnings.push(...validated.warnings);
    }
    if (cli.metaEvidencePath !== undefined) {
      const file = await readJsonFile(cli.metaEvidencePath, "MetaEvidence");
      const metaEvidence = checkMetaEvidence(file.value, "author", file.bytes, `MetaEvidence file ${JSON.stringify(cli.metaEvidencePath)}`);
      result.metaEvidence = { bytes: file.bytes, title: metaEvidence.title, question: metaEvidence.question, ballot: metaEvidence.ballot, numberOfRulingOptions: metaEvidence.numberOfRulingOptions, fileURI: metaEvidence.fileURI };
      warnings.push(...metaEvidence.warnings);
    }
    if (cli.evidencePath !== undefined) {
      const file = await readJsonFile(cli.evidencePath, "evidence");
      result.evidence = { bytes: file.bytes, ...checkEvidence(file.value, file.bytes, `evidence file ${JSON.stringify(cli.evidencePath)}`) };
    }
    warnings.push(...testNetworkWarnings(network));
    output = {
      ok: true,
      blocking: [],
      valid: true,
      network: networkSummary(network),
      ...result,
      warnings,
      nextStep: cli.casePath === undefined && cli.metaEvidencePath === undefined
        ? "Offline checks only: nothing was fetched or uploaded. Upload this evidence JSON with kleros-ipfs-upload (operation=evidence), then run evidence --evidence-uri /ipfs/<CID> with --creation-tx or --dispute once the case exists."
        : "Offline checks only: nothing was fetched, priced or uploaded. Upload the MetaEvidence (and evidence) with kleros-ipfs-upload, put the returned /ipfs/<CID> in the case, then run preflight.",
    };
  } else if (command === "quote") {
    const priced = await quote(await readCase(), rpcUrl, quoteOptions);
    output = {
      ok: true,
      blocking: [],
      network: networkSummary(priced.network),
      checks: priced.checks,
      court: priced.validated.court,
      jurors: priced.validated.jurors,
      extraData: priced.validated.extraData,
      numberOfRulingOptions: priced.metaEvidence.numberOfRulingOptions,
      currency: priced.network.currency,
      valueWei: priced.valueWei,
      value: formatEther(priced.valueWei),
      blockNumber: priced.blockNumber,
      quotedAt: priced.quotedAt,
      expiresAt: priced.expiresAt,
      warnings: priced.warnings,
    };
  } else if (command === "prepare") {
    const prepared = await prepare(await readCase(), rpcUrl, quoteOptions);
    const { priced, ...rest } = prepared;
    if (cli.expectCalldata !== undefined && prepared.data.toLowerCase() !== cli.expectCalldata) {
      // Refuse outright: no transaction is printed, so nothing unapproved can be sent.
      throw new CliError("the prepared calldata differs from --expect-calldata (the approved preflight's Calldata): the case file changed after approval. Do not send anything; re-run preflight --human and get a fresh approval.", "input");
    }
    const binding = { calldataMatchesApproved: cli.expectCalldata === undefined ? "not checked: pass --expect-calldata <approved preflight Calldata>" : true };
    if (cli.from === undefined) {
      output = { ok: true, blocking: [], network: networkSummary(priced.network), checks: priced.checks, ...rest, binding };
    } else {
      const { simulation, blocking } = await simulatePrepared(prepared, rpcUrl, cli.from);
      output = blocking.length === 0
        ? { ok: true, blocking, network: networkSummary(priced.network), checks: priced.checks, ...rest, binding, simulation }
        // Blocked: withhold to/value/data so a failing transaction is never handed to a wallet.
        : { ok: false, blocking, network: networkSummary(priced.network), checks: priced.checks, binding, simulation, warnings: [...prepared.warnings, ...blocking] };
    }
  } else if (command === "preflight") {
    const review = await preflight(await readCase(), rpcUrl, { ...quoteOptions, from: cli.from });
    if (cli.human) {
      console.log(formatHumanPreflight(review));
      return review.ok ? 0 : 2;
    }
    output = review;
  } else if (command === "simulate") {
    const prepared = await prepare(await readCase(), rpcUrl, quoteOptions);
    const { priced, ...rest } = prepared;
    const { simulation, blocking } = await simulatePrepared(prepared, rpcUrl, cli.from as Address);
    output = {
      ok: blocking.length === 0,
      blocking,
      network: networkSummary(priced.network),
      checks: priced.checks,
      prepared: rest,
      simulation,
      warnings: [...prepared.warnings, ...blocking],
    };
  } else if (command === "evidence") {
    output = await prepareEvidence(cli.evidenceUri as string, { disputeId: cli.disputeId, creationTx: cli.creationTx }, rpcUrl, cli.network);
  } else if (command === "receipt") {
    output = await receipt(cli.tx as Hex, rpcUrl, cli.network, cli.disputeId);
  } else {
    throw new CliError(`unknown command: ${command}`, "usage");
  }
  console.log(json(output));
  // Exit 2 = completed but found something that must stop the flow.
  return output.ok ? 0 : 2;
}

/// The only entry point. Never throws: every failure becomes one JSON object on
/// stdout plus one redacted line on stderr (stack only with DEBUG).
/// Exit 0 ok · 2 blocking · 1 error · 64 usage.
export async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 0 || argv.some((token) => token === "--help" || token === "-h") || argv[0] === "help") {
    console.log(USAGE);
    return 0;
  }
  try {
    return await runCommand(argv);
  } catch (error) {
    const failure = describeFailure(error);
    console.log(json(failure.kind === "usage" ? { ...failure, usage: USAGE } : failure));
    console.error(`prepare-v1-dispute: ${failure.kind} error: ${failure.error.replace(/\s*\n\s*/g, " ")}${failure.kind === "usage" ? " (run with --help for usage)" : ""}`);
    if (process.env.DEBUG && error instanceof Error && error.stack) console.error(redact(error.stack));
    return failure.kind === "usage" ? 64 : 1;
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
