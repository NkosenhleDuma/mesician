import { redirect } from "next/navigation";
import { DetectorSettings } from "@/components/settings/DetectorSettings";
import { getSession } from "@/lib/auth/session";

export default async function SettingsPage() {
  const session = await getSession();
  if (!session) redirect("/login");
  return <DetectorSettings />;
}
