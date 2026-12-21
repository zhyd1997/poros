"use client";

import { ArrowRight, ExternalLink } from "lucide-react";
import { type FC, type KeyboardEvent, useId, useMemo, useState } from "react";

import {
  compatibilityComparison,
  defaultClientId,
  exampleSearchQuery,
  exampleSearchResults,
  mcpClients,
  type McpClientId,
} from "../data/mcp-clients";
import { siteLinks } from "../data/site-links";

const clientBadge: Record<string, string> = {
  chatgpt: "GPT",
  claude: "C",
  "grok-bot": "X",
  "grok-build": "B",
  muse: "M",
  gemini: "G",
};

export const McpClientsSection: FC = () => {
  const [activeId, setActiveId] = useState<McpClientId>(defaultClientId);
  const [compareOpen, setCompareOpen] = useState(false);
  const tablistId = useId();

  const activeClient = useMemo(
    () => mcpClients.find((client) => client.id === activeId) ?? mcpClients[0],
    [activeId],
  );

  const onKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    const last = mcpClients.length - 1;
    let next = index;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = index === last ? 0 : index + 1;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = index === 0 ? last : index - 1;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = last;
    } else {
      return;
    }
    event.preventDefault();
    const client = mcpClients[next];
    if (client) {
      setActiveId(client.id);
      document.getElementById(`${tablistId}-${client.id}`)?.focus();
    }
  };

  return (
    <section
      id="mcp-clients"
      className="poros-section-border border-b bg-[#fbfbfa]"
    >
      <div className="mx-auto max-w-6xl px-4 py-12 md:px-6 md:py-16">
        <p className="poros-label poros-link-accent mb-3">
          01 / <span className="text-[#111]">MCP CLIENTS</span>
        </p>
        <h2 className="text-2xl font-semibold tracking-tight md:text-3xl">
          One search, different clients.
        </h2>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[#555] md:text-base">
          Each client decides how to use tools and present results.
        </p>

        <div
          role="tablist"
          aria-label="MCP clients"
          className="mt-8 grid grid-cols-3 gap-2 sm:grid-cols-6"
        >
          {mcpClients.map((client, index) => {
            const selected = client.id === activeId;
            return (
              <button
                key={client.id}
                id={`${tablistId}-${client.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`${tablistId}-panel`}
                tabIndex={selected ? 0 : -1}
                className={`flex flex-col items-center gap-2 rounded-md border px-2 py-3 text-xs font-medium transition-colors sm:text-sm ${
                  selected
                    ? "border-transparent border-b-[3px] border-b-[#ff4d00] bg-[#fff6f0] text-[#111]"
                    : "border-[#e8e5e0] bg-white text-[#555] hover:border-[#ddd9d2]"
                }`}
                onClick={() => setActiveId(client.id)}
                onKeyDown={(event) => onKeyDown(event, index)}
              >
                <span
                  className="flex h-8 w-8 items-center justify-center rounded-md border border-[#ebe8e3] bg-white text-[11px] font-semibold"
                  aria-hidden
                >
                  {clientBadge[client.id]}
                </span>
                {client.name}
              </button>
            );
          })}
        </div>

        <div
          id={`${tablistId}-panel`}
          role="tabpanel"
          aria-labelledby={`${tablistId}-${activeId}`}
          className="mt-4 grid gap-0 overflow-hidden rounded-xl border border-[#e6e4e0] bg-[#f3f2ef] md:grid-cols-2"
        >
          <div className="border-b border-[#e6e4e0] p-5 md:border-b-0 md:border-r">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-lg font-semibold">{activeClient?.name}</p>
                <p className="mt-2 text-sm text-[#555]">
                  Transport: {activeClient?.transport}
                  <br />
                  Auth: {activeClient?.auth}
                </p>
              </div>
              <a
                href={activeClient?.setupGuideUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="poros-link-accent inline-flex items-center gap-1 text-sm font-medium whitespace-nowrap"
              >
                Setup guide
                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              </a>
            </div>
            <p className="mt-4 text-xs leading-relaxed text-[#666]">
              {activeClient?.compatibilityNote}
            </p>
          </div>

          <div className="p-5">
            <p className="text-[11px] font-semibold tracking-widest text-[#888] uppercase">
              Example response
            </p>
            <p className="mt-3 text-sm text-[#444]">{exampleSearchQuery}</p>
            <ul className="mt-4 space-y-3 text-sm">
              {exampleSearchResults.map((result) => (
                <li
                  key={result.title}
                  className="flex items-start justify-between gap-2 border-b border-[#e6e4e0] pb-3 last:border-0"
                >
                  <span>
                    <span className="font-medium">{result.title}</span>
                    <span className="text-[#666]">
                      {" "}
                      | {result.company} • {result.location}
                    </span>
                    <span className="sr-only"> (illustrative)</span>
                  </span>
                  <ExternalLink
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#999]"
                    aria-hidden
                  />
                </li>
              ))}
            </ul>
            <p className="mt-3 text-[11px] text-[#888]">
              Illustrative results for layout only; not live job data.
            </p>
          </div>
        </div>

        <button
          type="button"
          className="mt-4 inline-flex items-center gap-1 text-sm text-[#555] hover:text-[#111]"
          aria-expanded={compareOpen}
          onClick={() => setCompareOpen((value) => !value)}
        >
          Compare compatibility
          <ArrowRight
            className={`h-4 w-4 transition-transform ${compareOpen ? "rotate-90" : ""}`}
            aria-hidden
          />
        </button>

        {compareOpen ? <FeatureComparison /> : null}
      </div>
    </section>
  );
};

const FeatureComparison: FC = () => (
  <div className="mt-3 overflow-hidden rounded-xl border border-[#e6e4e0] bg-white">
    <table className="w-full text-left text-sm">
      <thead className="bg-[#faf9f7] text-xs uppercase tracking-wide text-[#777]">
        <tr>
          <th className="px-4 py-3 font-semibold">Client</th>
          <th className="px-4 py-3 font-semibold">Compatibility</th>
        </tr>
      </thead>
      <tbody>
        {compatibilityComparison.map((row) => {
          const client = mcpClients.find((item) => item.id === row.clientId);
          return (
            <tr key={row.clientId} className="border-t border-[#eee]">
              <td className="px-4 py-3 font-medium">{client?.name}</td>
              <td className="px-4 py-3 text-[#555]">{row.summary}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
    <p className="border-t border-[#eee] px-4 py-3 text-xs text-[#777]">
      Full matrix and evidence notes:{" "}
      <a
        href={siteLinks.agentsReadme}
        target="_blank"
        rel="noopener noreferrer"
        className="poros-link-accent underline-offset-2 hover:underline"
      >
        Agent compatibility documentation
      </a>
      .
    </p>
  </div>
);
