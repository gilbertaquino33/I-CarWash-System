import { redirect } from "next/navigation";
import { ScanLine } from "lucide-react";
import { EmptyState, PageHeader } from "@/components/dashboard/ui";
import { requireDashboardContext } from "@/lib/dashboard";
import { DetectionLogsView } from "./DetectionLogsView";

export const metadata = { title: "Detection Logs" };
export const revalidate = 0;

export default async function DetectionLogsPage() {
  const { profile, shop } = await requireDashboardContext();
  if (profile.role !== "admin") redirect("/dashboard");

  if (!shop) {
    return (
      <div>
        <PageHeader title="Detection Logs" description="Vehicles the CCTV detected in your bays." />
        <div className="mt-8">
          <EmptyState icon={ScanLine} title="No shop yet" description="Set up your shop first." />
        </div>
      </div>
    );
  }

  return <DetectionLogsView shopId={shop.id} shopName={shop.shop_name} />;
}
