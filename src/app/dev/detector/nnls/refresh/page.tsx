import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { RefreshLoader } from "@/components/nnls-calibrate/RefreshLoader";
import { isNnlsPlaygroundEnabled } from "@/lib/audio-detection/shared/flags";
import { getSession } from "@/lib/auth/session";

export const metadata: Metadata = {
  title: "NNLS refresh",
  robots: { index: false },
};

export default async function NnlsRefreshPage({
  searchParams,
}: {
  searchParams: Promise<{ profile?: string }>;
}) {
  if (!isNnlsPlaygroundEnabled()) notFound();
  const session = await getSession();
  if (!session) redirect("/login");
  const query = await searchParams;
  return (
    <div className="mx-auto max-w-6xl p-4">
      <RefreshLoader profileId={query.profile} />
    </div>
  );
}
