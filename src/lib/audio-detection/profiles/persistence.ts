const PERSIST_KEY = "mesician-detector-persist-asked";
const FEATURE_BINS = 1479;
const FRAME_BYTES = (4 + 24) * FEATURE_BINS * 4;
const AUDIO_BYTES = 65 * 1024;

/**
 * Asks for persistent storage once per tab. Later calls report the stored decision
 * via `navigator.storage.persisted()` and do not prompt again.
 */
export async function requestPersistentStorage(): Promise<"granted" | "denied" | "unsupported"> {
  if (typeof navigator === "undefined" || !navigator.storage?.persist) return "unsupported";
  try {
    const asked = typeof sessionStorage !== "undefined" && sessionStorage.getItem(PERSIST_KEY) === "1";
    if (asked && navigator.storage.persisted) {
      return (await navigator.storage.persisted()) ? "granted" : "denied";
    }
    const granted = await navigator.storage.persist();
    if (typeof sessionStorage !== "undefined") sessionStorage.setItem(PERSIST_KEY, "1");
    return granted ? "granted" : "denied";
  } catch {
    return "unsupported";
  }
}

export async function getStorageEstimate(): Promise<{ usage: number; quota: number } | null> {
  if (typeof navigator === "undefined" || !navigator.storage?.estimate) return null;
  try {
    const estimate = await navigator.storage.estimate();
    if (typeof estimate.usage !== "number" || typeof estimate.quota !== "number") return null;
    return { usage: estimate.usage, quota: estimate.quota };
  } catch {
    return null;
  }
}

/**
 * Rough size of a profile: about 65 KB of audio plus `(attack + sustain) * F * 4` bytes
 * of raw frames, per pluck. `F` is the default 1479-bin grid.
 */
export function estimateProfileBytes(cells: number, intensities = 3, storeAudio = true): number {
  const perPluck = FRAME_BYTES + (storeAudio ? AUDIO_BYTES : 0);
  return cells * intensities * perPluck;
}
