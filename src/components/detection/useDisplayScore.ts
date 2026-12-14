"use client";

import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_DISPLAY_SCORE,
  readDisplayScore,
  subscribeDisplayScore,
  writeDisplayScore,
} from "@/lib/detection/display-score";

export function useDisplayScore(): [number, (value: number) => void] {
  const [score, setScore] = useState(DEFAULT_DISPLAY_SCORE);

  useEffect(() => {
    setScore(readDisplayScore());
    return subscribeDisplayScore(setScore);
  }, []);

  const update = useCallback((value: number) => {
    setScore(writeDisplayScore(value));
  }, []);

  return [score, update];
}
