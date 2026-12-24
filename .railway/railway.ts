import { defineRailway, project, service } from "railway/iac";

// Keep the existing Sofia service identity. Python is the API runtime;
// Rust is compiled into the Python native extension by the Dockerfile.
export default defineRailway(() => {
  const sofia = service("Sofia_agent", {
    root: ".",
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
    },
    healthcheck: "/health",
    replicas: 1,
  });

  return project("sofia-agent", { resources: [sofia] });
});
