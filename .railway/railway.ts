import { defineRailway, project, service } from "railway/iac";

// Sofia's Python application and Rust native core are built together by the
// repository Dockerfile. Keep this as one service: the Rust crates are native
// libraries, not independent HTTP services.
export default defineRailway(() => {
  const sofia = service("Sofia_agent", {
    root: ".",
    healthcheck: "/health",
  });

  return project("sofia-agent", { resources: [sofia] });
});
