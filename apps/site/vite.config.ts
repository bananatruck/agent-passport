import { fileURLToPath } from "node:url";
import { createServer, defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  base: "./",
  build: { rolldownOptions: { input: { main: file("./index.html"), privacy: file("./privacy/index.html") } } },
  plugins: [
    react(),
    tailwindcss(),
    {
      // Writes the first screen into the page's HTML, so it can be read before any script runs.
      name: "prerender-first-screen",
      apply: "build",
      transformIndexHtml: {
        order: "pre",
        async handler(html) {
          if (!html.includes("<!--page-->")) return html;
          const server = await createServer({
            configFile: false, root: file("."), logLevel: "error", appType: "custom", plugins: [react()],
            server: { middlewareMode: true, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
          });
          try {
            const { render } = (await server.ssrLoadModule("/src/prerender.tsx")) as { render: () => Promise<string> };
            const page = await render();
            return html.replace("<!--page-->", () => page);
          } finally {
            await server.close();
          }
        },
      },
    },
  ],
});
