"use client";

import dynamic from "next/dynamic";

const CalibrateWizard = dynamic(
  () => import("@/components/nnls-calibrate/CalibrateWizard").then((mod) => mod.CalibrateWizard),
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

export function CalibrateLoader({
  profileId,
  edit = false,
  create = false,
  fixture,
}: {
  profileId?: string;
  edit?: boolean;
  create?: boolean;
  fixture?: string;
}) {
  return <CalibrateWizard profileId={profileId} edit={edit} create={create} fixture={fixture} />;
}
