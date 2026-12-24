import { Suspense } from "react";
import { ProjectFactory } from "./project-factory";

export default function ProjectPage() {
  return (
    <Suspense>
      <ProjectFactory />
    </Suspense>
  );
}
