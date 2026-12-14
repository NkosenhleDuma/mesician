"use client";

import { usePathname } from "next/navigation";
import { useScreenWakeLock } from "@/lib/hooks/use-screen-wake-lock";

const NO_WAKE_LOCK = new Set(["/login", "/signup"]);

/** Holds the screen wake lock on every route except sign-in and sign-up. */
export function ScreenWakeLock() {
  const pathname = usePathname();
  useScreenWakeLock(pathname != null && !NO_WAKE_LOCK.has(pathname));
  return null;
}
