import pkg from "../../../../package.json";
import { DEFAULT_FEATURE_CONFIG, type FeatureConfig } from "@/lib/audio-detection/shared/config";
import type { ProfileRepository } from "./repository";
import { ProfileFileSchema, type CompiledDictionary, type ProfileFileJson, type ProfileRecord } from "./schema";

const CHUNK = 32766;

const endian = new Uint16Array([0x0001]);
if (new Uint8Array(endian.buffer)[0] !== 1) {
  throw new Error("mesician-profile requires a little-endian platform");
}

function bytesOf(view: Float32Array | Int16Array | Int32Array): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function binaryOf(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
  }
  return binary;
}

/** Little-endian base64. Chunks are a multiple of 3 bytes so the pieces concatenate. */
export function typedToB64(view: Float32Array | Int16Array | Int32Array): string {
  const bytes = bytesOf(view);
  let encoded = "";
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    encoded += btoa(binaryOf(bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length))));
  }
  return encoded;
}

export function b64ToBytes(value: string): Uint8Array {
  if (value.length === 0) return new Uint8Array(0);
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function aligned(bytes: Uint8Array, width: number, label: string): ArrayBuffer {
  if (bytes.byteLength % width !== 0) {
    throw new Error(`${label} payload length ${bytes.byteLength} is not a multiple of ${width}`);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function b64ToFloat32(value: string): Float32Array {
  return new Float32Array(aligned(b64ToBytes(value), 4, "Float32"));
}

export function b64ToInt16(value: string): Int16Array {
  return new Int16Array(aligned(b64ToBytes(value), 2, "Int16"));
}

export function b64ToInt32(value: string): Int32Array {
  return new Int32Array(aligned(b64ToBytes(value), 4, "Int32"));
}

export type ExportOptions = {
  includePlucks: boolean;
  includeAudio: boolean;
  feature?: FeatureConfig;
};

function profileJson(profile: ProfileRecord): ProfileFileJson["profile"] {
  return {
    id: profile.id,
    name: profile.name,
    schemaVersion: profile.schemaVersion,
    instrumentType: profile.instrumentType,
    strings: profile.strings.map((row) => ({ ...row })),
    referenceA4Hz: profile.referenceA4Hz,
    input: { ...profile.input },
    setup: { ...profile.setup },
    inputGain: profile.inputGain,
    ...(profile.openStringCents ? { openStringCents: [...profile.openStringCents] } : {}),
    featureFingerprint: profile.featureFingerprint,
    ...(profile.dictionaryId ? { dictionaryId: profile.dictionaryId } : {}),
    status: profile.status,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    noiseFloor_b64: profile.noiseFloor ? typedToB64(profile.noiseFloor) : null,
    ...(profile.noiseRms !== undefined ? { noiseRms: profile.noiseRms } : {}),
    ...(profile.noiseFeatureFingerprint ? { noiseFeatureFingerprint: profile.noiseFeatureFingerprint } : {}),
    skippedCells: [...profile.skippedCells],
    storeAudio: profile.storeAudio,
  };
}

function dictionaryJson(dictionary: CompiledDictionary): NonNullable<ProfileFileJson["dictionary"]> {
  return {
    id: dictionary.id,
    profileId: dictionary.profileId,
    featureFingerprint: dictionary.featureFingerprint,
    builderVersion: dictionary.builderVersion,
    createdAt: dictionary.createdAt,
    F: dictionary.F,
    K: dictionary.K,
    binLo: dictionary.binLo,
    binHi: dictionary.binHi,
    columns_b64: typedToB64(dictionary.columns),
    columnNorms_b64: typedToB64(dictionary.columnNorms),
    columnMap: dictionary.columnMap.map((column) => ({ ...column })),
    positionKeys: [...dictionary.positionKeys],
    positionColumns_b64: typedToB64(dictionary.positionColumns),
    weights_b64: dictionary.weights ? typedToB64(dictionary.weights) : null,
    noiseFloor_b64: dictionary.noiseFloor ? typedToB64(dictionary.noiseFloor) : null,
    noiseRms: dictionary.noiseRms,
    noiseNorm: dictionary.noiseNorm,
    leakageThresholds_b64: typedToB64(dictionary.leakageThresholds),
    correlatedPairs: dictionary.correlatedPairs.map((pair) => [pair[0], pair[1], pair[2]] as [number, number, number]),
    missingPositions: [...dictionary.missingPositions],
    flaggedPositions: [...dictionary.flaggedPositions],
    sourcePluckIds: [...dictionary.sourcePluckIds],
  };
}

export async function exportProfile(repo: ProfileRepository, id: string, opts: ExportOptions): Promise<Blob> {
  const profile = await repo.getProfile(id);
  if (!profile) throw new Error(`Profile ${id} not found`);
  const dictionary = profile.dictionaryId ? await repo.getDictionaryById(profile.dictionaryId) : undefined;
  const file: ProfileFileJson = {
    format: "mesician-profile",
    schemaVersion: 1,
    appVersion: pkg.version,
    exportedAt: new Date().toISOString(),
    featureFingerprint: profile.featureFingerprint,
    featureConfig: opts.feature ?? DEFAULT_FEATURE_CONFIG,
    profile: profileJson(profile),
    dictionary: dictionary ? dictionaryJson(dictionary) : null,
  };
  if (opts.includePlucks) {
    const plucks = [...(await repo.listPlucks(id))].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    file.plucks = plucks.map((pluck) => ({
      id: pluck.id,
      profileId: pluck.profileId,
      string: pluck.string,
      fret: pluck.fret,
      intensity: pluck.intensity,
      accepted: pluck.accepted,
      flagged: pluck.flagged,
      flagReasons: [...pluck.flagReasons],
      quality: { ...pluck.quality },
      F: pluck.F,
      featureFingerprint: pluck.featureFingerprint,
      attackFrames_b64: typedToB64(pluck.attackFrames),
      attackCount: pluck.attackCount,
      sustainFrames_b64: typedToB64(pluck.sustainFrames),
      sustainCount: pluck.sustainCount,
      ...(pluck.sustainSpectrum ? { sustainSpectrum_b64: typedToB64(pluck.sustainSpectrum) } : {}),
      ...(pluck.sustainEnvelope ? { sustainEnvelope_b64: typedToB64(pluck.sustainEnvelope) } : {}),
      ...(pluck.audioId ? { audioId: pluck.audioId } : {}),
      ...(pluck.needsRecapture !== undefined ? { needsRecapture: pluck.needsRecapture } : {}),
      createdAt: pluck.createdAt,
    }));
  }
  if (opts.includeAudio) {
    const plucks = await repo.listPlucks(id);
    const noise = await repo.getNoiseAudio(id);
    const rows = [];
    for (const pluck of plucks) {
      if (!pluck.audioId) continue;
      const clip = await repo.getAudio(pluck.audioId);
      if (clip) rows.push(clip);
    }
    if (noise) rows.push(noise);
    rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    file.audio = rows.map((clip) => ({
      id: clip.id,
      profileId: clip.profileId,
      pluckId: clip.pluckId,
      sampleRate: clip.sampleRate,
      pcm_b64: typedToB64(clip.pcm),
      onsetIndex: clip.onsetIndex,
      sustainEndIndex: clip.sustainEndIndex,
    }));
  }
  ProfileFileSchema.parse(file);
  return new Blob([JSON.stringify(file)], { type: "application/json" });
}
