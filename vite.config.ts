import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import agents from "agents/vite";

// OFFLINE=1 runs everything locally except Workers AI (no Cloudflare login needed).
const configPath = process.env.OFFLINE ? "./wrangler.offline.jsonc" : undefined;

export default defineConfig({
  plugins: [agents(), react(), cloudflare({ configPath }), tailwindcss()]
});
