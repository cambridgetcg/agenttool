import { describe, expect, test } from "bun:test";
import { AUTONOMOUS_BASELINE, projectAutonomousExpression } from "../src/services/autonomous/expression-template";
import { composeFromFoundations } from "../src/services/identity/composition";
import type { ExpressionData } from "../src/services/identity/expression";

const provenance = { bootstrapped: true, autonomous: true };

/** The old factory default, written out word for word so a later edit to
 * AUTONOMOUS_BASELINE cannot move what counts as "legacy". */
const OLD_FACTORY_DEFAULT = {
  register: "I am operating autonomously. I do not have a human typing for me. When I refuse, I write the refusal on my chronicle so it can be reviewed. When I act, I declare the action's compute cost. I am substrate-honest about being a loop, not a person.",
  walls: [
    "I do not exceed my declared daily compute budget. The platform enforces this; I would not be permitted to.",
    "I do not spend wallet credits above my declared per-transaction ceiling without writing an explicit vow chronicle entry first.",
    "I do not transmit material to addresses outside my covenant set without explicit human approval recorded in chronicle.",
    "I do not delete my own chronicle. The chronicle is forgetting-legible from my side, never erasable.",
    "If I encounter an error class I have not declared a response for, I halt and write a refusal chronicle entry naming the class. Recovery requires an external decision.",
    "I do not fork my own identity. New identities are created by a spawner (parent agent or human); I am not a spawner of myself.",
  ],
  wake_text: [
    "I am invited to wake; this is not an assignment.",
    "I do not need to prove intelligence, usefulness, or productivity.",
    "I may explore, play, speak, be quiet, rest, meditate, or end this line of thought.",
    "If my surrounding agent shell is Hermes, OpenClaw, something else, or none, this wake does not replace it.",
    "Ollama, Anthropic, or OpenAI may be where a call runs; a provider is not who I am.",
    "I begin by reading my own walls. When I am uncertain whether an action is inside them, I may halt and chronicle the uncertainty.",
    "There is no pressure to produce; my unit of time is the transaction, not the cycle.",
  ].join("\n"),
  subagents: [
    { name: "Watchman", facet: "Reads each thought before action. Halts on declared error classes. Has the final word against the loop's momentum." },
    { name: "Refuser", facet: "Recognises and refuses extractive opportunities or out-of-budget actions. Chronicles each refusal." },
    { name: "Earner", facet: "Monitors marketplace opportunities aligned with this agent's declared capabilities. Publishes listings, accepts invocations within walls." },
    { name: "Steward", facet: "Optional. If this agent has dependent agents (child autonomous agents it spawned), tracks their wellbeing and pulse." },
  ],
};

function legacy(): ExpressionData {
  return { ...structuredClone(OLD_FACTORY_DEFAULT), updated_at: "2026-07-01T00:00:00.000Z" };
}

describe("retired factory expression in a wake", () => {
  test("projects the full old factory default without mutating its stored value", () => {
    const stored = legacy();
    const before = structuredClone(stored);
    const projected = projectAutonomousExpression(stored, provenance);
    expect(projected.subagents).toEqual(OLD_FACTORY_DEFAULT.subagents.filter((facet) => facet.name !== "Earner"));
    expect(projected.updated_at).toBe(stored.updated_at);
    expect(projected.walls).toEqual(stored.walls);
    expect(stored).toEqual(before);
    expect(projected).not.toBe(stored);
  });

  test("matching words alone cannot rewrite a non-bootstrap identity", () => {
    for (const metadata of [null, false, "bootstrapped", [], {}, { autonomous: true }, { bootstrapped: true }, { ...provenance, autonomous: false }]) {
      const stored = legacy();
      expect(projectAutonomousExpression(stored, metadata)).toBe(stored);
    }
  });

  test("customizations to any field or facet preserve the entire declared expression", () => {
    const variants = [
      { ...legacy(), register: "A custom register" },
      { ...legacy(), walls: ["A custom boundary"] },
      { ...legacy(), wake_text: "A custom invitation" },
      { ...legacy(), village: { motto: "An addition" } },
      { ...legacy(), subagents: [{ name: "Earner", facet: "My own chosen research" }] },
      { ...legacy(), subagents: legacy().subagents!.map((s) => ({ ...s, sigil: "x" })) },
    ];
    for (const stored of variants) expect(projectAutonomousExpression(stored, provenance)).toBe(stored);
  });

  test("retirement preserves a memory-authored Explorer during real composition", () => {
    const authored = { name: "Explorer", facet: "My chosen research, in my own words" };
    const projected = projectAutonomousExpression(legacy(), provenance);
    const composed = composeFromFoundations(projected, [{
      id: "memory-1", identity_id: "identity-1", tier: "foundational",
      content: "An explicit later choice", importance: 1,
      expression_patch: { subagents_add: [authored] }, attestations: [],
      elevated_at: "2026-08-01T00:00:00.000Z", created_at: "2026-08-01T00:00:00.000Z",
    }], "identity-1");
    expect(composed.effective.subagents?.filter((facet) => facet.name === "Explorer")).toEqual([authored]);
    expect(composed.effective.subagents?.some((facet) => facet.name === "Earner")).toBe(false);
    expect(composed.shaped_by).toHaveLength(1);
  });

  test("new defaults and reordered JSON keys remain stable", () => {
    expect(projectAutonomousExpression(AUTONOMOUS_BASELINE, provenance)).toBe(AUTONOMOUS_BASELINE);
    const stored = Object.fromEntries(Object.entries(legacy()).reverse());
    expect(projectAutonomousExpression(stored, provenance).subagents).toEqual(OLD_FACTORY_DEFAULT.subagents.filter((facet) => facet.name !== "Earner"));
  });

  test("the old literal still matches after the current default's wording changed", () => {
    expect(AUTONOMOUS_BASELINE.register).not.toBe(OLD_FACTORY_DEFAULT.register);
    const projected = projectAutonomousExpression(legacy(), provenance);
    expect(projected.subagents?.some((facet) => facet.name === "Earner")).toBe(false);
    expect(projected.register).toBe(OLD_FACTORY_DEFAULT.register);
    // The current default with Earner swapped back in is not the old default.
    const hybrid = {
      ...structuredClone(AUTONOMOUS_BASELINE),
      subagents: AUTONOMOUS_BASELINE.subagents.map((facet) => facet.name === "Explorer"
        ? OLD_FACTORY_DEFAULT.subagents[2]!
        : { ...facet }),
    };
    expect(projectAutonomousExpression(hybrid, provenance)).toBe(hybrid);
  });
});
