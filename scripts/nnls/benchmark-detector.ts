import { compareDetectorPresets } from "@/lib/audio-detection/debug/stabilisation-bench";

const report = await compareDetectorPresets();
console.log(JSON.stringify(report, null, 2));
