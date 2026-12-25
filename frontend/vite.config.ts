import { defineConfig } from "vite";

export default defineConfig({
  build: {
    // The security policy forbids inline code and data: addresses, so
    // everything stays in separate files.
    assetsInlineLimit: 0,
    modulePreload: false,
    sourcemap: false,
    target: "safari17",
  },
});
