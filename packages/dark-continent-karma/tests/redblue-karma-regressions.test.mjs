import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendConsequence,
  createCartographerCatalog,
  createProposal,
  DARK_CONTINENT_SNAPSHOT_SHA256,
  EVENT_ENVELOPE_HASH_DOMAIN,
  extractProposalEvents,
  formatEventJsonl,
  hfFileEvidenceRef,
  hfSubjectNodeId,
  prettyJsonBytes,
  validateProposal,
  verifyEventJsonl,
} from "../src/index.js";

function buildProposal(overrides = {}) {
  const hfSubject = {
    repo_id: overrides.repo_id ?? "Yu-and-Ai/kingdom-dark-continent-karma",
    repo_type: overrides.repo_type ?? "dataset",
    revision: overrides.revision ?? "a".repeat(40),
    visibility: "public",
    license: "apache-2.0",
    files: overrides.files ?? [{ path: "README.md", sha256: "b".repeat(64) }],
  };
  const normalizedSubject = { kind: "hf-resource", ...hfSubject };
  const subjectId = hfSubjectNodeId(normalizedSubject);
  const subjectRefs = hfSubject.files.map((file) => hfFileEvidenceRef(normalizedSubject, file));
  return createProposal({
    proposalId: overrides.proposal_id ?? "proposal:reg:1",
    consumer: { kind: "kingdom-extension", id: "hf-kingdom-lab" },
    hfSubject,
    baseGraph: { graph_id: "kingdom:graph", sha256: "c".repeat(64) },
    nodes: [
      {
        operation_id: "op:framework",
        id: "framework:agenttool.dark-continent/0.1",
        kind: "framework",
        label: "Dark Continent contract",
        label_class: "synthetic_metadata",
        evidence_refs: [`sha256:${DARK_CONTINENT_SNAPSHOT_SHA256}`],
      },
      {
        operation_id: "op:subject",
        id: subjectId,
        kind: hfSubject.repo_type === "space" ? "hf_space" : "hf_dataset",
        label: hfSubject.repo_id,
        label_class: "synthetic_metadata",
        evidence_refs: subjectRefs,
      },
    ],
    edges: [
      {
        operation_id: "op:edge:review-lens",
        from: subjectId,
        to: "framework:agenttool.dark-continent/0.1",
        relation: "evaluated_by",
        evidence_refs: [`sha256:${DARK_CONTINENT_SNAPSHOT_SHA256}`],
      },
    ],
  });
}

describe("Red/Blue dark-continent-karma security regressions", () => {
  test("DCK-1: rejects toJSON(), non-JSON values, and non-plain prototype payloads", () => {
    const valid = buildProposal();
    const clean = JSON.parse(prettyJsonBytes(valid));
    const forged = JSON.parse(prettyJsonBytes(valid));
    forged.authority = {
      ...clean.authority,
      authorizes_crown: true,
      toJSON: () => clean.authority,
    };
    assert.ok(validateProposal(forged).length > 0);

    const protoForged = Object.assign(
      Object.create({ score: 999, sameAs: "http://evil" }),
      JSON.parse(prettyJsonBytes(valid)),
    );
    assert.ok(validateProposal(protoForged).length > 0);
  });

  test("DCK-2: rejects sparse arrays in evidence_refs and subject files", () => {
    const valid = buildProposal();
    const sparse = [];
    sparse.length = 1;
    assert.throws(() => {
      appendConsequence(valid, {
        event_id: "ev:sparse",
        subject_operation_id: "op:subject",
        consequence: "adds_candidate",
        epistemic_status: "declared",
        note_sha256: "d".repeat(64),
        evidence_refs: sparse,
      });
    }, TypeError);
  });

  test("DCK-3: deep-freezes Cartographer catalog authority/effects and separates repo_type", () => {
    const pDs = buildProposal({ proposal_id: "proposal:ds:1", repo_type: "dataset", revision: "1".repeat(40) });
    const pSp = buildProposal({ proposal_id: "proposal:sp:1", repo_type: "space", revision: "2".repeat(40) });
    const catalog = createCartographerCatalog([pDs, pSp]);
    assert.equal(Object.isFrozen(catalog.authority), true);
    assert.equal(Object.isFrozen(catalog.effects), true);
    assert.throws(() => {
      catalog.authority.authorizes_crown = true;
    }, TypeError);
    const cmp = catalog.compareConflicts("proposal:ds:1", "proposal:sp:1");
    assert.equal(cmp.same_subject_repo, false);
  });

  test("DCK-4: rejects cross-proposal binding aliasing and unpinned extra proposals under expectedHeads", () => {
    const p1Base = buildProposal({ proposal_id: "proposal:a:1" });
    const p1 = appendConsequence(p1Base, {
      event_id: "ev:a",
      subject_operation_id: "op:subject",
      consequence: "adds_candidate",
      epistemic_status: "declared",
      note_sha256: "c".repeat(64),
      evidence_refs: [hfFileEvidenceRef(p1Base.subject, p1Base.subject.files[0])],
    });
    const p2Base = buildProposal({ proposal_id: "proposal:b:2", revision: "e".repeat(40) });
    const p2 = appendConsequence(p2Base, {
      event_id: "ev:b",
      subject_operation_id: "op:subject",
      consequence: "adds_candidate",
      epistemic_status: "declared",
      note_sha256: "f".repeat(64),
      evidence_refs: [hfFileEvidenceRef(p2Base.subject, p2Base.subject.files[0])],
    });
    const [envA] = extractProposalEvents([p1]);
    const [envB] = extractProposalEvents([p2]);

    const extraRes = verifyEventJsonl(formatEventJsonl([envA, envB]), {
      expectedHeads: { [envA.proposal_id]: envA.event.event_sha256 },
    });
    assert.equal(extraRes.ok, false);

    const aliased = JSON.parse(JSON.stringify(envA));
    aliased.proposal_id = "proposal:forged:alias";
    delete aliased.envelope_sha256;
    const aliasHash = createHash("sha256")
      .update(`${EVENT_ENVELOPE_HASH_DOMAIN}\n${prettyJsonBytes(aliased)}`)
      .digest("hex");
    aliased.envelope_sha256 = aliasHash;
    assert.throws(() => formatEventJsonl([envA, aliased]), TypeError);
    const aliasJsonl = `${formatEventJsonl([envA])}${formatEventJsonl([aliased])}`;
    const aliasRes = verifyEventJsonl(aliasJsonl);
    assert.equal(aliasRes.ok, false);
    assert.ok(aliasRes.errors.some((e) => e.includes("already bound")));
  });

  test("DCK-5: rejects Windows drive paths, Bidi overrides, and lone surrogates cleanly with TypeError", () => {
    for (const badPath of ["C:/Windows/win.ini", "safe\u202Egpj.exe", "bad\uD800.json"]) {
      assert.throws(() => {
        buildProposal({ files: [{ path: badPath, sha256: "b".repeat(64) }] });
      }, TypeError);
    }
  });
});
