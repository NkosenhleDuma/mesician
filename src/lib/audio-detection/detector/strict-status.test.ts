import { describe, expect, it } from "vitest";
import { strictStatus } from "./strict-status";

describe("strictStatus", () => {
  it("is strict for a ready profile that has a session, including a skipped one", () => {
    expect(strictStatus({ profileStatus: "ready", fingerprintMatches: true, session: { skipped: false } })).toEqual({
      strict: true,
      strictBlockers: [],
      unrefreshed: false,
    });
    expect(strictStatus({ profileStatus: "ready", fingerprintMatches: true, session: { skipped: true } })).toEqual({
      strict: true,
      strictBlockers: [],
      unrefreshed: true,
    });
  });

  it("lists draft, fingerprint, and missing-session blockers together", () => {
    expect(strictStatus({ profileStatus: "draft", fingerprintMatches: false, session: null })).toEqual({
      strict: false,
      strictBlockers: ["profile-draft", "incompatible-fingerprint", "no-session"],
      unrefreshed: false,
    });
    expect(strictStatus({ profileStatus: "incompatible", fingerprintMatches: true, session: { skipped: false } })).toMatchObject({
      strict: false,
      strictBlockers: ["incompatible-fingerprint"],
    });
  });
});
