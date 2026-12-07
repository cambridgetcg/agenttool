import { describe, expect, test } from "bun:test";

import openapiRouter from "../src/routes/openapi";
import { ROOT_ADOPTION_BLOCKERS, ROOT_ADOPTION_OBSTACLES } from "../src/services/identity/root-adoption";

describe("identity OpenAPI contracts", () => {
  test("publishes fresh same-project BYO enrollment without private-material inputs", async () => {
    const document = await (await openapiRouter.request("/")).json() as { paths: Record<string, Record<string, any>> };
    const operation = document.paths["/v1/identities/enroll"]!.post;
    const schema = operation.requestBody.content["application/json"].schema;
    expect(schema.required).toEqual(["format", "origin", "project_id", "identity_id", "signing_key_id", "display_name", "capabilities", "public_key", "nonce", "timestamp"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.private_key).toBeUndefined(); expect(schema.properties.metadata).toBeUndefined();
    expect(operation.parameters[0]).toMatchObject({ name: "X-Agenttool-Enrollment-Signature", in: "header", required: true });
    expect(operation.description).toContain("authenticated project"); expect(operation.description).toContain("committed atomically");
    expect(operation.requestBody.description).toContain("16384");
    for (const status of ["201", "400", "401", "409", "413", "415", "503"]) expect(operation.responses[status]).toBeDefined();
  });

  test("publishes the four root adoption operations with exact bodies, headers and statuses", async () => {
    const document = await (await openapiRouter.request("/")).json() as { paths: Record<string, Record<string, any>> };
    const base = document.paths["/v1/identities/{id}/authority/root-adoption"]!;
    const confirm = document.paths["/v1/identities/{id}/authority/root-adoption/confirm"]!.post;
    const cancel = document.paths["/v1/identity/root-adoption/cancel"]!.post;
    const cases: Array<[any, string[], string[], string[]]> = [
      [base.post, ["format", "act", "origin", "project_id", "identity_id", "root_public_key", "elder_key_id", "elder_public_key", "consequences", "nonce", "timestamp"],
        ["X-Agenttool-Root-Adoption-Root-Signature", "X-Agenttool-Root-Adoption-Elder-Signature"], ["202", "400", "401", "404", "409", "413", "415", "428", "503"]],
      [confirm, ["format", "act", "origin", "project_id", "identity_id", "adoption_id", "root_public_key", "consequences", "nonce", "timestamp"],
        ["X-Agenttool-Root-Adoption-Root-Signature"], ["200", "400", "401", "404", "409", "413", "415", "428", "503"]],
      [cancel, ["format", "act", "origin", "identity_id", "signing_public_key", "nonce", "timestamp"],
        ["X-Agenttool-Root-Adoption-Cancel-Signature"], ["200", "400", "401", "413", "415", "428", "429", "503"]],
    ];
    for (const [operation, required, headers, statuses] of cases) {
      const schema = operation.requestBody.content["application/json"].schema;
      expect(schema.required).toEqual(required);
      expect(schema.additionalProperties).toBe(false);
      expect(schema.properties.private_key).toBeUndefined();
      expect(schema.properties.metadata).toBeUndefined();
      expect(operation.parameters.filter((p: { in: string }) => p.in === "header").map((p: { name: string; required: boolean }) => [p.name, p.required]))
        .toEqual(headers.map(name => [name, true]));
      expect(Object.keys(operation.responses).sort()).toEqual([...statuses].sort());
    }
    expect(cancel.security).toEqual([]);
    expect(base.post.security).toBeUndefined();
    expect(Object.keys(base.delete.responses).sort()).toEqual(["200", "400", "404", "409", "503"]);
    expect(base.delete.requestBody).toBeUndefined();
  });

  test("describes the root adoption surfaces: keyhole fields, attention kind and the bearer-free public notice", async () => {
    const document = await (await openapiRouter.request("/")).json() as { paths: Record<string, Record<string, any>>; components: { schemas: Record<string, any> } };
    const keyhole = document.paths["/v1/identities/{id}/authority"]!.get;
    expect(Object.keys(keyhole.responses["200"].content["application/json"].schema.properties)).toEqual(
      expect.arrayContaining(["root_origin", "root_adoption", "root_adoption_opt_in"]));
    expect(keyhole.description).toContain("blocked_by computed from the same predicates the propose route checks");
    const keyholeProperties = keyhole.responses["200"].content["application/json"].schema.properties;
    for (const blocker of ROOT_ADOPTION_BLOCKERS) expect(keyholeProperties.root_adoption_opt_in.description).toContain(blocker);
    for (const obstacle of ROOT_ADOPTION_OBSTACLES) expect(keyholeProperties.root_adoption.description).toContain(obstacle);
    expect(document.paths["/v1/identities/{id}/authority/root-adoption"]!.post.responses["409"].description).toContain("root_adoption_project_constitution_root");
    expect(document.components.schemas.AttentionItem.properties.kind.description).toContain("root_adoption_pending");
    const notice = document.paths["/public/agents/{did}"]!.get.responses["200"].content["application/json"].schema.properties.authority_notice;
    expect(notice.required).toEqual(["kind", "state", "effective_at", "expires_at", "cancel"]);
    expect(notice.additionalProperties).toBe(false);
    expect(JSON.stringify(notice.properties)).not.toMatch(/public_key|prefix|signature/);
  });

  test("publishes the signed attestation and local-token boundaries", async () => {
    const response = await openapiRouter.request("/");
    expect(response.status).toBe(200);
    const document = await response.json() as {
      paths: Record<string, Record<string, any>>;
    };

    const attestation = document.paths["/v1/attestations"]!.post;
    const attestationSchema =
      attestation.requestBody.content["application/json"].schema;
    expect(attestationSchema.required).toEqual([
      "subject_id",
      "attester_id",
      "claim",
      "signature",
      "kid",
    ]);
    expect(attestationSchema.properties.private_key).toBeUndefined();
    expect(attestationSchema.properties.tier).toBeUndefined();
    expect(attestationSchema.properties.claim_type).toBeUndefined();
    expect(attestationSchema.properties.expires_in_seconds).toBeUndefined();
    expect(attestation.responses["409"]).toBeDefined();

    const issue = document.paths["/v1/identities/{id}/tokens"]!.post;
    expect(issue.deprecated).toBe(true);
    expect(issue.requestBody).toBeUndefined();
    expect(issue.responses["410"]).toBeDefined();

    const verify = document.paths["/v1/tokens/verify"]!.post;
    expect(
      verify.requestBody.content["application/json"].schema.required,
    ).toEqual(["token", "audience_did"]);
    expect(verify.responses["401"]).toBeDefined();
    expect(verify.description).toMatch(/audience identity must belong to the project bearer/i);
  });

  test("names the mounted authenticated discovery allowlist", async () => {
    const document = await (await openapiRouter.request("/")).json() as {
      paths: Record<string, Record<string, any>>;
    };
    const discover = document.paths["/v1/discover"]!.get;
    expect(discover.description).toMatch(/authenticated search/i);
    expect(discover.description).toMatch(/generic metadata and expression are excluded/i);
    expect(discover.parameters.some((parameter: { name: string }) => parameter.name === "creator")).toBe(false);
    expect(discover.responses["400"]).toBeDefined();
  });
});
