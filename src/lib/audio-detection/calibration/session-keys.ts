export const LAST_PROFILE_KEY = "mesician_nnls_profile_v1";
export const SESSION_KEY = "mesician_nnls_session_v1";
export const CHIME_KEY = "mesician_nnls_chime_v1";

export type SessionPointer = { profileId: string; sessionId: string };

function storage(): Storage | null {
  return typeof localStorage === "undefined" ? null : localStorage;
}

export function readLastProfileId(): string | null {
  const value = storage()?.getItem(LAST_PROFILE_KEY);
  return value && value.length > 0 ? value : null;
}

export function writeLastProfileId(id: string): void {
  storage()?.setItem(LAST_PROFILE_KEY, id);
}

export function readSessionPointer(): SessionPointer | null {
  const raw = storage()?.getItem(SESSION_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SessionPointer>;
    if (!parsed || typeof parsed.profileId !== "string" || typeof parsed.sessionId !== "string") return null;
    return { profileId: parsed.profileId, sessionId: parsed.sessionId };
  } catch {
    return null;
  }
}

export function writeSessionPointer(pointer: SessionPointer): void {
  storage()?.setItem(SESSION_KEY, JSON.stringify(pointer));
}

export function readChimeEnabled(): boolean {
  const value = storage()?.getItem(CHIME_KEY);
  if (value === null || value === undefined) return true;
  return value !== "0";
}

export function writeChimeEnabled(enabled: boolean): void {
  storage()?.setItem(CHIME_KEY, enabled ? "1" : "0");
}
