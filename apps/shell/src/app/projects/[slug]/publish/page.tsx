import { Suspense } from "react";
import { PublishPage } from "./publish-view";

export default function Page() {
  return (
    <Suspense>
      <PublishPage />
    </Suspense>
  );
}
