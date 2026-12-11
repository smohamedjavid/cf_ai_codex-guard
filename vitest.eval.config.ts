import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["evals/**/*.eval.ts"], environment: "node", reporters: ["verbose"] } });
