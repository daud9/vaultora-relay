import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Expose the Supabase integration's NEXT_PUBLIC_ vars to the browser
  // bundle alongside the VITE_ ones. Only the three public-safe Supabase
  // vars use this prefix (URL + anon/publishable keys); no secret is ever
  // exposed this way.
  envPrefix: ["VITE_", "NEXT_PUBLIC_"],
  test: {
    environment: "jsdom",
    setupFiles: "./src/test-setup.ts",
    css: true,
  },
});
