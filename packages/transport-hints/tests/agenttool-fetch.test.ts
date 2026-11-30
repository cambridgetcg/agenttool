import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  PLAN_SCHEMA,
  RECEIPT_SCHEMA,
  allowPlan,
  assertSafeLocalDirectory,
  assertValidSubject,
  canonicalJson,
  computePlanId,
  deriveHfModelPlan,
  deriveLovePlan,
  fetchPlan,
  isPublicAddress,
  renderRecipe,
  sha256Hex,
  storePathForSha256,
  validatePlan,
  verifyPlanAgainstStore,
  type FetchPlan,
  type FetchTransport,
  type HostResolver,
} from "../src/agenttool-fetch.ts";

function makeTempDir(prefix = "agenttool-fetch-test-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

describe("plan canonicalization and identity stability", () => {
  test("derives a valid agenttool-fetch-plan/0.1 from a real love-package/v1 manifest", () => {
    const manifestPath = join(
      import.meta.dir,
      "../../../apps/docs/packages/v1/@agenttool/browser/0.6.0/manifest.json",
    );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    const plan = deriveLovePlan(manifest);

    expect(plan.schema).toBe(PLAN_SCHEMA);
    expect(plan.kind).toBe("love-package");
    expect(plan.subject).toBe(
      "love:sha256:b5ab329e763c2498a3bb4e2ad37786b1b578a8f3a3e2f01f4112244ba9f1878b",
    );
    expect(plan.files).toEqual([
      {
        path: "agenttool-browser-0.6.0.tgz",
        size: 2811378,
        sha256: "b5ab329e763c2498a3bb4e2ad37786b1b578a8f3a3e2f01f4112244ba9f1878b",
      },
    ]);
    expect(plan.hints.license_declared).toBe("Apache-2.0");
    expect(plan.hints.license_status).toBe("declaration_unverified");
    expect(plan.hints.sources[0]?.urls.length).toBeGreaterThanOrEqual(2);
    validatePlan(plan);

    // Mutating unhashed hints (mirrors/license label) MUST NOT change plan_id.
    const modifiedHints: FetchPlan = {
      ...plan,
      hints: {
        ...plan.hints,
        license_declared: "MIT",
        sources: [{ path: "agenttool-browser-0.6.0.tgz", urls: ["https://mirror.example.org/b.tgz"] }],
      },
    };
    validatePlan(modifiedHints);
    expect(modifiedHints.plan_id).toBe(plan.plan_id);

    // Mutating file size MUST fail plan_id validation.
    const tampered: FetchPlan = {
      ...plan,
      files: [{ ...plan.files[0]!, size: 999 }],
    };
    expect(() => validatePlan(tampered)).toThrow(/plan_id mismatch/);
  });

  test("derives a pinned HF weights plan from hf-kingdom-model-rights/v1 and enforces format/commit guards", () => {
    const rev = "751bff37182d3f1213fa05d7196b954e230abad9";
    const sha = sha256Hex("hello-config");
    const register = {
      protocol: "hf-kingdom-model-rights/v1",
      entries: [
        {
          repo_id: "Xenova/all-MiniLM-L6-v2",
          revision: rev,
          class: "unreviewed",
          reviewer: null,
          license: { tag_at_pin: "apache-2.0" },
          hub_flags: { gated: false, private: false, disabled: false },
          files: [
            {
              path: "onnx/model_quantized.onnx",
              size: 12,
              sha256: sha,
              format: "onnx",
              external_data_check: "pending",
              upstream_url: `https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/${rev}/onnx/model_quantized.onnx`,
            },
            {
              path: "config.json",
              size: 12,
              sha256: sha,
              format: "json",
              external_data_check: "not-applicable",
            },
          ],
        },
        {
          repo_id: "bad/pickle-model",
          revision: rev,
          hub_flags: { gated: false, private: false, disabled: false },
          files: [{ path: "pytorch_model.bin", size: 100, sha256: sha, format: "pickle" }],
        },
        {
          repo_id: "bad/main-ref",
          revision: "main",
          hub_flags: { gated: false, private: false, disabled: false },
          files: [{ path: "model.safetensors", size: 100, sha256: sha, format: "safetensors" }],
        },
        {
          repo_id: "bad/pending-hash",
          revision: rev,
          hub_flags: { gated: false, private: false, disabled: false },
          files: [{ path: "model.safetensors", size: "pending", sha256: "pending", format: "safetensors" }],
        },
        {
          repo_id: "bad/gated-model",
          revision: rev,
          hub_flags: { gated: true, private: false, disabled: false },
          files: [{ path: "model.safetensors", size: 100, sha256: sha, format: "safetensors" }],
        },
      ],
    };

    const plan = deriveHfModelPlan(register, "Xenova/all-MiniLM-L6-v2");
    expect(plan.kind).toBe("hf-weights");
    expect(plan.subject).toMatch(/^hf-lock:sha256:[0-9a-f]{64}$/);
    expect(plan.files.map((f) => f.path)).toEqual(["config.json", "onnx/model_quantized.onnx"]);
    expect(plan.hints.warnings.some((w) => w.includes("external_data_check"))).toBe(true);
    expect(plan.hints.warnings.some((w) => w.includes("not human-reviewed"))).toBe(true);

    const recipe = renderRecipe(plan);
    expect(recipe).toContain(`hf download Xenova/all-MiniLM-L6-v2 --revision ${rev}`);
    expect(recipe).toContain("shasum -a 256 -c -");

    expect(() => deriveHfModelPlan(register, "bad/pickle-model")).toThrow(/pickle/i);
    expect(() => deriveHfModelPlan(register, "bad/main-ref")).toThrow(/non-40-hex/);
    expect(() => deriveHfModelPlan(register, "bad/pending-hash")).toThrow(/non-concrete/);
    expect(() => deriveHfModelPlan(register, "bad/gated-model")).toThrow(/gated, private, or disabled/);
  });

  test("rejects lone high surrogates in canonicalJson and raw URLs/magnets as subjects", () => {
    expect(() => canonicalJson({ bad: "abc\uD800" })).toThrow(/lone high surrogate/);
    expect(() => assertValidSubject("https://example.com/pkg.tgz")).toThrow(/Refusing URL, magnet URI/);
    expect(() => assertValidSubject("magnet:?xt=urn:btih:1234")).toThrow(/Refusing URL, magnet URI/);
    expect(() => assertValidSubject("btmh:1220abcd")).toThrow(/Refusing URL, magnet URI/);
  });
});

describe("network and filesystem refuse-lists", () => {
  test("isPublicAddress rejects private, loopback, link-local, metadata, multicast, and IPv4-mapped IPv6 ranges", () => {
    for (const addr of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.50.88",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "fc00::1",
      "fe80::1",
      "2001:db8::1",
    ]) {
      expect(isPublicAddress(addr)).toBe(false);
    }
    expect(isPublicAddress("1.1.1.1")).toBe(true);
    expect(isPublicAddress("140.82.121.4")).toBe(true);
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
  });

  test("assertSafeLocalDirectory refuses ~/.config, ~/Library, git worktrees, symlinks, and custom deny file prefixes", async () => {
    const tmp = makeTempDir();
    try {
      const fakeHome = join(tmp, "home");
      const okDir = join(fakeHome, "cache", "agenttool-fetch");
      const cfgDir = join(fakeHome, ".config", "agenttool-fetch");
      const libDir = join(fakeHome, "Library", "Application Support", "foo");
      const gitRepo = join(fakeHome, "some-repo");
      const insideGit = join(gitRepo, "sub", "cache");
      const linkTarget = join(fakeHome, "real-target");
      const linkDir = join(fakeHome, "symlink-dir");
      const customDenied = join(fakeHome, "private-archive");
      const denyFile = join(tmp, "deny.txt");

      mkdirSync(join(gitRepo, ".git"), { recursive: true });
      mkdirSync(linkTarget, { recursive: true });
      symlinkSync(linkTarget, linkDir);
      writeFileSync(denyFile, `# operator-local deny\n${customDenied}\n`);

      expect(await assertSafeLocalDirectory(okDir, { homeRoot: fakeHome, denyFile })).toBe(okDir);
      await expect(assertSafeLocalDirectory(cfgDir, { homeRoot: fakeHome })).rejects.toThrow(/protected directory/);
      await expect(assertSafeLocalDirectory(libDir, { homeRoot: fakeHome })).rejects.toThrow(/protected directory/);
      await expect(assertSafeLocalDirectory(insideGit, { homeRoot: fakeHome })).rejects.toThrow(/git worktree/);
      await expect(assertSafeLocalDirectory(join(linkDir, "sub"), { homeRoot: fakeHome })).rejects.toThrow(/symlink/);
      await expect(
        assertSafeLocalDirectory(join(customDenied, "sub"), { homeRoot: fakeHome, denyFile }),
      ).rejects.toThrow(/protected directory/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("verified HTTPS fetch, DNS/redirect pinning, failover, cache hit, and materialization", () => {
  test("fails over across corrupt/bad-commit/private-redirect/oversize mirrors, follows pinned HTTPS redirect, caches 0-byte second fetch, and materializes without hard links", async () => {
    const payload = Buffer.from("verified-open-weight-bytes-0123456789abcdef\n", "utf-8");
    const corrupt = Buffer.from("Xerified-open-weight-bytes-0123456789abcdef\n", "utf-8");
    const digest = sha256Hex(payload);
    const rev = "c1899de289a04d12100db370d81485cdf75e47ca";
    let hits = 0;

    const resolver: HostResolver = {
      async resolve(hostname) {
        if (hostname === "internal.evil.test") {
          return [{ address: "169.254.169.254", family: 4 }];
        }
        return [{ address: "93.184.216.34", family: 4 }];
      },
    };

    const transport: FetchTransport = {
      async get(req) {
        hits += 1;
        expect(req.headers["accept-encoding"]).toBe("identity");
        expect(req.pinned.address).toBe("93.184.216.34");
        const path = req.url.pathname;

        const makeRes = (
          status: number,
          headers: Record<string, string>,
          body: Buffer = Buffer.alloc(0),
        ) => {
          const stream = Readable.from(body.length > 0 ? [body] : []);
          return {
            status,
            headers,
            body: stream,
            destroy: () => stream.destroy(),
          };
        };

        if (path === "/corrupt") {
          return makeRes(
            200,
            { "content-type": "application/octet-stream", "content-length": String(corrupt.length) },
            corrupt,
          );
        }
        if (path === "/bad-commit") {
          return makeRes(
            200,
            {
              "content-type": "application/octet-stream",
              "x-repo-commit": "0000000000000000000000000000000000000000",
            },
            payload,
          );
        }
        if (path === "/redirect-private") {
          return makeRes(302, { location: "https://internal.evil.test/secret" });
        }
        if (path === "/oversize") {
          return makeRes(
            200,
            { "content-type": "application/octet-stream" },
            Buffer.concat([payload, Buffer.from("EXTRA")]),
          );
        }
        if (path === "/redirect-good") {
          return makeRes(302, {
            location: "https://cdn.huggingface.co/final-good",
            "x-repo-commit": rev,
            "x-linked-etag": `"${digest}"`,
          });
        }
        if (path === "/final-good") {
          return makeRes(
            200,
            { "content-type": "application/octet-stream", "content-length": String(payload.length) },
            payload,
          );
        }
        return makeRes(404, {});
      },
    };

    const base = "https://huggingface.co";
    const tmp = makeTempDir();

    try {
      const home = join(tmp, "fetch-home");
      const outDir = join(tmp, "materialized");
      const files = [{ path: "weights/model.safetensors", size: payload.length, sha256: digest }];
      const subject = `hf-lock:sha256:${sha256Hex(canonicalJson({ repo_id: "demo/m", revision: rev, files }))}`;
      const plan: FetchPlan = {
        schema: PLAN_SCHEMA,
        plan_id: computePlanId({ schema: PLAN_SCHEMA, subject, kind: "hf-weights", files }),
        subject,
        kind: "hf-weights",
        files,
        hints: {
          label: "demo/m@pinned",
          license_declared: "apache-2.0",
          license_status: "declaration_unverified",
          hf: { repo_id: "demo/m", revision: rev },
          sources: [
            {
              path: "weights/model.safetensors",
              urls: [
                `${base}/corrupt`,
                `${base}/bad-commit`,
                `${base}/redirect-private`,
                `${base}/oversize`,
                `${base}/redirect-good`,
              ],
              format: "safetensors",
            },
          ],
          warnings: [],
        },
      };

      // Unpinned subject MUST be refused before any network request.
      await expect(
        fetchPlan(home, plan, { resolver, transport, homeRoot: tmp }),
      ).rejects.toThrow(/not pinned/);
      expect(hits).toBe(0);

      // Pin via allowPlan, then fetch with failover + pinned HTTPS redirect + materialization.
      await allowPlan(home, plan, { homeRoot: tmp });
      const r1 = await fetchPlan(home, plan, {
        outDir,
        resolver,
        transport,
        homeRoot: tmp,
      });

      expect(r1.schema).toBe(RECEIPT_SCHEMA);
      expect(r1.local_only).toBe(true);
      expect(r1.total_bytes_downloaded).toBe(payload.length);
      const f1 = r1.files[0]!;
      expect(f1.cached).toBe(false);
      expect(f1.source_used).toBe(`${base}/redirect-good`);
      expect(f1.attempts.map((a) => a.outcome)).toEqual([
        "sha256_mismatch",
        "header_mismatch",
        "transport_error",
        "size_mismatch",
        "ok",
      ]);
      expect(f1.attempts[2]?.detail).toContain("Refusing non-public resolved address");
      expect(f1.materialized_path).toBe(join(outDir, "weights/model.safetensors"));

      // Store entry is mode 0444 and materialized copy is NOT a hard link (distinct inode).
      const storeSt = statSync(storePathForSha256(home, digest));
      const matSt = statSync(f1.materialized_path!);
      expect(storeSt.mode & 0o777).toBe(0o444);
      expect(matSt.ino).not.toBe(storeSt.ino);
      expect(readFileSync(f1.materialized_path!).equals(payload)).toBe(true);

      // Offline verify passes.
      const verifyRes = await verifyPlanAgainstStore(home, plan);
      expect(verifyRes.ok).toBe(true);

      // Second fetch hits cache and makes 0 network requests / downloads 0 bytes.
      const hitsBeforeSecond = hits;
      const r2 = await fetchPlan(home, plan, {
        resolver,
        transport,
        homeRoot: tmp,
      });
      expect(hits).toBe(hitsBeforeSecond);
      expect(r2.total_bytes_downloaded).toBe(0);
      expect(r2.total_network_requests).toBe(0);
      expect(r2.files[0]!.cached).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
