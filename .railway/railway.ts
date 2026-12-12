import { defineRailway, github, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "playbookos";
export default defineRailway(() => {
  const playbookos = service("playbookos", {
    source: github("narenghub/playbookos", { branch: "release/rc-2026-12-06-reconciled" }),
    build: { builder: "RAILPACK" },
    start: "node server.js",
    healthcheck: "/health",
    healthcheckTimeout: 300,
    replicas: { "us-east4-eqdc4a": 1 },
    domains: [{ domain: "app.playnexa.ai", port: 3000 }, { domain: "one.playnexa.ai", port: 3000 }],
  });

  return project("Playbook OS", {
    variables: { managed: false },
    resources: [playbookos],
  });
});
