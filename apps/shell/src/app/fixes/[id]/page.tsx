import { Suspense } from "react";
import { IncidentView } from "./incident-view";

export default function IncidentPage() {
  return (
    <Suspense>
      <IncidentView />
    </Suspense>
  );
}
