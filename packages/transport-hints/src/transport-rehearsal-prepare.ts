#!/usr/bin/env bun

/**
 * Pure-offline staging generator for the transport-hints/v1 P5 dummy-file
 * rehearsal and withdrawal drill.
 *
 * Generates ONLY deterministic pattern files (never real estate files):
 *   1. th-16k-46000.bin     (46,000 bytes, 16 KiB pieces, 3 pieces, short last)
 *   2. th-1m-5-pieces.bin   (4,494,304 bytes, explicit 1 MiB pieces, 5 pieces, short last)
 *
 * Builds their single-file-hybrid/1 .torrent files pointing at a GitHub
 * prerelease asset URL on the target repository, plus a rehearsal-only index
 * file (`rehearsal-index.json`) that is never committed to apps/docs/ or any
 * production index.
 *
 * Zero dependencies beyond repo modules and node: built-ins. Never opens a
 * network connection.
 *
 * Usage:
 *   bun --no-env-file bin/transport-rehearsal-prepare.ts stage \
 *     --repo cambridgetcg/agenttool --release-tag transport-rehearsal-1 --out <new-dir>
 *   bun --no-env-file bin/transport-rehearsal-prepare.ts withdraw-index \
 *     --in <rehearsal-index.json> --out <rehearsal-index-withdrawn.json> [--withdrawn-at <ISO>]
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  PROFILE,
  PROTOCOL,
  buildTorrentFromBytes,
  canonicalJson,
  sha256Hex,
} from "./build-transport-hints.ts";
import { REHEARSAL_RELEASE_TAG_PATTERN } from "./check-withdrawn.ts";
import { VECTOR_PLAN, patternBytes, vectorName, type VectorPlan } from "./transport-hints-vectors.ts";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const REHEARSAL_VECTOR_SEEDS = ["th-16k-46000", "th-1m-5-pieces"] as const;

export interface RehearsalArtifactRecord {
  readonly seed: string;
  readonly filename: string;
  readonly torrent_filename: string;
  readonly size: number;
  readonly piece_length: number;
  readonly explicit_piece_length: boolean;
  readonly sha256: string;
  readonly pieces_root: string;
  readonly btih: string;
  readonly btmh: string;
  readonly torrent_sha256: string;
  readonly web_seed_url: string;
  readonly torrent_asset_url: string;
}

export interface RehearsalManifest {
  readonly protocol: typeof PROTOCOL;
  readonly profile: typeof PROFILE;
  readonly rehearsal_only: true;
  readonly not_for_production_index: true;
  readonly repo: string;
  readonly release_tag: string;
  readonly generated_at: string;
  readonly artifacts: readonly RehearsalArtifactRecord[];
}

export interface RehearsalIndexEntry {
  readonly filename: string;
  readonly sha256: string;
  readonly size: number;
  readonly status: "active" | "withdrawn";
  readonly web_seed_url: string;
  readonly torrent_asset_url: string;
  readonly btih: string;
  readonly btmh: string;
  readonly withdrawn_at: string | null;
}

export interface RehearsalIndexDocument {
  readonly protocol: typeof PROTOCOL;
  readonly document_type: "rehearsal-index";
  readonly rehearsal_only: true;
  readonly not_for_production_index: true;
  readonly repo: string;
  readonly release_tag: string;
  readonly status: "active" | "withdrawn";
  readonly updated_at: string;
  readonly withdrawal_note: string | null;
  readonly entries: readonly RehearsalIndexEntry[];
}

export function selectRehearsalPlans(): readonly VectorPlan[] {
  return REHEARSAL_VECTOR_SEEDS.map((seed) => {
    const plan = VECTOR_PLAN.find((candidate) => candidate.seed === seed);
    if (!plan) {
      throw new Error(`missing rehearsal vector seed in VECTOR_PLAN: ${seed}`);
    }
    return plan;
  });
}

export function validateRehearsalTarget(repo: string, releaseTag: string): void {
  if (!REPO_RE.test(repo)) {
    throw new Error(`invalid repository slug: ${repo}`);
  }
  if (!REHEARSAL_RELEASE_TAG_PATTERN.test(releaseTag)) {
    throw new Error(
      `invalid rehearsal release tag "${releaseTag}" (must match ${REHEARSAL_RELEASE_TAG_PATTERN.source})`,
    );
  }
}

export interface StageRehearsalResult {
  readonly manifest: RehearsalManifest;
  readonly index: RehearsalIndexDocument;
  readonly outDir: string;
}

export async function stageRehearsalArtifacts(options: {
  readonly repo: string;
  readonly releaseTag: string;
  readonly outDir: string;
  readonly now?: () => Date;
}): Promise<StageRehearsalResult> {
  validateRehearsalTarget(options.repo, options.releaseTag);
  const generatedAt = (options.now ?? (() => new Date()))().toISOString();

  await mkdir(options.outDir, { recursive: false, mode: 0o755 });
  const payloadsDir = join(options.outDir, "payloads");
  const torrentsDir = join(options.outDir, "torrents");
  await mkdir(payloadsDir, { recursive: false, mode: 0o755 });
  await mkdir(torrentsDir, { recursive: false, mode: 0o755 });

  const artifacts: RehearsalArtifactRecord[] = [];
  const indexEntries: RehearsalIndexEntry[] = [];

  for (const plan of selectRehearsalPlans()) {
    const filename = vectorName(plan);
    const torrentFilename = `${filename}.torrent`;
    const bytes = patternBytes(plan.seed, plan.size);
    const digest = sha256Hex(bytes);
    const baseDownload = `https://github.com/${options.repo}/releases/download/${options.releaseTag}`;
    const webSeedUrl = `${baseDownload}/${filename}`;
    const torrentAssetUrl = `${baseDownload}/${torrentFilename}`;

    const build = buildTorrentFromBytes(
      {
        name: filename,
        size: plan.size,
        sha256: digest,
        urlList: [webSeedUrl],
        ...(plan.explicitPieceLength === undefined
          ? {}
          : { testVectorPieceLength: plan.explicitPieceLength }),
      },
      bytes,
    );

    await writeFile(join(payloadsDir, filename), bytes, { flag: "wx", mode: 0o644 });
    await writeFile(join(torrentsDir, torrentFilename), build.torrent, { flag: "wx", mode: 0o644 });

    artifacts.push({
      seed: plan.seed,
      filename,
      torrent_filename: torrentFilename,
      size: plan.size,
      piece_length: build.pieceLength,
      explicit_piece_length: plan.explicitPieceLength !== undefined,
      sha256: build.sha256,
      pieces_root: build.piecesRoot,
      btih: build.btih,
      btmh: build.btmh,
      torrent_sha256: build.torrentSha256,
      web_seed_url: webSeedUrl,
      torrent_asset_url: torrentAssetUrl,
    });

    indexEntries.push({
      filename,
      sha256: build.sha256,
      size: plan.size,
      status: "active",
      web_seed_url: webSeedUrl,
      torrent_asset_url: torrentAssetUrl,
      btih: build.btih,
      btmh: build.btmh,
      withdrawn_at: null,
    });
  }

  const manifest: RehearsalManifest = {
    protocol: PROTOCOL,
    profile: PROFILE,
    rehearsal_only: true,
    not_for_production_index: true,
    repo: options.repo,
    release_tag: options.releaseTag,
    generated_at: generatedAt,
    artifacts,
  };

  const index: RehearsalIndexDocument = {
    protocol: PROTOCOL,
    document_type: "rehearsal-index",
    rehearsal_only: true,
    not_for_production_index: true,
    repo: options.repo,
    release_tag: options.releaseTag,
    status: "active",
    updated_at: generatedAt,
    withdrawal_note: null,
    entries: indexEntries,
  };

  await writeFile(join(options.outDir, "rehearsal-manifest.json"), canonicalJson(manifest), {
    flag: "wx",
    mode: 0o644,
  });
  await writeFile(join(options.outDir, "rehearsal-index.json"), canonicalJson(index), {
    flag: "wx",
    mode: 0o644,
  });

  return { manifest, index, outDir: options.outDir };
}

export function markRehearsalIndexWithdrawn(
  index: RehearsalIndexDocument,
  withdrawnAt: string,
): RehearsalIndexDocument {
  if (!Number.isFinite(Date.parse(withdrawnAt))) {
    throw new Error(`invalid withdrawn_at timestamp: ${withdrawnAt}`);
  }
  return {
    ...index,
    status: "withdrawn",
    updated_at: new Date(Date.parse(withdrawnAt)).toISOString(),
    withdrawal_note:
      "Rehearsal pointers and release assets removed during P5 withdrawal drill. Prior irreversible identifiers remain in logs/history and are not described as erased.",
    entries: index.entries.map((entry) => ({
      ...entry,
      status: "withdrawn",
      withdrawn_at: new Date(Date.parse(withdrawnAt)).toISOString(),
    })),
  };
}

async function main(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (subcommand === "stage") {
    const parsed = parseArgs({
      args: [...rest],
      options: {
        repo: { type: "string" },
        "release-tag": { type: "string" },
        out: { type: "string" },
      },
    });
    if (!parsed.values.repo || !parsed.values["release-tag"] || !parsed.values.out) {
      console.error("usage: bin/transport-rehearsal-prepare.ts stage --repo <owner/repo> --release-tag <tag> --out <new-dir>");
      return 2;
    }
    const result = await stageRehearsalArtifacts({
      repo: parsed.values.repo,
      releaseTag: parsed.values["release-tag"],
      outDir: parsed.values.out,
    });
    process.stdout.write(`${JSON.stringify({ ok: true, outDir: result.outDir, artifacts: result.manifest.artifacts.length }, null, 2)}\n`);
    return 0;
  }

  if (subcommand === "withdraw-index") {
    const parsed = parseArgs({
      args: [...rest],
      options: {
        in: { type: "string" },
        out: { type: "string" },
        "withdrawn-at": { type: "string" },
      },
    });
    if (!parsed.values.in || !parsed.values.out) {
      console.error("usage: bin/transport-rehearsal-prepare.ts withdraw-index --in <in.json> --out <out.json> [--withdrawn-at <ISO>]");
      return 2;
    }
    const raw = JSON.parse(await readFile(parsed.values.in, "utf8")) as RehearsalIndexDocument;
    if (raw.document_type !== "rehearsal-index" || raw.rehearsal_only !== true) {
      throw new Error("input is not a rehearsal-index document");
    }
    const withdrawn = markRehearsalIndexWithdrawn(
      raw,
      parsed.values["withdrawn-at"] ?? new Date().toISOString(),
    );
    await writeFile(parsed.values.out, canonicalJson(withdrawn), { mode: 0o644 });
    process.stdout.write(`${JSON.stringify({ ok: true, status: withdrawn.status, entries: withdrawn.entries.length }, null, 2)}\n`);
    return 0;
  }

  console.error("usage: bin/transport-rehearsal-prepare.ts <stage|withdraw-index> [options]");
  return 2;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`transport-rehearsal-prepare: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    },
  );
}
