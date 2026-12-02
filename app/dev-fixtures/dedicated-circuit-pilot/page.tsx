import { readFile } from "node:fs/promises";
import path from "node:path";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";
export const metadata = { title: "Dedicated Circuit Pilot" };

export default async function DedicatedCircuitPilotPage() {
  if (process.env.NODE_ENV !== "development") notFound();

  const demo = await readFile(
    path.join(process.cwd(), "app/dev-fixtures/dedicated-circuit-pilot/pilot.html"),
    "utf8",
  );

  return (
    <iframe
      title="Dedicated Circuit Pilot"
      srcDoc={demo}
      sandbox="allow-scripts allow-downloads"
      className="block h-screen w-full border-0"
    />
  );
}
