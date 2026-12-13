import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { isNnlsPlaygroundEnabled } from "@/lib/audio-detection/shared/flags";
import { getSession } from "@/lib/auth/session";

export const metadata: Metadata = {
  title: "NNLS detector",
  robots: { index: false },
};

export default async function NnlsDevLayout({ children }: { children: ReactNode }) {
  if (!isNnlsPlaygroundEnabled()) notFound();
  const session = await getSession();
  if (!session) redirect("/login");

  return (
    <div>
      <nav aria-label="NNLS detector" className="mb-4 flex flex-wrap items-center gap-2 text-sm text-zinc-300">
        <Link href="/dev/detector/nnls" className="hover:text-white">
          Playground
        </Link>
        <span aria-hidden="true">·</span>
        <Link href="/dev/detector/nnls/calibrate" className="hover:text-white">
          Calibrate
        </Link>
        <span aria-hidden="true">·</span>
        <Link href="/dev/detector/nnls/refresh" className="hover:text-white">
          Refresh
        </Link>
      </nav>
      {children}
    </div>
  );
}
