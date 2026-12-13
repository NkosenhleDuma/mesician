import type { ChannelSelect } from "./pcm-stream-capture";

export type AudioInputInfo = {
  deviceId: string;
  label: string;
  groupId: string;
};

export type RememberedInput = {
  deviceId: string;
  label: string;
  channel: ChannelSelect;
};

const STORAGE_KEY = "mesician_nnls_input_v1";

export async function listAudioInputs(): Promise<AudioInputInfo[]> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  const inputs: AudioInputInfo[] = [];
  for (const device of devices) {
    if (device.kind !== "audioinput") continue;
    inputs.push({ deviceId: device.deviceId, label: device.label, groupId: device.groupId });
  }
  return inputs;
}

export function subscribeDeviceChanges(cb: () => void): () => void {
  const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  if (!media) return () => {};
  media.addEventListener("devicechange", cb);
  return () => media.removeEventListener("devicechange", cb);
}

export function rememberInput(info: RememberedInput): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(info));
}

export function getRememberedInput(): RememberedInput | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RememberedInput>;
    if (!parsed || typeof parsed.deviceId !== "string") return null;
    if (parsed.channel !== 0 && parsed.channel !== 1 && parsed.channel !== "mix") return null;
    return {
      deviceId: parsed.deviceId,
      label: typeof parsed.label === "string" ? parsed.label : "",
      channel: parsed.channel,
    };
  } catch {
    return null;
  }
}

/** Match the saved device id, then an exact label. Otherwise the caller must ask again. */
export function resolveRememberedInput(list: AudioInputInfo[]): AudioInputInfo | null {
  const remembered = getRememberedInput();
  if (!remembered) return null;
  const byId = list.find((device) => device.deviceId === remembered.deviceId);
  if (byId) return byId;
  if (remembered.label === "") return null;
  return list.find((device) => device.label === remembered.label) ?? null;
}
