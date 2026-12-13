import type { GuitarProfile, Position } from "@/lib/audio-detection/shared/types";
import { positionsForProfile } from "@/lib/audio-detection/shared/tuning";

/** Pitch classes that occur at two or more fretted positions. */
export function duplicatePitchGroups(
  profile: Pick<GuitarProfile, "strings">,
): Array<{ midi: number; positions: Position[] }> {
  const groups = new Map<number, Position[]>();
  for (const position of positionsForProfile(profile)) {
    const list = groups.get(position.pitchMidi);
    if (list) list.push(position);
    else groups.set(position.pitchMidi, [position]);
  }
  return [...groups.entries()]
    .filter(([, positions]) => positions.length >= 2)
    .sort((a, b) => a[0] - b[0])
    .map(([midi, positions]) => ({ midi, positions }));
}

/** Every pair of positions on different strings that share a MIDI pitch. */
export function duplicatePitchPairs(profile: Pick<GuitarProfile, "strings">): Array<[Position, Position]> {
  const pairs: Array<[Position, Position]> = [];
  for (const group of duplicatePitchGroups(profile)) {
    const positions = group.positions;
    for (let i = 0; i < positions.length; i++) {
      for (let j = i + 1; j < positions.length; j++) {
        if (positions[i].string === positions[j].string) continue;
        pairs.push([positions[i], positions[j]]);
      }
    }
  }
  return pairs;
}

/** Other frets that sound the same pitch as `pos`. */
export function alternativesFor(profile: Pick<GuitarProfile, "strings">, pos: Position): Position[] {
  return positionsForProfile(profile).filter(
    (position) => position.pitchMidi === pos.pitchMidi && (position.string !== pos.string || position.fret !== pos.fret),
  );
}
