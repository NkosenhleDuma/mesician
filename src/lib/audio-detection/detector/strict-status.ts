import type { ProfileStatus } from "@/lib/audio-detection/shared/types";

export function strictStatus(input: {
  profileStatus: ProfileStatus;
  fingerprintMatches: boolean;
  session: { skipped: boolean } | null;
}): { strict: boolean; strictBlockers: string[]; unrefreshed: boolean } {
  const strictBlockers: string[] = [];
  if (input.profileStatus === "draft") strictBlockers.push("profile-draft");
  if (input.profileStatus === "incompatible" || !input.fingerprintMatches) {
    strictBlockers.push("incompatible-fingerprint");
  }
  if (!input.session) strictBlockers.push("no-session");
  return {
    strict: input.profileStatus === "ready" && input.fingerprintMatches && input.session !== null,
    strictBlockers,
    unrefreshed: input.session?.skipped === true,
  };
}
