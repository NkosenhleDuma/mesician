import { QUALITY_REASONS, type QualityReason } from "@/lib/audio-detection/calibration/quality";

const REASON_TEXT: Record<QualityReason, string> = {
  clipped: "Too loud — lower gain or pluck softer",
  "double-pluck": "Two plucks detected — pluck once",
  "low-snr": "Too quiet compared to background",
  "short-sustain": "Note died too fast — let it ring",
  "wrong-pitch": "Wrong note — check string/fret",
  "octave-error": "Octave mismatch — check string/fret",
  "low-pitch-confidence": "Pitch unclear — mute other strings",
  impure: "Other strings ringing — mute them",
};

export function reasonText(code: string): string {
  if ((QUALITY_REASONS as readonly string[]).includes(code)) return REASON_TEXT[code as QualityReason];
  return code;
}

export function reasonTexts(codes: string[]): string {
  if (codes.length === 0) return "";
  return codes.map((code) => reasonText(code)).join(" · ");
}
