"use client";

import dynamic from "next/dynamic";

const RefreshFlow = dynamic(
  () => import("@/components/nnls-calibrate/RefreshFlow").then((mod) => mod.RefreshFlow),
  {
    ssr: false,
    loading: () => (
      <div className="animate-pulse space-y-4">
        <div className="h-8 w-48 rounded bg-zinc-800" />
        <div className="h-4 w-96 rounded bg-zinc-800" />
        <div className="h-64 rounded bg-zinc-800" />
      </div>
    ),
  },
);

export function RefreshLoader({ profileId }: { profileId?: string }) {
  return <RefreshFlow initialProfileId={profileId} />;
}
