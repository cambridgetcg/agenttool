#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import {
  aliasBindingProblem,
  anchorSaltPath,
  assertSaltReproducesLedger,
  ensureAnchorSalt,
  epochAlias,
  peekAnchorSalt,
  requireAnchorSalt,
  workspaceAlias,
} from "../src/alias.js";
import {
  ANCHOR_MEMO_PROTOCOL,
  ANCHOR_SALT_BYTES,
  DEFAULT_FEE_UZRN,
  DEFAULT_GAS,
  LEGACY_ANCHOR_MEMO_PROTOCOL,
  MAX_MEMO_CHARS,
  NETWORKS,
  defaultCollabDbPath,
  defaultLedgerPath,
  type ZeroneNetworkConfig,
} from "../src/constants.js";
import { JournalReader, type JournalWorkspace } from "../src/journal.js";
import {
  anchorsForWorkspace,
  appendAnchor,
  emptyLedger,
  entryMemoProtocol,
  loadLedger,
  newAnchorEntry,
  recordAnchorOutcome,
  type AnchorEntry,
  type AnchorLedger,
} from "../src/ledger.js";
import { buildAliasedAnchorMemo, parseAnchorMemo } from "../src/memo.js";
import { computeAnchorStatus, type AnchorStatusReport } from "../src/status.js";
import {
  bankSendAnchorArgs,
  broadcastAnchor,
  createReadOnlyTxLookup,
  defaultZeronedBin,
  lookupTx,
  resolveKeyAddress,
  systemZeronedRunner,
  waitForTx,
} from "../src/zeroned.js";

const USAGE = `collab-zerone — witness-only zerone anchoring for agenttool-collab journals

The local collab journal stays canonical; the chain only witnesses its head
hashes. Anchoring never mutates the collab database.

Usage:
  collab-zerone status   [--workspace <id>] [--network <net>]
  collab-zerone verify   --workspace <id> [--network <net>] [--check-chain]
  collab-zerone anchor   --workspace <id> --network <net> [--key <name>]
                         [--dry-run] [--force] [--gas <n>] [--fee-uzrn <n>]
                         [--node <url>] [--keyring-home <path>] [--wait <seconds>]
  collab-zerone resolve  --workspace <id> [--network <net>]

Common flags: --db <path> --ledger <path> --json
Networks: ${Object.keys(NETWORKS).join(", ")} (no default; anchor requires --network)
zerone-testnet-1 was retired on 2026-12-09; it stays listed for existing anchors.
Each anchor is a 1uzrn bank send-to-self costing ~${DEFAULT_FEE_UZRN} uzrn in fees.

New anchors carry ${ANCHOR_MEMO_PROTOCOL} memos: salted aliases instead of
the workspace and epoch ids. The salt sits beside the ledger (<ledger>.salt,
mode 0600) and is created by the first anchor; back it up with the ledger.
Without it no alias can be re-derived, so verify, resolve and anchor refuse
(exit 2) rather than guess. Legacy ${LEGACY_ANCHOR_MEMO_PROTOCOL} anchors still
verify and resolve.

verify --check-chain also gates the exit code: every confirmed anchor must be
found on chain with code 0 and a byte-identical memo, or verify exits 2.
resolve re-queries submitted/ambiguous anchors and upgrades them only on
positive on-chain proof; it never re-broadcasts.

Exit codes: 0 ok · 1 error · 2 integrity/verification failure
            3 anchor(s) accepted or in flight but not yet resolved
`;

interface CliOptions {
  workspace?: string;
  network?: string;
  db: string;
  ledger: string;
  key?: string;
  node?: string;
  keyringHome?: string;
  gas: number;
  feeUzrn: number;
  waitSeconds: number;
  dryRun: boolean;
  force: boolean;
  checkChain: boolean;
  json: boolean;
}

function fail(message: string, code = 1): never {
  console.error(`collab-zerone: ${message}`);
  process.exit(code);
}

function resolveNetwork(options: CliOptions, name?: string): ZeroneNetworkConfig {
  const networkName = name ?? options.network;
  if (!networkName) fail(`--network <net> is required; there is no default network (known: ${Object.keys(NETWORKS).join(", ")})`);
  const base = NETWORKS[networkName];
  if (!base) fail(`unknown network "${networkName}" (known: ${Object.keys(NETWORKS).join(", ")})`);
  return {
    ...base,
    rpc: options.node ?? base.rpc,
    keyring_home: options.keyringHome ?? base.keyring_home,
  };
}

function loadLedgerSafe(path: string): { ledger: AnchorLedger; note: string | null } {
  try {
    return { ledger: loadLedger(path), note: null };
  } catch (error) {
    return {
      ledger: emptyLedger(),
      note: `anchor ledger unreadable (${error instanceof Error ? error.message : String(error)})`,
    };
  }
}

function requireWorkspace(reader: JournalReader, workspaceId: string): JournalWorkspace {
  const workspace = reader.getWorkspace(workspaceId);
  if (!workspace) fail(`workspace ${workspaceId} not found in the collab journal`);
  return workspace;
}

function statusIcon(status: AnchorStatusReport["status"]): string {
  switch (status) {
    case "anchored": return "🟢";
    case "anchor_stale": return "🟡";
    case "anchor_pending": return "🟠";
    case "unanchored": return "⚪";
    case "anchor_conflict": return "🔴";
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAliased(entry: AnchorEntry): boolean {
  return entryMemoProtocol(entry) === ANCHOR_MEMO_PROTOCOL;
}

/**
 * An observed memo matches an entry only under the entry's own protocol: a
 * legacy entry by its raw ids, a 0.2 entry by aliases that re-derive from the
 * salt. Any other protocol never matches.
 */
function memoMatchesEntry(memo: string | undefined, entry: AnchorEntry, salt: Uint8Array | null): boolean {
  if (memo === undefined || memo !== entry.memo || memo.length > MAX_MEMO_CHARS) return false;
  const parsed = parseAnchorMemo(memo);
  if (parsed === null || parsed.protocol !== entryMemoProtocol(entry)
    || parsed.sequence !== entry.sequence || parsed.head_hash !== entry.head_hash) {
    return false;
  }
  if (parsed.protocol === LEGACY_ANCHOR_MEMO_PROTOCOL) {
    return parsed.workspace_id === entry.workspace_id && parsed.epoch_id === entry.epoch_id;
  }
  return aliasBindingProblem(entry, salt) === null
    && parsed.workspace_alias === entry.workspace_alias
    && parsed.epoch_alias === entry.epoch_alias;
}

/**
 * Why an entry's recorded memo is not bound to its workspace, or null when it
 * is. Legacy entries carry raw ids and need no salt; 0.2 entries must
 * re-derive from the salt; any protocol this CLI does not know fails closed.
 */
function memoBindingProblem(entry: AnchorEntry, salt: Uint8Array | null): string | null {
  const protocol = entryMemoProtocol(entry);
  if (protocol === LEGACY_ANCHOR_MEMO_PROTOCOL) return null;
  if (protocol === ANCHOR_MEMO_PROTOCOL) return aliasBindingProblem(entry, salt);
  return `unknown memo protocol ${JSON.stringify(protocol).slice(0, 80)}; this CLI cannot check it`;
}

/**
 * Read (never create) the salt when any of `entries` is a 0.2 anchor. The
 * note explains a missing or unusable salt; callers decide how to fail.
 */
function saltForEntries(ledgerPath: string, entries: readonly AnchorEntry[]): { salt: Buffer | null; note: string | null } {
  if (!entries.some(isAliased)) return { salt: null, note: null };
  try {
    return { salt: requireAnchorSalt(anchorSaltPath(ledgerPath), entries), note: null };
  } catch (error) {
    return { salt: null, note: errorText(error) };
  }
}

function commandStatus(options: CliOptions): void {
  const reader = new JournalReader(options.db);
  try {
    const workspaces = options.workspace
      ? [requireWorkspace(reader, options.workspace)]
      : reader.listWorkspaces();
    const { ledger, note } = loadLedgerSafe(options.ledger);
    const reports: Array<AnchorStatusReport & { workspace_name: string; network: string | null }> = [];
    const reportedEntries: AnchorEntry[] = [];
    for (const workspace of workspaces) {
      const head = {
        workspace_id: workspace.id,
        epoch_id: workspace.epoch_id,
        event_head_sequence: workspace.event_head_sequence,
        event_head_hash: workspace.event_head_hash,
      };
      const entries = anchorsForWorkspace(ledger, workspace.id, workspace.epoch_id, options.network);
      reportedEntries.push(...entries);
      const networks = options.network
        ? [options.network]
        : [...new Set(entries.map(entry => entry.network))];
      const hashAt = (sequence: number): string | null => {
        const verification = reader.verify(workspace.id, sequence);
        return verification.valid ? verification.hash_at_sequence : null;
      };
      if (networks.length === 0) {
        reports.push({
          ...computeAnchorStatus(head, [], hashAt),
          workspace_name: workspace.name,
          network: null,
        });
        continue;
      }
      for (const network of networks) {
        reports.push({
          ...computeAnchorStatus(head, entries.filter(entry => entry.network === network), hashAt),
          workspace_name: workspace.name,
          network,
        });
      }
    }
    // Status stays a fail-open report (like collab_anchor_status): the local
    // states never depend on the salt, so an unusable salt is a warning here.
    // verify, resolve and anchor are where it fails closed.
    const { salt, note: saltLoadNote } = saltForEntries(options.ledger, reportedEntries);
    const unbound = salt
      ? reportedEntries.filter(entry => isAliased(entry) && aliasBindingProblem(entry, salt) !== null).length
      : 0;
    const saltNote = saltLoadNote ?? (unbound > 0
      ? `${unbound} ${ANCHOR_MEMO_PROTOCOL} anchor(s) do not re-derive from the anchor alias salt; run verify`
      : null);
    if (options.json) {
      console.log(JSON.stringify({ ledger_path: options.ledger, ledger_note: note, salt_note: saltNote, reports }, null, 2));
      return;
    }
    if (note) console.log(`⚠ ${note}`);
    if (saltNote) console.log(`⚠ ${saltNote}`);
    for (const report of reports) {
      const where = report.network ? ` [${report.network}]` : "";
      const anchorInfo = report.anchor
        ? ` (anchor seq ${report.anchor.sequence}${report.anchor.tx_hash ? `, tx ${report.anchor.tx_hash.slice(0, 12)}…` : ""})`
        : "";
      console.log(
        `${statusIcon(report.status)} ${report.workspace_name} (${report.workspace_id})${where}`
        + ` head ${report.head_sequence}: ${report.status} — ${report.reason}${anchorInfo}`,
      );
    }
  } finally {
    reader.close();
  }
}

async function commandVerify(options: CliOptions): Promise<void> {
  if (!options.workspace) fail("verify requires --workspace <id>");
  const reader = new JournalReader(options.db);
  try {
    const workspace = requireWorkspace(reader, options.workspace);
    const journal = reader.verify(workspace.id);
    const { ledger, note } = loadLedgerSafe(options.ledger);
    const entries = anchorsForWorkspace(ledger, workspace.id, workspace.epoch_id, options.network);
    const { salt, note: saltNote } = saltForEntries(options.ledger, entries);
    const lookup = options.checkChain ? createReadOnlyTxLookup(defaultZeronedBin(), {
      max_output_bytes: Number(process.env.COLLAB_ZERONE_QUERY_MAX_OUTPUT_BYTES ?? 262_144),
      timeout_ms: Number(process.env.COLLAB_ZERONE_QUERY_TIMEOUT_MS ?? 10_000),
    }) : null;
    const anchorChecks = [];
    for (const entry of entries) {
      const memoProtocol = entryMemoProtocol(entry);
      const aliasDetail = memoBindingProblem(entry, salt);
      // null for a legacy entry: its memo carries raw ids, with no alias to check.
      const aliasMatch = memoProtocol === LEGACY_ANCHOR_MEMO_PROTOCOL ? null : aliasDetail === null;
      let localMatch = false;
      let localDetail: string;
      if (!journal.valid) {
        localDetail = `journal itself failed verification (${journal.failure})`;
      } else {
        const prefix = reader.verify(workspace.id, entry.sequence);
        localMatch = prefix.valid && prefix.head_consistent && prefix.hash_at_sequence === entry.head_hash;
        localDetail = prefix.valid
          ? (localMatch ? "recomputed hash matches anchor" : "recomputed hash DIFFERS from anchor")
          : `prefix verification failed (${prefix.failure})`;
      }
      let chain: { found: boolean; height: number | null; tx_code: number | null; memo_matches: boolean; detail: string | null } | null = null;
      if (lookup && entry.tx_hash) {
        const network = resolveNetwork(options, entry.network);
        const found = await lookup(network, entry.tx_hash);
        chain = {
          found: found.found,
          height: found.height ?? null,
          tx_code: found.code ?? null,
          memo_matches: memoMatchesEntry(found.memo, entry, salt),
          detail: found.detail ?? null,
        };
      }
      anchorChecks.push({
        anchor: entry,
        memo_protocol: memoProtocol,
        local_match: localMatch,
        local_detail: localDetail,
        alias_match: aliasMatch,
        alias_detail: aliasDetail,
        chain,
      });
    }
    // Every 0.2 entry, whatever its status, must re-derive from the salt: a
    // lost or replaced salt fails closed here rather than at the next anchor.
    const localOk = journal.valid && anchorChecks.every(check =>
      (check.anchor.status !== "confirmed" || check.local_match) && check.alias_match !== false);
    // --check-chain gates the exit code too: a confirmed anchor must be found
    // on chain with code 0 and a byte-identical memo, or verification fails.
    const chainOk = !options.checkChain || anchorChecks.every(check =>
      check.anchor.status !== "confirmed"
      || (check.local_match && check.chain !== null && check.chain.found
        && check.chain.tx_code === 0 && Number.isSafeInteger(check.chain.height)
        && check.chain.height !== null && check.chain.height > 0 && check.chain.memo_matches));
    const result = {
      workspace_id: workspace.id,
      epoch_id: workspace.epoch_id,
      journal_valid: journal.valid,
      journal_detail: journal.valid
        ? `${journal.checked_events} events verified; head consistent`
        : `${journal.failure}${"failed_sequence" in journal && journal.failed_sequence ? ` at sequence ${journal.failed_sequence}` : ""}`,
      chain_checked: options.checkChain,
      ledger_note: note,
      salt_note: saltNote,
      anchors: anchorChecks,
    };
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`${journal.valid ? "🟢" : "🔴"} journal: ${result.journal_detail}`);
      if (note) console.log(`⚠ ${note}`);
      if (saltNote) console.log(`🔴 ${saltNote}`);
      for (const check of anchorChecks) {
        const aliasPart = check.alias_match === null
          ? ""
          : ` | alias: ${check.alias_match ? "re-derived" : `NOT VERIFIED (${check.alias_detail})`}`;
        const chainPart = check.chain
          ? ` | chain: ${check.chain.found ? `found @${check.chain.height}, code ${check.chain.tx_code}, memo ${check.chain.memo_matches ? "matches" : "MISMATCH"}` : `not found (${check.chain.detail ?? "no detail"})`}`
          : "";
        console.log(
          `${check.local_match && check.alias_match !== false ? "🟢" : "🔴"} anchor seq ${check.anchor.sequence}`
          + ` [${check.anchor.network}] ${check.anchor.status}: ${check.local_detail}${aliasPart}${chainPart}`,
        );
      }
      if (anchorChecks.length === 0) console.log("⚪ no anchors recorded for this workspace/epoch");
    }
    process.exit(localOk && chainOk ? 0 : 2);
  } finally {
    reader.close();
  }
}

async function commandAnchor(options: CliOptions): Promise<void> {
  if (!options.workspace) fail("anchor requires --workspace <id>");
  const network = resolveNetwork(options);
  const { ledger, note } = loadLedgerSafe(options.ledger);
  if (note) fail(`refusing to anchor with an unreadable ledger: ${note}`);

  const reader = new JournalReader(options.db);
  let workspace: JournalWorkspace;
  let report: AnchorStatusReport;
  let sameSeqOpen: AnchorEntry | undefined;
  try {
    workspace = requireWorkspace(reader, options.workspace);
    const verification = reader.verify(workspace.id);
    if (!verification.valid) {
      fail(`refusing to anchor: journal verification failed (${verification.failure}); an anchor must never bless a broken chain`, 2);
    }
    const entries = anchorsForWorkspace(ledger, workspace.id, workspace.epoch_id, network.name);
    report = computeAnchorStatus(
      {
        workspace_id: workspace.id,
        epoch_id: workspace.epoch_id,
        event_head_sequence: workspace.event_head_sequence,
        event_head_hash: workspace.event_head_hash,
      },
      entries,
      (sequence: number): string | null => {
        const prefix = reader.verify(workspace.id, sequence);
        return prefix.valid ? prefix.hash_at_sequence : null;
      },
    );
    sameSeqOpen = entries.find(entry => entry.sequence === workspace.event_head_sequence
      && (entry.status === "submitted" || entry.status === "ambiguous"));
  } finally {
    reader.close();
  }

  if (report.status === "anchored" && !options.force) {
    console.log(`already anchored on ${network.name} at sequence ${report.anchor?.sequence} (tx ${report.anchor?.tx_hash ?? "?"}); nothing to do`);
    return;
  }
  // Anchoring over a conflict would launder tamper evidence into a fresh
  // green anchor; the newest confirmed anchor is what status reports.
  if (report.status === "anchor_conflict" && !options.force) {
    fail(`refusing to anchor: ${report.reason}. Investigate with 'verify' first; --force only if you explicitly intend to bless the current history over the recorded anchor`, 2);
  }
  if (sameSeqOpen && !options.force) {
    fail(`an anchor for sequence ${workspace.event_head_sequence} is already ${sameSeqOpen.status} (${sameSeqOpen.id}); run 'collab-zerone resolve --workspace ${workspace.id} --network ${network.name}' or --force`, 3);
  }

  const runner = systemZeronedRunner(defaultZeronedBin());
  const keyName = options.key ?? network.default_key;
  const address = resolveKeyAddress(runner, network, keyName);

  // New anchors publish salted aliases, never the ws_ path hash. A dry run
  // never creates the salt: when none exists yet it shows aliases from a
  // throwaway salt and says so.
  const saltPath = anchorSaltPath(options.ledger);
  let salt: Buffer;
  let saltState: "existing" | "created" | "illustrative";
  try {
    if (options.dryRun) {
      const existing = peekAnchorSalt(saltPath, ledger);
      salt = existing ?? randomBytes(ANCHOR_SALT_BYTES);
      saltState = existing ? "existing" : "illustrative";
    } else {
      const ensured = ensureAnchorSalt(saltPath, ledger);
      salt = ensured.salt;
      saltState = ensured.created ? "created" : "existing";
    }
    if (saltState !== "illustrative") assertSaltReproducesLedger(saltPath, salt, ledger);
  } catch (error) {
    fail(`refusing to anchor: ${errorText(error)}`, 2);
  }
  const aliases = {
    workspace_alias: workspaceAlias(salt, workspace.id),
    epoch_alias: epochAlias(salt, workspace.epoch_id),
  };
  const memo = buildAliasedAnchorMemo({
    ...aliases,
    sequence: workspace.event_head_sequence,
    head_hash: workspace.event_head_hash,
  });
  const txOptions = { gas: options.gas, fee_uzrn: options.feeUzrn };
  const args = bankSendAnchorArgs(network, address, memo, txOptions);
  const legacyAttempts = anchorsForWorkspace(ledger, workspace.id)
    .filter(entry => entryMemoProtocol(entry) === LEGACY_ANCHOR_MEMO_PROTOCOL && entry.tx_hash).length;
  const legacyNote = legacyAttempts > 0
    ? `note: ${legacyAttempts} earlier ${LEGACY_ANCHOR_MEMO_PROTOCOL} anchor(s) of this workspace may already show its ws_ id on chain;`
      + " new memos carry the alias, but the shared sending account still links them"
    : null;

  if (options.dryRun) {
    console.log(`dry run — would anchor ${workspace.name} (${workspace.id}) on ${network.name}:`);
    if (saltState === "illustrative") {
      console.log(`  salt: ${saltPath} does not exist yet; the first real anchor creates it, so the aliases below are illustrative only`);
    }
    console.log(`  memo: ${memo}`);
    console.log(`  cost: ~${options.feeUzrn} uzrn fees from ${address} (${keyName})`);
    console.log(`  zeroned ${args.join(" ")}`);
    if (legacyNote) console.log(`  ${legacyNote}`);
    return;
  }

  if (saltState === "created") {
    console.log(`created anchor alias salt ${saltPath} (mode 0600); back it up with the ledger, because without it these aliases cannot be re-derived`);
  }
  if (legacyNote) console.log(legacyNote);
  console.log(`anchoring ${workspace.name} head seq ${workspace.event_head_sequence} on ${network.name} (~${options.feeUzrn} uzrn fee, key ${keyName})`);
  // The entry lands in the ledger BEFORE broadcast so a crash mid-flight
  // leaves an honest "submitted" trace instead of silence.
  const entry = newAnchorEntry({
    workspace_id: workspace.id,
    epoch_id: workspace.epoch_id,
    sequence: workspace.event_head_sequence,
    head_hash: workspace.event_head_hash,
    network: network.name,
    caip2: network.caip2,
    account: address,
    memo,
    memo_protocol: ANCHOR_MEMO_PROTOCOL,
    ...aliases,
  });
  appendAnchor(options.ledger, entry);
  const broadcast = broadcastAnchor(runner, args);
  if (broadcast.outcome === "rejected") {
    recordAnchorOutcome(options.ledger, entry, {
      status: "failed",
      tx_hash: broadcast.tx_hash,
      note: broadcast.detail,
    });
    fail(`broadcast rejected: ${broadcast.detail ?? "unknown"}`);
  }
  if (broadcast.outcome === "ambiguous") {
    recordAnchorOutcome(options.ledger, entry, { status: "ambiguous", tx_hash: broadcast.tx_hash, note: broadcast.detail });
    fail(`broadcast outcome ambiguous — the tx may or may not exist on ${network.name}; entry ${entry.id} kept for 'collab-zerone resolve': ${broadcast.detail ?? ""}`, 3);
  }
  recordAnchorOutcome(options.ledger, entry, { tx_hash: broadcast.tx_hash });
  console.log(`accepted into mempool, tx ${broadcast.tx_hash}; waiting for inclusion…`);
  const lookup = await waitForTx(runner, network, broadcast.tx_hash as string, {
    timeout_ms: options.waitSeconds * 1000,
  });
  if (!lookup.found) {
    console.log(`⚠ not yet included (${lookup.detail ?? "no detail"}); entry stays "submitted" — run: collab-zerone resolve --workspace ${workspace.id} --network ${network.name}`);
    process.exit(3);
  }
  if (lookup.code !== 0) {
    recordAnchorOutcome(options.ledger, entry, {
      status: "failed",
      note: `included at height ${lookup.height} but execution failed with code ${lookup.code} (fee was still consumed)`,
    });
    fail(`tx included but failed on-chain with code ${lookup.code}`, 2);
  }
  if (lookup.memo !== memo) {
    recordAnchorOutcome(options.ledger, entry, {
      status: "ambiguous",
      note: `included at height ${lookup.height} but on-chain memo does not match the local anchor`,
    });
    fail("on-chain memo does not match the local anchor memo", 2);
  }
  recordAnchorOutcome(options.ledger, entry, {
    status: "confirmed",
    confirmed_at: new Date().toISOString(),
    confirmed_height: lookup.height,
  });
  console.log(`🟢 anchored: ${network.name} height ${lookup.height}, tx ${broadcast.tx_hash}`);
  console.log(`   memo: ${memo}`);
}

function commandResolve(options: CliOptions): void {
  if (!options.workspace) fail("resolve requires --workspace <id>");
  const { ledger, note } = loadLedgerSafe(options.ledger);
  if (note) fail(`refusing to resolve with an unreadable ledger: ${note}`);
  const reader = new JournalReader(options.db);
  let workspace: JournalWorkspace;
  let open: AnchorEntry[];
  const localMatches = new Set<string>();
  try {
    workspace = requireWorkspace(reader, options.workspace);
    open = anchorsForWorkspace(ledger, workspace.id, workspace.epoch_id, options.network)
      .filter(entry => entry.status === "submitted" || entry.status === "ambiguous");
    const journal = reader.verify(workspace.id);
    if (journal.valid) {
      for (const entry of open) {
        const prefix = reader.verify(workspace.id, entry.sequence);
        if (prefix.valid && prefix.head_consistent && prefix.hash_at_sequence === entry.head_hash) {
          localMatches.add(entry.id);
        }
      }
    }
  } finally {
    reader.close();
  }
  if (open.length === 0) {
    console.log("nothing to resolve: no submitted or ambiguous anchors for this workspace/epoch");
    return;
  }
  // A 0.2 memo can only be matched through aliases re-derived from the salt;
  // without it, refuse before any lookup rather than confirm on bytes alone.
  const { salt, note: saltNote } = saltForEntries(options.ledger, open);
  if (saltNote) fail(`refusing to resolve ${ANCHOR_MEMO_PROTOCOL} anchors: ${saltNote}`, 2);
  const runner = systemZeronedRunner(defaultZeronedBin());
  let unresolved = 0;
  for (const entry of open) {
    if (!entry.tx_hash) {
      unresolved += 1;
      console.log(`🟠 ${entry.id} (seq ${entry.sequence}, ${entry.status}) has no tx hash — cannot be resolved from chain; inspect the ledger note and re-anchor if the head moved on`);
      continue;
    }
    if (!localMatches.has(entry.id)) {
      unresolved += 1;
      console.log(`${entry.id} (seq ${entry.sequence}) local prefix is not verified; left ${entry.status}`);
      continue;
    }
    const bindingProblem = memoBindingProblem(entry, salt);
    if (bindingProblem) {
      unresolved += 1;
      console.log(`🔴 ${entry.id} (seq ${entry.sequence}) ${bindingProblem}; left ${entry.status}`);
      continue;
    }
    const network = resolveNetwork(options, entry.network);
    const lookup = lookupTx(runner, network, entry.tx_hash);
    // Upgrade on positive proof only; absence of evidence never downgrades
    // and never authorises a re-broadcast.
    if (lookup.found && lookup.code === 0 && memoMatchesEntry(lookup.memo, entry, salt)) {
      recordAnchorOutcome(options.ledger, entry, {
        status: "confirmed",
        confirmed_at: new Date().toISOString(),
        confirmed_height: lookup.height,
      });
      console.log(`🟢 ${entry.id} (seq ${entry.sequence}) confirmed at height ${lookup.height} on ${entry.network}`);
    } else if (lookup.found && lookup.code !== 0 && memoMatchesEntry(lookup.memo, entry, salt)) {
      recordAnchorOutcome(options.ledger, entry, {
        status: "failed",
        note: `included at height ${lookup.height} but execution failed with code ${lookup.code}`,
      });
      console.log(`🔴 ${entry.id} (seq ${entry.sequence}) was included but failed with code ${lookup.code}; marked failed`);
    } else if (lookup.found) {
      recordAnchorOutcome(options.ledger, entry, {
        status: "ambiguous",
        note: `included at height ${lookup.height} but the on-chain memo does not match this anchor`,
      });
      unresolved += 1;
      console.log(`🔴 ${entry.id} (seq ${entry.sequence}) tx found but memo does not match — kept ambiguous; investigate manually`);
    } else {
      unresolved += 1;
      console.log(`🟠 ${entry.id} (seq ${entry.sequence}) still not found on ${entry.network} (${lookup.detail ?? "no detail"}); left ${entry.status}`);
    }
  }
  process.exit(unresolved > 0 ? 3 : 0);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      workspace: { type: "string" },
      network: { type: "string" },
      db: { type: "string" },
      ledger: { type: "string" },
      key: { type: "string" },
      node: { type: "string" },
      "keyring-home": { type: "string" },
      gas: { type: "string" },
      "fee-uzrn": { type: "string" },
      wait: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "check-chain": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    process.exit(command ? 0 : 1);
  }
  const options: CliOptions = {
    workspace: values.workspace,
    network: values.network,
    db: values.db ?? defaultCollabDbPath(),
    ledger: values.ledger ?? defaultLedgerPath(),
    key: values.key,
    node: values.node,
    keyringHome: values["keyring-home"],
    gas: values.gas ? Number(values.gas) : DEFAULT_GAS,
    feeUzrn: values["fee-uzrn"] ? Number(values["fee-uzrn"]) : DEFAULT_FEE_UZRN,
    waitSeconds: values.wait !== undefined ? Number(values.wait) : 60,
    dryRun: values["dry-run"],
    force: values.force,
    checkChain: values["check-chain"],
    json: values.json,
  };
  if (!Number.isSafeInteger(options.gas) || options.gas < 1) fail("--gas must be a positive integer");
  if (!Number.isSafeInteger(options.feeUzrn) || options.feeUzrn < 1) fail("--fee-uzrn must be a positive integer");
  if (!Number.isFinite(options.waitSeconds) || options.waitSeconds < 0) fail("--wait must be a non-negative number of seconds");
  if (options.network && !NETWORKS[options.network]) {
    fail(`unknown network "${options.network}" (known: ${Object.keys(NETWORKS).join(", ")})`);
  }
  switch (command) {
    case "status": return commandStatus(options);
    case "verify": return commandVerify(options);
    case "anchor": return commandAnchor(options);
    case "resolve": return commandResolve(options);
    default: fail(`unknown command "${command}"\n\n${USAGE}`);
  }
}

await main();
