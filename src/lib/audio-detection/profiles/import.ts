import type { StringNumber } from "@/lib/audio-detection/shared/types";
import { b64ToFloat32, b64ToInt16, b64ToInt32 } from "./export";
import type { ProfileRepository } from "./repository";
import {
  ProfileFileSchema,
  type AudioRecord,
  type CompiledDictionary,
  type PluckRecord,
  type ProfileFileJson,
  type ProfileRecord,
} from "./schema";

const MAX_BYTES = 150 * 1024 * 1024;

export type ProfileFileSource = { size: number; text: () => Promise<string> };

export type ParsedProfileFile = {
  profile: ProfileRecord;
  dictionary: CompiledDictionary | null;
  plucks: PluckRecord[];
  audio: AudioRecord[];
  currentFingerprint: string;
};

export type ImportPreview = {
  file: ParsedProfileFile;
  idConflict: boolean;
  compatible: boolean;
  counts: { plucks: number; audio: number; K: number };
  sizeBytes: number;
};

type ProfileStringJson = ProfileFileJson["profile"]["strings"][number];

function assertStrings(strings: ProfileStringJson[]): void {
  if (strings.length !== 6) throw new Error("Profile must have 6 strings");
  const seen = new Set<number>();
  for (const row of strings) {
    if (!Number.isInteger(row.string) || row.string < 1 || row.string > 6) {
      throw new Error(`String number ${row.string} is outside 1..6`);
    }
    if (seen.has(row.string)) throw new Error(`Duplicate string number ${row.string}`);
    seen.add(row.string);
    if (row.openMidi < 20 || row.openMidi > 90) throw new Error(`openMidi ${row.openMidi} is outside 20..90`);
    if (!Number.isInteger(row.maxFret) || row.maxFret < 0 || row.maxFret > 30) {
      throw new Error(`maxFret ${row.maxFret} is outside 0..30`);
    }
  }
}

function assertFinite(values: ArrayLike<number>, label: string): void {
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) throw new Error(`${label} contain a non-finite value`);
  }
}

function assertNonNegative(values: ArrayLike<number>, label: string): void {
  for (let i = 0; i < values.length; i++) {
    if (values[i] < 0) throw new Error(`${label} must be >= 0`);
  }
}

function decodeFile(json: ProfileFileJson, currentFingerprint: string): ParsedProfileFile {
  assertStrings(json.profile.strings);
  const profile: ProfileRecord = {
    id: json.profile.id,
    name: json.profile.name,
    schemaVersion: 1,
    instrumentType: json.profile.instrumentType,
    strings: json.profile.strings.map((row) => ({
      string: row.string as StringNumber,
      openMidi: row.openMidi,
      maxFret: row.maxFret,
    })),
    referenceA4Hz: json.profile.referenceA4Hz,
    input: { ...json.profile.input },
    setup: { ...json.profile.setup },
    inputGain: json.profile.inputGain,
    ...(json.profile.openStringCents ? { openStringCents: [...json.profile.openStringCents] } : {}),
    featureFingerprint: json.profile.featureFingerprint,
    ...(json.profile.dictionaryId ? { dictionaryId: json.profile.dictionaryId } : {}),
    status: json.profile.status,
    createdAt: json.profile.createdAt,
    updatedAt: json.profile.updatedAt,
    skippedCells: [...json.profile.skippedCells],
    storeAudio: json.profile.storeAudio,
    ...(json.profile.noiseRms !== undefined ? { noiseRms: json.profile.noiseRms } : {}),
    ...(json.profile.noiseFeatureFingerprint ? { noiseFeatureFingerprint: json.profile.noiseFeatureFingerprint } : {}),
  };
  if (json.profile.noiseFloor_b64) {
    profile.noiseFloor = b64ToFloat32(json.profile.noiseFloor_b64);
    assertFinite(profile.noiseFloor, "Profile noiseFloor");
  }

  let dictionary: CompiledDictionary | null = null;
  if (json.dictionary) {
    const body = json.dictionary;
    const columns = b64ToFloat32(body.columns_b64);
    const columnNorms = b64ToFloat32(body.columnNorms_b64);
    const positionColumns = b64ToInt32(body.positionColumns_b64);
    const leakageThresholds = b64ToFloat32(body.leakageThresholds_b64);
    const weights = body.weights_b64 ? b64ToFloat32(body.weights_b64) : null;
    const noiseFloor = body.noiseFloor_b64 ? b64ToFloat32(body.noiseFloor_b64) : null;
    if (columns.length !== body.F * body.K) {
      throw new Error(`columns length ${columns.length} does not equal F*K (${body.F * body.K})`);
    }
    if (body.columnMap.length !== body.K) {
      throw new Error(`columnMap length ${body.columnMap.length} does not equal K (${body.K})`);
    }
    if (positionColumns.length !== 2 * body.positionKeys.length) {
      throw new Error(
        `positionColumns length ${positionColumns.length} does not equal 2*positionKeys (${2 * body.positionKeys.length})`,
      );
    }
    assertFinite(columns, "Dictionary columns");
    assertNonNegative(columns, "Dictionary columns");
    assertFinite(leakageThresholds, "leakageThresholds");
    assertNonNegative(leakageThresholds, "leakageThresholds");
    assertFinite(columnNorms, "columnNorms");
    if (weights) assertFinite(weights, "Dictionary weights");
    if (noiseFloor) assertFinite(noiseFloor, "Dictionary noiseFloor");
    dictionary = {
      id: body.id,
      profileId: body.profileId,
      featureFingerprint: body.featureFingerprint,
      builderVersion: 1,
      createdAt: body.createdAt,
      F: body.F,
      K: body.K,
      binLo: body.binLo,
      binHi: body.binHi,
      columns,
      columnNorms,
      columnMap: body.columnMap.map((column) => ({
        string: column.string as StringNumber,
        fret: column.fret,
        variant: column.variant,
      })),
      positionKeys: [...body.positionKeys],
      positionColumns,
      weights,
      noiseFloor,
      noiseRms: body.noiseRms,
      noiseNorm: body.noiseNorm,
      leakageThresholds,
      correlatedPairs: body.correlatedPairs.map((pair) => [pair[0], pair[1], pair[2]]),
      missingPositions: [...body.missingPositions],
      flaggedPositions: [...body.flaggedPositions],
      sourcePluckIds: [...body.sourcePluckIds],
    };
  }

  const plucks: PluckRecord[] = [];
  for (const row of json.plucks ?? []) {
    const attackFrames = b64ToFloat32(row.attackFrames_b64);
    const sustainFrames = b64ToFloat32(row.sustainFrames_b64);
    if (attackFrames.length !== row.attackCount * row.F) {
      throw new Error(`Pluck ${row.id} attackFrames length does not equal attackCount*F`);
    }
    if (sustainFrames.length !== row.sustainCount * row.F) {
      throw new Error(`Pluck ${row.id} sustainFrames length does not equal sustainCount*F`);
    }
    assertFinite(attackFrames, `Pluck ${row.id} attackFrames`);
    assertFinite(sustainFrames, `Pluck ${row.id} sustainFrames`);
    const sustainSpectrum = row.sustainSpectrum_b64 ? b64ToFloat32(row.sustainSpectrum_b64) : undefined;
    const sustainEnvelope = row.sustainEnvelope_b64 ? b64ToFloat32(row.sustainEnvelope_b64) : undefined;
    if (sustainSpectrum) {
      if (sustainSpectrum.length !== row.F) {
        throw new Error(`Pluck ${row.id} sustainSpectrum length does not equal F`);
      }
      assertFinite(sustainSpectrum, `Pluck ${row.id} sustainSpectrum`);
    }
    if (sustainEnvelope) assertFinite(sustainEnvelope, `Pluck ${row.id} sustainEnvelope`);
    plucks.push({
      id: row.id,
      profileId: row.profileId,
      string: row.string as StringNumber,
      fret: row.fret,
      intensity: row.intensity,
      accepted: row.accepted,
      flagged: row.flagged,
      flagReasons: [...row.flagReasons],
      quality: { ...row.quality },
      F: row.F,
      featureFingerprint: row.featureFingerprint,
      attackFrames,
      attackCount: row.attackCount,
      sustainFrames,
      sustainCount: row.sustainCount,
      ...(sustainSpectrum ? { sustainSpectrum } : {}),
      ...(sustainEnvelope ? { sustainEnvelope } : {}),
      ...(row.audioId ? { audioId: row.audioId } : {}),
      ...(row.needsRecapture !== undefined ? { needsRecapture: row.needsRecapture } : {}),
      createdAt: row.createdAt,
    });
  }

  const audio: AudioRecord[] = (json.audio ?? []).map((row) => ({
    id: row.id,
    profileId: row.profileId,
    pluckId: row.pluckId,
    sampleRate: 22050 as const,
    pcm: b64ToInt16(row.pcm_b64),
    onsetIndex: row.onsetIndex,
    sustainEndIndex: row.sustainEndIndex,
  }));

  return { profile, dictionary, plucks, audio, currentFingerprint };
}

export async function previewImport(
  file: ProfileFileSource,
  repo: ProfileRepository,
  currentFingerprint: string,
): Promise<ImportPreview> {
  if (file.size > MAX_BYTES) throw new Error("Profile file exceeds 150 MB");
  let text: string;
  try {
    text = await file.text();
  } catch (error) {
    throw error instanceof Error ? error : new Error("Profile file could not be read");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Profile file is not valid JSON");
  }
  if (!raw || typeof raw !== "object" || (raw as { format?: unknown }).format !== "mesician-profile") {
    throw new Error('Expected format "mesician-profile"');
  }
  if ((raw as { schemaVersion?: unknown }).schemaVersion !== 1) {
    throw new Error("Unsupported schemaVersion; expected 1");
  }
  const parsed = ProfileFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`Invalid profile file: ${issue?.message ?? "schema mismatch"}`);
  }
  const decoded = decodeFile(parsed.data, currentFingerprint);
  const existing = await repo.getProfile(decoded.profile.id);
  return {
    file: decoded,
    idConflict: existing !== undefined,
    compatible: decoded.profile.featureFingerprint === currentFingerprint,
    counts: { plucks: decoded.plucks.length, audio: decoded.audio.length, K: decoded.dictionary?.K ?? 0 },
    sizeBytes: file.size,
  };
}

function remap(file: ParsedProfileFile): ParsedProfileFile {
  const profileId = crypto.randomUUID();
  const pluckIds = new Map(file.plucks.map((pluck) => [pluck.id, crypto.randomUUID()]));
  const audioIds = new Map(file.audio.map((clip) => [clip.id, crypto.randomUUID()]));
  const dictionaryId = file.dictionary ? crypto.randomUUID() : undefined;
  return {
    currentFingerprint: file.currentFingerprint,
    profile: {
      ...file.profile,
      id: profileId,
      name: `${file.profile.name} (imported)`,
      dictionaryId,
      strings: file.profile.strings.map((row) => ({ ...row })),
      input: { ...file.profile.input },
      setup: { ...file.profile.setup },
      skippedCells: [...file.profile.skippedCells],
      noiseFloor: file.profile.noiseFloor ? new Float32Array(file.profile.noiseFloor) : undefined,
    },
    plucks: file.plucks.map((pluck) => ({
      ...pluck,
      id: pluckIds.get(pluck.id) ?? crypto.randomUUID(),
      profileId,
      audioId: pluck.audioId ? audioIds.get(pluck.audioId) : undefined,
      flagReasons: [...pluck.flagReasons],
      quality: { ...pluck.quality },
      attackFrames: new Float32Array(pluck.attackFrames),
      sustainFrames: new Float32Array(pluck.sustainFrames),
      ...(pluck.sustainSpectrum ? { sustainSpectrum: new Float32Array(pluck.sustainSpectrum) } : {}),
      ...(pluck.sustainEnvelope ? { sustainEnvelope: new Float32Array(pluck.sustainEnvelope) } : {}),
    })),
    audio: file.audio.map((clip) => ({
      ...clip,
      id: audioIds.get(clip.id) ?? crypto.randomUUID(),
      profileId,
      pluckId: clip.pluckId === "noise" ? "noise" : (pluckIds.get(clip.pluckId) ?? clip.pluckId),
      pcm: new Int16Array(clip.pcm),
    })),
    dictionary: file.dictionary
      ? {
          ...file.dictionary,
          id: dictionaryId ?? crypto.randomUUID(),
          profileId,
          columns: new Float32Array(file.dictionary.columns),
          columnNorms: new Float32Array(file.dictionary.columnNorms),
          columnMap: file.dictionary.columnMap.map((column) => ({ ...column })),
          positionKeys: [...file.dictionary.positionKeys],
          positionColumns: new Int32Array(file.dictionary.positionColumns),
          weights: file.dictionary.weights ? new Float32Array(file.dictionary.weights) : null,
          noiseFloor: file.dictionary.noiseFloor ? new Float32Array(file.dictionary.noiseFloor) : null,
          leakageThresholds: new Float32Array(file.dictionary.leakageThresholds),
          correlatedPairs: file.dictionary.correlatedPairs.map((pair) => [pair[0], pair[1], pair[2]] as [number, number, number]),
          missingPositions: [...file.dictionary.missingPositions],
          flaggedPositions: [...file.dictionary.flaggedPositions],
          sourcePluckIds: file.dictionary.sourcePluckIds.map((id) => pluckIds.get(id) ?? id),
        }
      : null,
  };
}

export async function commitImport(
  preview: ImportPreview,
  repo: ProfileRepository,
  opts: { asCopy: boolean },
): Promise<ProfileRecord> {
  if (preview.idConflict && !opts.asCopy) {
    throw new Error("Profile id already exists. Import as a copy.");
  }
  const tree = opts.asCopy ? remap(preview.file) : preview.file;
  return repo.putProfileTree(
    { profile: tree.profile, plucks: tree.plucks, audio: tree.audio, dictionary: tree.dictionary },
    preview.file.currentFingerprint,
  );
}
