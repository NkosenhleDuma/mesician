import { afterEach, describe, expect, it, vi } from "vitest";
import { isNnlsPlaygroundEnabled } from "./flags";

describe("isNnlsPlaygroundEnabled", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns true only for \"1\"", () => {
    vi.stubEnv("NEXT_PUBLIC_ENABLE_NNLS_PLAYGROUND", "1");
    expect(isNnlsPlaygroundEnabled()).toBe(true);
  });

  it("returns false when the variable is unset", () => {
    vi.stubEnv("NEXT_PUBLIC_ENABLE_NNLS_PLAYGROUND", undefined);
    expect(isNnlsPlaygroundEnabled()).toBe(false);
  });

  it("returns false for any other string", () => {
    vi.stubEnv("NEXT_PUBLIC_ENABLE_NNLS_PLAYGROUND", "true");
    expect(isNnlsPlaygroundEnabled()).toBe(false);
  });
});
