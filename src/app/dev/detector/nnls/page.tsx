import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { PlaygroundLoader } from "@/components/nnls-playground/PlaygroundLoader";
import { isNnlsPlaygroundEnabled } from "@/lib/audio-detection/shared/flags";
import { getSession } from "@/lib/auth/session";

export const metadata: Metadata = {
  title: "NNLS playground",
  robots: { index: false },
};

export default async function NnlsPlaygroundPage() {
  if (!isNnlsPlaygroundEnabled()) notFound();
  const session = await getSession();
  if (!session) redirect("/login");
  return (
    <div className="relative left-1/2 w-screen -translate-x-1/2 px-4 pb-8">
      <PlaygroundLoader />
    </div>
  );
}
