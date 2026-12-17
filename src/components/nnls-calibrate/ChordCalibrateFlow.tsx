"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { parseChordBundle, serialiseChordBundle, serialiseRuntimeSample } from "@/lib/audio-detection/calibration/chord-bundle";
import { catalogueFor, displayFrets, guitarDictionaryReady } from "@/lib/audio-detection/calibration/chord-catalogue";
import { gateReport, parseRuntimeSample, profileSavePolicy } from "@/lib/audio-detection/calibration/chord-gates";
import { optimiseChordRun, type ScoredTrial } from "@/lib/audio-detection/calibration/chord-optimise";
import { SEARCH_BUDGETS, SEARCH_REGISTRY_VERSION, searchKey, settingsDiff, type SearchBudgetName } from "@/lib/audio-detection/calibration/chord-search";
import {
  assessTake,
  canEnterPhase,
  confirmedTake,
  exercisesForPhase,
  labelForTake,
  pendingExercises,
  phaseComplete,
  resolveQuality,
  samePcmAsOtherPass,
  suggestedPhase,
  takeSplit,
  toAnalysisPcm,
  type ChordPhase,
} from "@/lib/audio-detection/calibration/chord-session";
import { aggregateChordScores, EVALUATION_SPEC } from "@/lib/audio-detection/debug/chord-metrics";
import { int16ToFloat } from "@/lib/audio-detection/calibration/pcm";
import type { ChordRepository } from "@/lib/audio-detection/profiles/chord-repository";
import { createChordRepository } from "@/lib/audio-detection/profiles/chord-repository";
import {
  readSelectedDetectorId,
  writeDetectorForGuitar,
  writeSelectedDetectorId,
  type DetectorProfileView,
} from "@/lib/audio-detection/profiles/detector-profiles";
import type { ProfileRepository } from "@/lib/audio-detection/profiles/repository";
import type {
  ChordDatasetRecord,
  ChordExercise,
  ChordGateReport,
  ChordRunRecord,
  ChordSplit,
  ChordTakeRecord,
  ProfileRecord,
} from "@/lib/audio-detection/profiles/schema";
import type { DetectorConfig } from "@/lib/audio-detection/shared/config";
import { featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import type { MeterReading } from "@/lib/audio-detection/capture/pcm-stream-capture";
import type { NnlsWorkerClient } from "@/lib/audio-detection/worker/nnls-worker-client";
import { ChordChart } from "./ChordChart";
import { LevelMeter } from "./LevelMeter";
import { TakeWaveform } from "./TakeWaveform";
import { ghostButtonClass, primaryButtonClass } from "./ui";

const PHASES: ChordPhase[] = ["catalogue", "pass1", "pass2", "heldout", "review", "search", "results"];
const CAPTURE_SEC = 15;

export function ChordCalibrateFlow({
  profile,
  repo,
  client,
  audioRunning,
  meter,
  gain,
  onStartAudio,
  onExit,
}: {
  profile: ProfileRecord;
  repo: ProfileRepository;
  client: NnlsWorkerClient | null;
  audioRunning: boolean;
  meter: MeterReading | null;
  gain: number;
  onStartAudio: () => void;
  onExit: () => void;
}) {
  const chords = useMemo(() => createChordRepository(), []);
  const pauseRef = useRef(false);
  const [dataset, setDataset] = useState<ChordDatasetRecord | null>(null);
  const [takes, setTakes] = useState<ChordTakeRecord[]>([]);
  const [phase, setPhase] = useState<ChordPhase>("catalogue");
  const [detectors, setDetectors] = useState<DetectorProfileView[]>([]);
  const [detectorId, setDetectorId] = useState("");
  const [budget, setBudget] = useState<SearchBudgetName>("standard");
  const [seed, setSeed] = useState(1);
  const [run, setRun] = useState<ChordRunRecord | null>(null);
  const [report, setReport] = useState<ChordGateReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordedMs, setRecordedMs] = useState(0);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [pending, setPending] = useState<{ pcm: Int16Array; flags: string[]; auto: "confirmed" | "rejected"; onsetSample: number; stableStartMs: number; stableEndMs: number } | null>(null);
  const [comparison, setComparison] = useState<string | null>(null);
  const stoppingRef = useRef(false);
  const finishRecordingRef = useRef<() => Promise<void>>(async () => undefined);

  useEffect(() => {
    if (!recording) return;
    const started = performance.now();
    setRecordedMs(0);
    const id = window.setInterval(() => setRecordedMs(performance.now() - started), 100);
    return () => window.clearInterval(id);
  }, [recording]);

  useEffect(() => {
    if (!recording || !client) return;
    return client.on("recordingLimit", () => {
      void finishRecordingRef.current();
    });
  }, [recording, client]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const built = catalogueFor(profile.strings);
      const existing = await chords.latestDataset(profile.id, profile.featureFingerprint);
      const now = new Date().toISOString();
      const next =
        existing ??
        ({
          id: crypto.randomUUID(),
          revision: 1,
          guitarProfileId: profile.id,
          dictionaryId: profile.dictionaryId ?? "",
          dictionaryFingerprint: profile.featureFingerprint,
          exercises: built.exercises,
          omitted: built.omitted,
          takeIds: [],
          schemaVersion: 1,
          status: "recording",
          createdAt: now,
          updatedAt: now,
        } satisfies ChordDatasetRecord);
      if (!existing) await chords.saveDataset(next);
      const storedTakes = await chords.listTakes(next.id);
      const storedRun = await chords.latestRun(next.id);
      const listed = await repo.listDetectorProfiles();
      if (!alive) return;
      setDataset(next);
      setTakes(storedTakes);
      setRun(storedRun ?? null);
      setReport(storedRun?.validation ?? null);
      setDetectors(listed);
      const selected = readSelectedDetectorId(window.localStorage);
      setDetectorId(listed.some((row) => row.id === selected) ? selected : (listed[0]?.id ?? ""));
      setPhase(suggestedPhase(next.exercises, storedTakes, storedRun));
    })().catch((err: unknown) => {
      if (alive) setError(err instanceof Error ? err.message : String(err));
    });
    return () => {
      alive = false;
    };
  }, [chords, profile.dictionaryId, profile.featureFingerprint, profile.id, profile.strings, repo]);

  if (!guitarDictionaryReady(profile)) {
    return (
      <div className="space-y-3">
        <h1 className="text-xl font-medium text-white">Chord calibration</h1>
        <p className="text-sm text-zinc-300">This guitar needs a ready dictionary before chord calibration can start.</p>
        <button type="button" className={ghostButtonClass} onClick={onExit}>
          Back to single-note calibration
        </button>
      </div>
    );
  }

  const refresh = async (nextDataset: ChordDatasetRecord) => {
    setDataset(nextDataset);
    setTakes(await chords.listTakes(nextDataset.id));
  };

  const includeShape = async (id: string) => {
    if (!dataset) return;
    const included = dataset.exercises.filter((exercise) => exercise.id.endsWith("-clamped")).map((exercise) => exercise.id.replace(/-clamped$/, ""));
    const built = catalogueFor(profile.strings, [...included, id]);
    const next = { ...dataset, exercises: built.exercises, omitted: built.omitted, revision: dataset.revision + 1, updatedAt: new Date().toISOString() };
    await chords.saveDataset(next);
    setDataset(next);
  };

  const currentPass = phase === "pass1" ? 1 : phase === "pass2" ? 2 : null;
  const queue = phase === "pass1" || phase === "pass2" || phase === "heldout" ? pendingExercises(phase, dataset?.exercises ?? [], takes) : [];
  const current = queue[0];

  const beginRecording = () => {
    if (!client || !audioRunning) return;
    setPending(null);
    setError(null);
    client.startRecording(CAPTURE_SEC);
    setRecording(true);
  };

  const finishRecording = async () => {
    if (!client || stoppingRef.current) return;
    stoppingRef.current = true;
    setRecording(false);
    try {
      const result = await client.stopRecording();
      const pcm = toAnalysisPcm(result.pcm, result.sampleRate);
      const attacks = current?.attacksExpected ?? 1;
      const assessment = assessTake(pcm, 22050, attacks);
      const captured = pcm.length > 0;
      setPending({
        pcm,
        flags: assessment.flags,
        auto: captured ? assessment.quality : "rejected",
        onsetSample: assessment.onsetSample,
        stableStartMs: captured ? Math.round((assessment.stableStartSample / 22050) * 1000) : 0,
        stableEndMs: captured ? Math.round((assessment.stableEndSample / 22050) * 1000) : 0,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      stoppingRef.current = false;
    }
  };
  finishRecordingRef.current = finishRecording;

  const savePending = async (choice: "accept" | "suspect") => {
    if (!dataset || !current || !pending) return;
    try {
    const quality = resolveQuality(pending.auto, choice);
    if (quality === "rejected") {
      setError("This take failed the recording checks.");
      return;
    }
    const hash = await pcmDigest(pending.pcm);
    if (samePcmAsOtherPass(takes, current.id, hash, currentPass)) {
      setError("Pass 2 needs a new performance. This audio matches the other pass.");
      return;
    }
    const stableStartSample = clampSample((pending.stableStartMs / 1000) * 22050, pending.pcm.length);
    const stableEndSample = clampSample((pending.stableEndMs / 1000) * 22050, pending.pcm.length);
    if (stableEndSample <= stableStartSample) {
      setError("The stable interval is empty.");
      return;
    }
    const take: ChordTakeRecord = {
      id: crypto.randomUUID(),
      datasetId: dataset.id,
      exerciseId: current.id,
      role: current.role,
      pass: currentPass,
      split: takeSplit(current.role, currentPass),
      pcmId: crypto.randomUUID(),
      pcmHash: hash,
      sampleRate: 22050,
      expectedPositions: current.positions,
      expectedSilentStrings: current.silentStrings,
      kind: current.kind,
      attacksExpected: current.attacksExpected,
      ...(current.relativeEvents ? { relativeEvents: current.relativeEvents } : {}),
      onsetSample: pending.onsetSample,
      stableStartSample,
      stableEndSample,
      quality,
      qualityFlags: pending.flags,
      capture: "microphone",
      createdAt: new Date().toISOString(),
    };
    const next = await chords.saveTake(dataset, take, { id: take.pcmId, datasetId: dataset.id, sampleRate: 22050, pcm: pending.pcm });
    setPending(null);
    await refresh(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const retireRun = async (reason: string) => {
    if (!run) return;
    const { validation: _validation, finalistSettings: _finalistSettings, finalistTrialId: _finalistTrialId, ...rest } = run;
    const cleared: ChordRunRecord = {
      ...rest,
      status: "frozen",
      finalistFrozen: false,
      completedTrialIds: [],
      updatedAt: new Date().toISOString(),
    };
    await chords.saveRun(cleared);
    setRun(cleared);
    setReport(null);
    setProgress(null);
    setError(reason);
  };

  const retake = async (exercise: ChordExercise, pass: 1 | 2 | null) => {
    if (!dataset || busy) return;
    try {
      const doomed = takes.filter((take) => take.exerciseId === exercise.id && take.pass === pass);
      for (const take of doomed) await chords.deleteTake(take.id);
      setPending(null);
      if (run && (run.validation || run.status === "paused" || run.finalistFrozen || run.completedTrialIds.length > 0)) {
        await retireRun("Replaced take. The previous search no longer applies.");
      }
      await refresh((await chords.getDataset(dataset.id)) ?? dataset);
      setPhase(pass === 2 ? "pass2" : exercise.role === "optimisation" ? "pass1" : "heldout");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const startSearch = async () => {
    if (!dataset || !client) return;
    const detector = detectors.find((row) => row.id === detectorId);
    if (!detector) {
      setError("Choose a detector profile.");
      return;
    }
    setBusy(true);
    setError(null);
    pauseRef.current = false;
    try {
      await prepareEngine(client, repo, profile, detector.settings);
      const evaluation = structuredClone(EVALUATION_SPEC);
      const existing = run && run.status === "paused" && run.seed === seed && run.budget === SEARCH_BUDGETS[budget] && run.sourceDetectorId === detector.id ? run : null;
      const runId = existing?.id ?? crypto.randomUUID();
      const prior = existing ? ((await chords.listTrials(runId)) as ScoredTrial[]) : [];
      const now = new Date().toISOString();
      const record: ChordRunRecord = existing
        ? { ...existing, status: "running", updatedAt: now }
        : {
            id: runId,
            datasetId: dataset.id,
            datasetRevision: dataset.revision,
            guitarProfileId: profile.id,
            dictionaryFingerprint: profile.featureFingerprint,
            sourceDetectorId: detector.id,
            sourceDetectorRevision: detector.revision,
            seed,
            registryVersion: SEARCH_REGISTRY_VERSION,
            budget: SEARCH_BUDGETS[budget],
            baselineSettings: detector.settings,
            evaluation,
            status: "running",
            finalistFrozen: false,
            completedTrialIds: [],
            createdAt: now,
            updatedAt: now,
          };
      await chords.saveRun(record);
      setRun(record);
      const dev: Array<{ id: string; split: ChordSplit; pcm: Float32Array; label: ReturnType<typeof labelForTake> }> = [];
      const hold = {
        pass2: [] as typeof dev,
        unseen: [] as typeof dev,
        regression: [] as typeof dev,
      };
      const confirmed = takes.filter((take) => take.quality === "confirmed");
      const loadClip = async (take: ChordTakeRecord) => {
        const audio = await chords.getAudio(take.pcmId);
        if (!audio) throw new Error(`Missing audio for ${take.exerciseId}`);
        return { id: take.id, split: take.split, pcm: int16ToFloat(audio.pcm), label: labelForTake(take, profile.strings, detector.settings.feature) };
      };
      const evidence = confirmed.length > 0 && confirmed.every((take) => take.capture === "microphone") ? "real" : "unverified";
      const result = await optimiseChordRun({
        runId,
        baseline: detector.settings,
        budget: record.budget,
        seed,
        spec: record.evaluation,
        evidence,
        settingsCompatible: true,
        runtimeSamples: [],
        prior,
        shouldPause: () => pauseRef.current,
        loadDevelopment: async () => {
          for (const take of confirmed.filter((row) => row.split === "development")) dev.push(await loadClip(take));
          return dev.map((clip) => ({ split: clip.split }));
        },
        loadHoldout: async () => {
          for (const take of confirmed.filter((row) => row.split === "repeat_validation")) hold.pass2.push(await loadClip(take));
          for (const take of confirmed.filter((row) => row.split === "unseen_validation")) hold.unseen.push(await loadClip(take));
          for (const take of confirmed.filter((row) => row.split === "regression")) hold.regression.push(await loadClip(take));
          return {
            pass2: hold.pass2.map((clip) => ({ split: clip.split })),
            unseen: hold.unseen.map((clip) => ({ split: clip.split })),
            regression: hold.regression.map((clip) => ({ split: clip.split })),
          };
        },
        scoreDevelopment: async (settings) => aggregateChordScores((await scoreClips(client, dev, settings, "development", false, record.evaluation)).map((row) => row.score)),
        scoreHoldout: async (settings, split) => {
          const clips = split === "repeat_validation" ? hold.pass2 : split === "unseen_validation" ? hold.unseen : hold.regression;
          return aggregateChordScores((await scoreClips(client, clips, settings, "validation", true, record.evaluation)).map((row) => row.score));
        },
        onTrial: async (trial) => {
          await chords.saveTrial({ ...trial, runId });
          setProgress({ done: trial.index + 1, total: record.budget });
        },
      });
      const saved: ChordRunRecord = {
        ...record,
        status: result.paused ? "paused" : result.report ? "validated" : "frozen",
        finalistFrozen: Boolean(result.finalist) && !result.paused,
        ...(result.finalist ? { finalistSettings: result.finalist.settings, finalistTrialId: result.finalist.id } : {}),
        completedTrialIds: result.trials.map((trial) => trial.id),
        ...(result.report ? { validation: result.report } : {}),
        updatedAt: new Date().toISOString(),
      };
      await chords.saveRun(saved);
      setRun(saved);
      setReport(saved.validation ?? null);
      setPhase(saved.validation ? "results" : "search");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const measureRuntime = async (label: "desktop" | "low-power") => {
    if (!client || !run?.finalistSettings || !run.validation || !dataset) return;
    setBusy(true);
    setError(null);
    try {
      const detector = detectors.find((row) => row.id === detectorId);
      await prepareEngine(client, repo, profile, detector?.settings ?? run.baselineSettings);
      const clips = [];
      for (const take of takes.filter((row) => row.quality === "confirmed" && row.split === "repeat_validation")) {
        const audio = await chords.getAudio(take.pcmId);
        if (!audio) continue;
        clips.push({ id: take.id, split: take.split, pcm: int16ToFloat(audio.pcm), label: labelForTake(take, profile.strings, run.baselineSettings.feature) });
      }
      if (clips.length === 0) throw new Error("Pass 2 recordings are required before a runtime sample.");
      const scored = aggregateChordScores((await scoreClips(client, clips, run.finalistSettings, "validation", true, run.evaluation)).map((row) => row.score));
      const sample = { label, userAgent: navigator.userAgent, p95Ms: scored.p95Ms, acquisitionMs: scored.acquisitionMs, at: new Date().toISOString() };
      const next = gateReport({
        spec: run.evaluation,
        evidence: run.validation.evidence,
        settingsCompatible: true,
        pass2: run.validation.pass2,
        unseen: run.validation.unseen,
        regression: run.validation.regression,
        runtimeSamples: [...run.validation.runtimeSamples.filter((row) => row.label !== label), sample],
      });
      const saved = { ...run, validation: next, updatedAt: new Date().toISOString() };
      await chords.saveRun(saved);
      setRun(saved);
      setReport(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const importSample = async (file: File) => {
    if (!run?.validation) return;
    const sample = parseRuntimeSample(await file.text());
    const next = gateReport({
      spec: run.evaluation,
      evidence: run.validation.evidence,
      settingsCompatible: true,
      pass2: run.validation.pass2,
      unseen: run.validation.unseen,
      regression: run.validation.regression,
      runtimeSamples: [...run.validation.runtimeSamples.filter((row) => row.label !== sample.label), sample],
    });
    const saved = { ...run, validation: next, updatedAt: new Date().toISOString() };
    await chords.saveRun(saved);
    setRun(saved);
    setReport(next);
  };

  const saveProfile = async (activate: boolean) => {
    if (!run?.finalistSettings || !report || !dataset) return;
    const detector = detectors.find((row) => row.id === run.sourceDetectorId);
    const policy = profileSavePolicy(report);
    if (activate && !policy.activate) return;
    if (!activate && !policy.save) return;
    try {
    const created = await repo.createDetectorProfile({
      name: `${detector?.name ?? "Detector"} chord`,
      settings: run.finalistSettings,
      ...(detector?.builtin ? { basedOnPreset: detector.id } : detector?.basedOnPreset ? { basedOnPreset: detector.basedOnPreset } : {}),
      optimisation: {
        parentDetectorId: run.sourceDetectorId,
        parentDetectorRevision: run.sourceDetectorRevision,
        guitarProfileId: profile.id,
        dictionaryFingerprint: profile.featureFingerprint,
        runId: run.id,
        datasetId: dataset.id,
        datasetRevision: dataset.revision,
        baselineSnapshot: run.baselineSettings,
        validationStatus: report.status,
        reportId: run.id,
        evidence: report.evidence,
      },
    });
    if (activate) {
      writeSelectedDetectorId(window.localStorage, created.id);
      writeDetectorForGuitar(window.localStorage, profile.id, created.id);
    }
    setError(activate ? `Activated ${created.name}.` : `Saved ${created.name} without selecting it.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const compareFrozen = async () => {
    if (!client || !run?.finalistSettings) return;
    const take = takes.find((row) => row.split === "development" && row.quality === "confirmed");
    const audio = take ? await chords.getAudio(take.pcmId) : undefined;
    if (!audio) {
      setError("A development take is required for the comparison.");
      return;
    }
    setBusy(true);
    try {
      await prepareEngine(client, repo, profile, run.baselineSettings);
      const pcm = int16ToFloat(audio.pcm);
      const first = await client.analyzeOffline(pcm.slice(), 22050, { configOverride: run.baselineSettings, traceKey: "cmpA" });
      const second = await client.analyzeOffline(pcm.slice(), 22050, { configOverride: run.finalistSettings, traceKey: "cmpB" });
      setComparison(`Baseline ${first.frames} frames, ${first.events.length} events. Finalist ${second.frames} frames, ${second.events.length} events.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const exportBundle = async () => {
    if (!dataset) return;
    const audio = [];
    for (const take of takes) {
      const row = await chords.getAudio(take.pcmId);
      if (row) audio.push(row);
    }
    download(`chord-${dataset.id}.json`, serialiseChordBundle(dataset, takes, audio));
  };

  const importBundle = async (file: File) => {
    try {
      const bundle = parseChordBundle(await file.text());
      if (bundle.dataset.guitarProfileId !== profile.id) {
        setError("This recording bundle belongs to another guitar.");
        return;
      }
      await chords.saveDataset(bundle.dataset);
      for (let index = 0; index < bundle.takes.length; index++) {
        const take = bundle.takes[index]!;
        const audio = bundle.audio.find((row) => row.id === take.pcmId);
        if (!audio) continue;
        await chords.saveTake(bundle.dataset, take, audio);
      }
      const stored = (await chords.getDataset(bundle.dataset.id)) ?? bundle.dataset;
      const storedTakes = await chords.listTakes(stored.id);
      const storedRun = await chords.latestRun(stored.id);
      const stale = storedRun && (storedRun.validation || storedRun.status === "paused" || storedRun.finalistFrozen || storedRun.completedTrialIds.length > 0);
      setDataset(stored);
      setTakes(storedTakes);
      if (stale && storedRun) {
        const { validation: _validation, finalistSettings: _finalistSettings, finalistTrialId: _finalistTrialId, ...rest } = storedRun;
        const cleared: ChordRunRecord = { ...rest, status: "frozen", finalistFrozen: false, completedTrialIds: [], updatedAt: new Date().toISOString() };
        await chords.saveRun(cleared);
        setRun(cleared);
        setReport(null);
        setPhase(suggestedPhase(stored.exercises, storedTakes, null));
        setError("Imported recordings. The previous search no longer applies.");
      } else {
        setRun(storedRun ?? null);
        setReport(storedRun?.validation ?? null);
        setPhase(suggestedPhase(stored.exercises, storedTakes, storedRun));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const policy = report ? profileSavePolicy(report) : null;
  const unchanged = run?.finalistSettings ? searchKey(run.finalistSettings) === searchKey(run.baselineSettings) : false;
  const diff = run?.finalistSettings ? settingsDiff(run.baselineSettings, run.finalistSettings) : [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-medium text-white">Chord calibration</h1>
        <button type="button" className={ghostButtonClass} onClick={onExit}>
          Back
        </button>
      </div>
      <p className="text-sm text-zinc-400">
        Pass 1 searches. Pass 2, unseen shapes, and the single-note set stay locked until a finalist is frozen. Save and activate waits for a passed report.
      </p>
      {dataset ? (
        <div className="flex flex-wrap gap-2">
          {PHASES.map((item) => (
            <button
              key={item}
              type="button"
              className={item === phase ? primaryButtonClass : ghostButtonClass}
              disabled={!canEnterPhase(item, dataset.exercises, takes) && item !== "results"}
              onClick={() => setPhase(item)}
            >
              {item}
            </button>
          ))}
        </div>
      ) : (
        <p className="text-sm text-zinc-400">Loading chord dataset…</p>
      )}
      {error ? <p className="text-sm text-amber-200">{error}</p> : null}

      {dataset && phase === "catalogue" ? (
        <section className="space-y-3">
          <p className="text-sm text-zinc-300">
            {dataset.exercises.filter((exercise) => exercise.role === "optimisation").length} optimisation shapes,{" "}
            {dataset.exercises.filter((exercise) => exercise.role === "unseen").length} unseen,{" "}
            {dataset.exercises.filter((exercise) => exercise.role === "regression").length} regression. Each optimisation shape is recorded twice.
          </p>
          <ul className="space-y-2">
            {dataset.exercises.map((exercise) => (
              <li key={exercise.id} className="rounded-lg border border-zinc-800 p-3">
                <p className="text-sm text-white">
                  {exercise.name} · {exercise.role} · {exercise.direction}
                </p>
                <FretCells exercise={exercise} />
                <div className="mt-2 flex flex-wrap gap-2">
                  {(exercise.role === "optimisation" ? ([1, 2] as const) : ([null] as const)).map((pass) => {
                    const saved = takes.some((take) => take.exerciseId === exercise.id && take.pass === pass);
                    return (
                      <button
                        key={pass ?? "holdout"}
                        type="button"
                        className={ghostButtonClass}
                        disabled={!saved || busy}
                        onClick={() => void retake(exercise, pass)}
                      >
                        {pass == null ? "Retake" : `Retake pass ${pass}`}
                      </button>
                    );
                  })}
                </div>
              </li>
            ))}
          </ul>
          {dataset.omitted.length > 0 ? (
            <div className="space-y-2">
              <h2 className="text-sm font-medium text-zinc-200">Above this guitar&apos;s fretboard</h2>
              {dataset.omitted.map((shape) => (
                <div key={shape.id} className="flex flex-wrap items-center gap-2 text-sm text-zinc-300">
                  <span>
                    {shape.name}: {shape.reason}
                  </span>
                  <button type="button" className={ghostButtonClass} onClick={() => void includeShape(shape.id)}>
                    Use clamped shape
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          <button type="button" className={primaryButtonClass} onClick={() => setPhase("pass1")}>
            Start pass 1
          </button>
        </section>
      ) : null}

      {dataset && current ? (
        <section className="space-y-3 rounded-lg border border-zinc-800 p-3">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
            <ChordChart frets={displayFrets(current)} label={current.name} />
            <div className="min-w-0 flex-1 space-y-3">
              <p className="text-sm text-zinc-300">
                {queue.length} remaining · {current.name} · {current.direction} strum · {current.attacksExpected === 2 ? "play it twice" : "strum when ready, then hold"}
              </p>
              {phase === "pass1" || phase === "pass2" || phase === "heldout" ? (
                <PassShapes exercises={exercisesForPhase(dataset.exercises, phase)} takes={takes} pass={currentPass} currentId={current.id} />
              ) : null}
              {audioRunning ? <LevelMeter meter={meter} gain={gain} /> : null}
              {recording ? <p className="text-sm text-amber-200">Recording · {(recordedMs / 1000).toFixed(1)} / {CAPTURE_SEC} s</p> : null}
              {audioRunning ? (
                recording ? (
                  <button type="button" className={primaryButtonClass} onClick={() => void finishRecording()}>
                    Stop and keep
                  </button>
                ) : (
                  <button type="button" className={primaryButtonClass} disabled={!client} onClick={beginRecording}>
                    Record
                  </button>
                )
              ) : (
                <button type="button" className={primaryButtonClass} onClick={onStartAudio}>
                  Start audio
                </button>
              )}
            </div>
          </div>
          {pending && pending.pcm.length === 0 ? (
            <div className="space-y-2">
              <p className="text-sm text-amber-200">Nothing was captured. Record again.</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={primaryButtonClass} disabled>
                  Accept
                </button>
                <button type="button" className={ghostButtonClass} onClick={() => setPending(null)}>
                  Discard
                </button>
              </div>
            </div>
          ) : null}
          {pending && pending.pcm.length > 0 ? (
            <div className="space-y-2 text-sm text-zinc-200">
              <TakeWaveform pcm={pending.pcm} onsetSample={pending.onsetSample} stableStartMs={pending.stableStartMs} stableEndMs={pending.stableEndMs} />
              <p>
                Checks: {pending.auto}
                {pending.flags.length > 0 ? ` (${pending.flags.join(", ")})` : ""}
              </p>
              <label className="block">
                Stable start ms
                <input
                  className="ml-2 rounded bg-zinc-900 px-2 py-1"
                  type="number"
                  value={pending.stableStartMs}
                  onChange={(event) => {
                    const next = keepWholeMs(event.target.value, pending.stableStartMs);
                    if (next === pending.stableStartMs) {
                      event.currentTarget.value = String(pending.stableStartMs);
                      return;
                    }
                    setPending({ ...pending, stableStartMs: next });
                  }}
                />
              </label>
              <label className="block">
                Stable end ms
                <input
                  className="ml-2 rounded bg-zinc-900 px-2 py-1"
                  type="number"
                  value={pending.stableEndMs}
                  onChange={(event) => {
                    const next = keepWholeMs(event.target.value, pending.stableEndMs);
                    if (next === pending.stableEndMs) {
                      event.currentTarget.value = String(pending.stableEndMs);
                      return;
                    }
                    setPending({ ...pending, stableEndMs: next });
                  }}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={primaryButtonClass} disabled={pending.auto === "rejected"} onClick={() => void savePending("accept")}>
                  Accept
                </button>
                <button type="button" className={ghostButtonClass} disabled={pending.auto === "rejected"} onClick={() => void savePending("suspect")}>
                  Mark suspect
                </button>
                <button type="button" className={ghostButtonClass} onClick={() => setPending(null)}>
                  Discard
                </button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {dataset && (phase === "pass1" || phase === "pass2" || phase === "heldout") && queue.length === 0 ? (
        <p className="text-sm text-emerald-300">This pass has a confirmed take for every exercise.</p>
      ) : null}

      {dataset && phase === "review" ? (
        <section className="space-y-3">
          <SplitCounts takes={takes} />
          <DetectorPick detectors={detectors} detectorId={detectorId} budget={budget} seed={seed} onDetector={setDetectorId} onBudget={setBudget} onSeed={setSeed} />
          <div className="flex flex-wrap gap-2">
            <button type="button" className={primaryButtonClass} disabled={!phaseComplete("heldout", dataset.exercises, takes) || busy} onClick={() => void startSearch()}>
              {busy ? "Searching…" : run?.status === "paused" ? "Resume search" : "Search pass 1"}
            </button>
            <button type="button" className={ghostButtonClass} onClick={() => void exportBundle()}>
              Download recordings
            </button>
            <label className={ghostButtonClass}>
              Import recordings
              <input
                className="sr-only"
                type="file"
                accept="application/json"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void importBundle(file);
                }}
              />
            </label>
          </div>
        </section>
      ) : null}

      {phase === "search" ? (
        <section className="space-y-3">
          <DetectorPick detectors={detectors} detectorId={detectorId} budget={budget} seed={seed} onDetector={setDetectorId} onBudget={setBudget} onSeed={setSeed} />
          {progress ? (
            <p className="text-sm text-zinc-300">
              Trial {progress.done} / {progress.total}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={primaryButtonClass} disabled={busy || !dataset || !phaseComplete("heldout", dataset.exercises, takes)} onClick={() => void startSearch()}>
              {busy ? "Searching…" : run?.status === "paused" ? "Resume search" : "Start search"}
            </button>
            <button type="button" className={ghostButtonClass} disabled={!busy} onClick={() => (pauseRef.current = true)}>
              Pause
            </button>
          </div>
        </section>
      ) : null}

      {phase === "results" && !report ? <p className="text-sm text-zinc-400">Run a search to see the report.</p> : null}
      {phase === "results" && report && run ? (
        <section className="space-y-3">
          <p className="text-sm text-white">
            Status {report.status}. Objective {report.objective.baseline.toFixed(3)} → {report.objective.candidate.toFixed(3)}.
          </p>
          {report.warnings.map((warning) => (
            <p key={warning} className="text-sm text-zinc-400">
              {warning}
            </p>
          ))}
          <ul className="list-disc space-y-1 pl-5 text-sm text-zinc-200">
            {report.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
          <ScoreTable title="Pass 2" pair={report.pass2} />
          <ScoreTable title="Unseen" pair={report.unseen} />
          <ScoreTable title="Combined" pair={report.combined} />
          {report.regression ? <ScoreTable title="Regression" pair={report.regression} /> : null}
          {unchanged ? <p className="text-sm text-zinc-300">The search kept the current detector settings.</p> : null}
          {diff.length > 0 ? (
            <ul className="space-y-1 text-sm text-zinc-300">
              {diff.map((row) => (
                <li key={row.path}>
                  {row.path}: {row.from} → {row.to}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={ghostButtonClass} disabled={busy} onClick={() => void measureRuntime("desktop")}>
              Measure desktop runtime
            </button>
            <button type="button" className={ghostButtonClass} disabled={busy} onClick={() => void measureRuntime("low-power")}>
              Measure low-power runtime
            </button>
            <label className={ghostButtonClass}>
              Import runtime sample
              <input
                className="sr-only"
                type="file"
                accept="application/json"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void importSample(file);
                }}
              />
            </label>
            {report.runtimeSamples.map((sample) => (
              <button key={sample.label} type="button" className={ghostButtonClass} onClick={() => download(`runtime-${sample.label}.json`, serialiseRuntimeSample(sample))}>
                Download {sample.label} sample
              </button>
            ))}
            <button type="button" className={ghostButtonClass} disabled={busy || !run.finalistSettings} onClick={() => void compareFrozen()}>
              Compare frozen pair
            </button>
            <Link href={`/dev/detector/nnls?profile=${profile.id}`} className={ghostButtonClass}>
              Playground
            </Link>
          </div>
          {comparison ? <p className="text-sm text-zinc-200">{comparison}</p> : null}
          {policy && !unchanged ? (
            <div className="flex flex-wrap gap-2">
              <button type="button" className={primaryButtonClass} disabled={!policy.activate} onClick={() => void saveProfile(true)}>
                Save and activate
              </button>
              <button type="button" className={ghostButtonClass} disabled={!policy.save} onClick={() => void saveProfile(false)}>
                {policy.experimental ? "Save as experiment" : "Save without activating"}
              </button>
            </div>
          ) : null}
          {policy?.experimental ? (
            <p className="text-sm text-amber-200">This candidate missed the accuracy gates. Saving it does not select it.</p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function keepWholeMs(raw: string, current: number): number {
  if (raw.trim() === "") return current;
  const value = Number(raw);
  if (!Number.isFinite(value)) return current;
  return Math.max(0, Math.round(value));
}

function PassShapes({
  exercises,
  takes,
  pass,
  currentId,
}: {
  exercises: ChordExercise[];
  takes: ChordTakeRecord[];
  pass: 1 | 2 | null;
  currentId: string;
}) {
  return (
    <ul className="flex flex-wrap gap-1.5">
      {exercises.map((exercise) => {
        const recorded = Boolean(confirmedTake(takes, exercise.id, pass));
        const active = exercise.id === currentId;
        return (
          <li
            key={exercise.id}
            className={`rounded px-2 py-1 text-xs ${active ? "bg-white text-zinc-950" : recorded ? "bg-emerald-900 text-emerald-100" : "bg-zinc-800 text-zinc-300"}`}
          >
            {recorded ? "✓" : active ? "●" : "○"} {exercise.name}
          </li>
        );
      })}
    </ul>
  );
}

function FretCells({ exercise }: { exercise: ChordExercise }) {
  const frets = displayFrets(exercise);
  return (
    <div className="mt-2 grid grid-cols-6 gap-1 text-center text-sm">
      {["E", "A", "D", "G", "B", "e"].map((name) => (
        <div key={name} className="text-zinc-500">
          {name}
        </div>
      ))}
      {frets.map((fret, index) => (
        <div key={`${exercise.id}-${index}`} className="rounded bg-zinc-800 py-2 text-white">
          {fret}
        </div>
      ))}
    </div>
  );
}

function DetectorPick({
  detectors,
  detectorId,
  budget,
  seed,
  onDetector,
  onBudget,
  onSeed,
}: {
  detectors: DetectorProfileView[];
  detectorId: string;
  budget: SearchBudgetName;
  seed: number;
  onDetector: (id: string) => void;
  onBudget: (budget: SearchBudgetName) => void;
  onSeed: (seed: number) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2 text-sm text-zinc-200">
      <label>
        Detector
        <select className="ml-2 rounded bg-zinc-900 px-2 py-1" value={detectorId} onChange={(event) => onDetector(event.target.value)}>
          {detectors.map((row) => (
            <option key={row.id} value={row.id}>
              {row.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Budget
        <select className="ml-2 rounded bg-zinc-900 px-2 py-1" value={budget} onChange={(event) => onBudget(event.target.value as SearchBudgetName)}>
          {(Object.keys(SEARCH_BUDGETS) as SearchBudgetName[]).map((name) => (
            <option key={name} value={name}>
              {name} ({SEARCH_BUDGETS[name]})
            </option>
          ))}
        </select>
      </label>
      <label>
        Seed
        <input className="ml-2 w-20 rounded bg-zinc-900 px-2 py-1" type="number" value={seed} onChange={(event) => onSeed(Number(event.target.value) || 1)} />
      </label>
    </div>
  );
}

function SplitCounts({ takes }: { takes: ChordTakeRecord[] }) {
  const count = (split: ChordSplit) => takes.filter((take) => take.split === split && take.quality === "confirmed").length;
  return (
    <p className="text-sm text-zinc-300">
      Confirmed takes: development {count("development")}, pass 2 {count("repeat_validation")}, unseen {count("unseen_validation")}, regression {count("regression")}. Suspect and rejected takes stay out of search.
    </p>
  );
}

function ScoreTable({ title, pair }: { title: string; pair: ChordGateReport["pass2"] }) {
  const rows: Array<[string, string, string, string]> = [
    ["Position F1", pct(pair.baseline.positionF1), pct(pair.candidate.positionF1), points(pair.candidate.positionF1, pair.baseline.positionF1)],
    ["Exact voicing", pct(pair.baseline.exactVoicing), pct(pair.candidate.exactVoicing), points(pair.candidate.exactVoicing, pair.baseline.exactVoicing)],
    ["Recall", pct(pair.baseline.recall), pct(pair.candidate.recall), points(pair.candidate.recall, pair.baseline.recall)],
    ["Coverage", pct(pair.baseline.coverage), pct(pair.candidate.coverage), points(pair.candidate.coverage, pair.baseline.coverage)],
    ["Pitch F1", pct(pair.baseline.pitchF1), pct(pair.candidate.pitchF1), points(pair.candidate.pitchF1, pair.baseline.pitchF1)],
    ["Wrong-string", pct(pair.baseline.wrongStringRate), pct(pair.candidate.wrongStringRate), points(pair.candidate.wrongStringRate, pair.baseline.wrongStringRate)],
    ["Switches/s", pair.baseline.switchesPerSec.toFixed(2), pair.candidate.switchesPerSec.toFixed(2), signed(pair.candidate.switchesPerSec, pair.baseline.switchesPerSec)],
    ["Acquisition ms", pair.baseline.acquisitionMs?.toFixed(0) ?? "miss", pair.candidate.acquisitionMs?.toFixed(0) ?? "miss", ""],
    ["p95 ms", pair.baseline.p95Ms.toFixed(2), pair.candidate.p95Ms.toFixed(2), signed(pair.candidate.p95Ms, pair.baseline.p95Ms)],
  ];
  return (
    <div className="space-y-1">
      <h2 className="text-sm font-medium text-white">{title}</h2>
      <table className="w-full text-left text-sm text-zinc-300">
        <thead>
          <tr>
            <th>Metric</th>
            <th>Baseline</th>
            <th>Finalist</th>
            <th>Delta</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row[0]}>
              {row.map((cell, index) => (
                <td key={`${row[0]}-${index}`}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function points(candidate: number, baseline: number): string {
  const delta = (candidate - baseline) * 100;
  return `${delta > 0 ? "+" : ""}${delta.toFixed(1)} pp`;
}

function signed(candidate: number, baseline: number): string {
  const delta = candidate - baseline;
  return `${delta > 0 ? "+" : ""}${delta.toFixed(2)}`;
}

function clampSample(sample: number, length: number): number {
  if (!Number.isFinite(sample)) return 0;
  return Math.max(0, Math.min(length - 1, Math.round(sample)));
}

async function pcmDigest(pcm: Int16Array): Promise<string> {
  const copy = new Uint8Array(pcm.byteLength);
  copy.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function prepareEngine(client: NnlsWorkerClient, repo: ProfileRepository, profile: ProfileRecord, settings: DetectorConfig): Promise<void> {
  await client.init({ config: settings });
  const fingerprint = await featureFingerprint(settings.feature);
  if (fingerprint !== profile.featureFingerprint) throw new Error("The selected detector feature does not match this guitar dictionary.");
  const dictionary = await repo.getDictionary(profile.id, fingerprint);
  if (!dictionary) throw new Error("This guitar has no dictionary for the selected detector.");
  await client.loadDictionary(dictionary);
  await client.loadProfileSession(
    { id: profile.id, strings: profile.strings, referenceA4Hz: profile.referenceA4Hz },
    profile.noiseFloor ? { noiseFloor: profile.noiseFloor, noiseRms: profile.noiseRms ?? null, severeWarnings: false } : null,
  );
}

async function scoreClips(
  client: NnlsWorkerClient,
  clips: Array<{ id: string; split: ChordSplit; pcm: Float32Array; label: ReturnType<typeof labelForTake> }>,
  settings: DetectorConfig,
  purpose: "development" | "validation",
  frozen: boolean,
  evaluation: ChordRunRecord["evaluation"],
) {
  return client.scoreChordClips(
    clips.map((clip) => ({ id: clip.id, pcm: clip.pcm.slice(), sampleRate: 22050, label: clip.label })),
    { purpose, frozen, configOverride: settings, evaluation },
  );
}

function download(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}
