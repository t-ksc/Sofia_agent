import { defineRailway, project, service } from "railway/iac";

// Python is the application runtime; Rust is compiled into its native extension.
// Use the production Dockerfile rather than Railway's detected dev command.
export default defineRailway(() => {
  const sofia = service("Sofia_agent", {
    root: ".",
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
    },
    start: '/bin/sh -c "exec uvicorn sofia_runtime.app:app --host 0.0.0.0 --port $PORT"',
    healthcheck: "/health",
    replicas: 1,
  });

  return project("sofia-agent", { resources: [sofia] });
});
