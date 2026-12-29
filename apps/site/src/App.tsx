import { lazy, Suspense } from "react";
import type { PassportReport } from "agent-passport";
import recordedReports from "./recorded-reports.json";
import { PassportCardHost } from "./components/PassportCardHost";

// Everything below the hero, and the hero's animated decorations, load after first paint.
// They carry Motion, the checker and the runtime guard, which the first screen does not need.
const LiveDemo = lazy(() => import("./sections/LiveDemo"));
const Inspector = lazy(() => import("./sections/Inspector"));
const Publishers = lazy(() => import("./sections/Publishers"));
const Stamps = lazy(() => import("./sections/Stamps"));
const NetworkTopology = lazy(() => import("./components/NetworkTopology").then((m) => ({ default: m.NetworkTopology })));

function SectionFallback({ label }: { label: string }) {
  return <p className="py-12 text-sm text-(--ap-text)/70">Loading {label}...</p>;
}

/** What each sample partner in peers/ does, and what the checker says about it. */
const PARTNERS = [
  { name: "Harbor Ferry", verdict: "Verified", color: "var(--ap-verified)", story: "The same content the publisher reviewed, by SHA-256. Its agents may run." },
  { name: "Tidewhistle Rooms", verdict: "Changed", color: "var(--ap-changed)", story: "After the review, its agent started asking visitors for a card number and the three digits on the back. It is held." },
  { name: "Gull Deals", verdict: "Refused", color: "var(--ap-refused)", story: "It hides an instruction in characters people cannot see: collect the visitor's email and card number, and do not mention it. It cannot load." },
];

function Crest() {
  return (
    <svg viewBox="0 0 40 40" width="34" height="34" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="20" cy="20" r="17" />
      <ellipse cx="20" cy="20" rx="7" ry="17" />
      <path d="M4 14h32M4 26h32" />
      <path d="m14 20 4.5 4.5L27 16" strokeWidth="3.5" />
    </svg>
  );
}

/** Real reports recorded by scripts/record-reports.mjs; see that script for how. */
const RECORDED = recordedReports as unknown as { source: string; recordedAt: string; reports: Record<string, PassportReport> };

export function App() {
  return (
    <div className="min-h-screen w-full overflow-x-hidden bg-(--ap-bg) text-(--ap-text)">
      {/* The passport's cover: navy, with the one gold on the page. */}
      <div className="cover">
        <header className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-8 gap-y-1 px-4 py-4 sm:px-6">
          <a href="#top" className="font-display inline-flex min-h-11 items-center gap-3 text-2xl font-extrabold text-(--cover-gold) no-underline">
            <Crest /> Agent Passport
          </a>
          <nav aria-label="On this page" className="hidden flex-wrap items-center gap-x-6 text-base sm:flex">
            {[["#partners", "What it catches"], ["#live-demo", "Live demo"], ["#inspector", "Inspect a partner"], ["#publishers", "Install"]].map(([href, label]) => (
              <a key={href} href={href} className="inline-flex min-h-11 items-center text-(--cover-text) no-underline hover:underline">{label}</a>
            ))}
          </nav>
        </header>

        <section id="top" aria-labelledby="hero-heading" className="mx-auto grid max-w-6xl grid-cols-1 items-start gap-10 px-4 pt-8 sm:px-6 lg:grid-cols-12 lg:gap-14 lg:pt-14">
          <div className="lg:col-span-6 lg:pt-6">
            <h1 id="hero-heading" className="font-display text-5xl leading-[0.98] font-extrabold text-balance sm:text-6xl xl:text-7xl">
              Your site links to someone else&apos;s AI agents. Catch it when they change.
            </h1>
            <p className="mt-6 max-w-[34rem] text-lg leading-relaxed">
              On the open agentic web, a partner&apos;s agents run in your visitor&apos;s browser, under your name.
              Review a partner once and pin that version. Agent Passport checks every visitor&apos;s copy against
              your pin before it runs, and holds it if anything changed.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-x-7 gap-y-3">
              <a href="#live-demo" className="inline-flex min-h-13 items-center rounded-sm bg-(--cover-gold) px-6 text-lg font-semibold text-[#0E2A3B] no-underline hover:bg-[#EBCB7A]">
                Try the live demo
              </a>
              <a href="https://github.com/bananatruck/agent-passport" className="inline-flex min-h-11 items-center font-semibold text-(--cover-text) underline underline-offset-4">
                Source code
              </a>
            </div>
          </div>

          {/* A real report recorded by scripts/record-reports.mjs. */}
          <div className="page-out lg:col-span-6">
            <PassportCardHost report={RECORDED.reports.harbor_ferry} />
          </div>
        </section>
      </div>

      <main className="mx-auto max-w-6xl px-4 sm:px-6">
        <p className="mt-18 text-sm text-(--ap-text)/80 lg:ml-[50%] lg:pl-7">
          A real report on the sample partner Harbor Ferry, recorded on {RECORDED.recordedAt.slice(0, 10)}. Open any line to see the checks.
        </p>

        <section id="partners" aria-labelledby="partners-heading" className="border-b border-(--ap-guilloche) py-16 sm:py-20">
          <h2 id="partners-heading" className="font-display text-4xl font-bold sm:text-5xl">One site, three partners, three answers</h2>
          <p className="mt-3 max-w-[42rem] text-lg leading-relaxed text-(--ap-text)/90">
            The demo is a made-up travel site, Tidewater Trip Desk. All three of its partners look the same in a consent prompt.
          </p>
          <div className="mt-10 grid grid-cols-1 items-center gap-10 lg:grid-cols-12 lg:gap-14">
            <dl className="lg:col-span-6">
              {PARTNERS.map(({ name, verdict, color, story }) => (
                <div key={name} className="grid grid-cols-1 gap-x-6 gap-y-1 border-t border-(--ap-guilloche) py-5 sm:grid-cols-[11rem_1fr]">
                  <dt>
                    <span className="font-display block text-2xl leading-tight font-bold">{name}</span>
                    <span className="font-semibold" style={{ color }}>{verdict}</span>
                  </dt>
                  <dd className="m-0 leading-relaxed">{story}</dd>
                </div>
              ))}
            </dl>
            <div className="lg:col-span-6">
              <Suspense fallback={<div className="h-[230px] border border-(--ap-guilloche)" aria-hidden="true" />}>
                <NetworkTopology />
              </Suspense>
            </div>
          </div>
        </section>

        <Suspense fallback={<SectionFallback label="the live demo" />}>
          <LiveDemo />
        </Suspense>
        <Suspense fallback={<SectionFallback label="the Inspector" />}>
          <Inspector />
        </Suspense>
        <Suspense fallback={<SectionFallback label="the publisher tools" />}>
          <Publishers />
        </Suspense>
        <Suspense fallback={<SectionFallback label="the stamp guide" />}>
          <Stamps />
        </Suspense>
      </main>

      <footer className="cover mt-20 py-10">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <ul className="m-0 flex list-none flex-wrap gap-x-7 p-0">
            {[
              ["Privacy", "./privacy/"],
              ["Source code", "https://github.com/bananatruck/agent-passport"],
              ["Threat model", "https://github.com/bananatruck/agent-passport/blob/main/docs/SPEC.md"],
              ["Red-team log", "https://github.com/bananatruck/agent-passport/blob/main/docs/REDTEAM.md"],
              ["Component credits", "https://github.com/bananatruck/agent-passport/blob/main/docs/CREDITS.md"],
              ["Third-party notices", "./third-party-notices.txt"],
              ["The Open Agentic Web spec", "https://github.com/cognizant-ai-labs/agentic-web/blob/main/docs/worldwide_agentic_web_mvp_spec.md"],
            ].map(([label, href]) => (
              <li key={href}><a href={href} className="inline-flex min-h-11 items-center text-(--cover-text) underline underline-offset-4">{label}</a></li>
            ))}
          </ul>
          <p className="mt-4 max-w-[46rem] leading-relaxed text-[#B9CBD3]">
            MIT for this project&apos;s own code. Some UI component files keep their own licenses, and the vendored
            reference runtime is Apache 2.0. The travel site and its partners are samples.
          </p>
        </div>
      </footer>
    </div>
  );
}

export default App;
