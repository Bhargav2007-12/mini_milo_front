import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The dev server stays on 5173 so it matches the local setup in the README.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
  },
});
