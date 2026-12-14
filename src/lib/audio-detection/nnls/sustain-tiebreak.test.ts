import { describe, expect, it } from "vitest";
import { applySustainTieBreak, type SustainChoice } from "./sustain-tiebreak";

function choice(patch: Partial<SustainChoice> & Pick<SustainChoice, "p">): SustainChoice {
  return {
    margin: 0.02,
    refitDelta: 0,
    state: "ambiguous",
    alternatives: [],
    reason: "string-ambiguous",
    alive: true,
    ...patch,
  };
}

describe("sustain tie-break", () => {
  it("prefers the higher sustain share on a low-flux ambiguous string", () => {
    const chosen = [choice({ p: 0, alternatives: [1] })];
    applySustainTieBreak(chosen, true, [1, 1], [0.1, 0.8]);
    expect(chosen[0]).toMatchObject({
      p: 1,
      scoreAnchor: 0,
      state: "candidate",
      reason: "sustain-tiebreak",
      margin: 0.02,
      alternatives: [],
    });
  });

  it("leaves a clear margin, a fresh attack, and a rejected fret alone", () => {
    const clear = [choice({ p: 0, state: "candidate", reason: undefined, alternatives: [1], margin: 0.4 })];
    applySustainTieBreak(clear, true, [1, 1], [0.1, 0.9]);
    expect(clear[0]?.p).toBe(0);

    const attack = [choice({ p: 0, alternatives: [1] })];
    applySustainTieBreak(attack, false, [1, 1], [0.1, 0.9]);
    expect(attack[0]?.p).toBe(0);

    const rejected = [choice({ p: 0, alternatives: [1] })];
    applySustainTieBreak(rejected, true, [1, 0], [0.1, 0.9]);
    expect(rejected[0]?.p).toBe(0);
    expect(rejected[0]?.reason).toBe("string-ambiguous");
  });
});
