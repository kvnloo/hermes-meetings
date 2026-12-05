import { resolve } from "node:path";
import { defineConfig } from "vite";

const page = (name: string) => resolve(import.meta.dirname, name);

export default defineConfig({
  base: "./",
  server: { port: 5180, strictPort: true },
  preview: { port: 4180, strictPort: true },
  build: {
    target: "es2022",
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        sidepanel: page("sidepanel.html"),
        mainstage: page("mainstage.html"),
        dock: page("dock.html"),
      },
    },
  },
});
