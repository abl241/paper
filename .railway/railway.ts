import { defineRailway, github, preserve, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "api";
export default defineRailway(() => {
  const api = service("api", {
    source: github("abl241/paper", { branch: "main", checkSuites: false }),
    build: { buildEnvironment: "V3", builder: "nixpacks" },
    start: "npm run start -w backend",
    replicas: { "sfo": 1 },
    deploy: { sleepApplication: true },
    env: { CORS_ORIGIN: preserve(), DATABASE_URL: preserve(), JWT_EXPIRES_IN: preserve(), JWT_SECRET: preserve(), NODE_ENV: preserve() },
  });

  return project("paper", {
    variables: { managed: true },
    resources: [api],
  });
});
