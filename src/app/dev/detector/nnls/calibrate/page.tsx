import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { CalibrateLoader } from "@/components/nnls-calibrate/CalibrateLoader";
import { isNnlsPlaygroundEnabled } from "@/lib/audio-detection/shared/flags";
import { getSession } from "@/lib/auth/session";

export const metadata: Metadata = {
  title: "NNLS calibration",
  robots: { index: false },
};

export default async function NnlsCalibratePage({
  searchParams,
}: {
  searchParams: Promise<{ profile?: string; edit?: string; new?: string; fixture?: string; chord?: string }>;
}) {
  if (!isNnlsPlaygroundEnabled()) notFound();
  const session = await getSession();
  if (!session) redirect("/login");
  const query = await searchParams;
  return (
    <div className={query.fixture === "grid" ? "" : "mx-auto max-w-6xl p-4"}>
      <CalibrateLoader
        profileId={query.profile}
        edit={query.edit === "1"}
        create={query.new === "1"}
        fixture={query.fixture}
        chord={query.chord === "1"}
      />
    </div>
  );
}
