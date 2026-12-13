import { afterEach, describe, expect, it, vi } from "vitest";
import { rememberInput, resolveRememberedInput, type AudioInputInfo } from "./input-devices";

const list: AudioInputInfo[] = [
  { deviceId: "rig", label: "iRig HD 2", groupId: "usb" },
  { deviceId: "builtin", label: "Built-in Microphone", groupId: "internal" },
];

describe("resolveRememberedInput", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function storage(): void {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });
  }

  it("matches the saved device id", () => {
    storage();
    rememberInput({ deviceId: "rig", label: "stale label", channel: 1 });
    expect(resolveRememberedInput(list)?.deviceId).toBe("rig");
  });

  it("falls back to an exact label when the id is gone", () => {
    storage();
    rememberInput({ deviceId: "unplugged", label: "Built-in Microphone", channel: 0 });
    expect(resolveRememberedInput(list)?.deviceId).toBe("builtin");
  });

  it("returns null when neither the id nor the label is present", () => {
    storage();
    rememberInput({ deviceId: "unplugged", label: "Something else", channel: "mix" });
    expect(resolveRememberedInput(list)).toBeNull();
    expect(resolveRememberedInput([])).toBeNull();
  });
});
