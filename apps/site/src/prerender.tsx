import { renderToString } from "react-dom/server";

// Called by the build (vite.config.ts), never in the browser. The sections that load later are left
// to the browser; the cover and the three partners are in the page's HTML.
export async function render(): Promise<string> {
  // The passport card is a custom element, and its class needs a base to extend. It is never created here.
  Object.assign(globalThis, { HTMLElement: class {}, customElements: { get: () => undefined, define: () => undefined } });
  const { App } = await import("./App");
  return renderToString(<App />);
}
