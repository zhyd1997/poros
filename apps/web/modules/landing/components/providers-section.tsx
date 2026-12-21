import type { FC } from "react";

import { providerGroups, providersHeadline } from "../data/providers";

export const ProvidersSection: FC = () => {
  return (
    <section id="providers" className="poros-section-border border-b">
      <div className="mx-auto max-w-6xl px-4 py-12 md:px-6 md:py-16">
        <p className="poros-label poros-link-accent mb-3">
          02 / <span className="text-[#111]">PROVIDERS</span>
        </p>
        <h2 className="text-2xl font-semibold tracking-tight md:text-3xl">
          {providersHeadline}
        </h2>

        <div className="mt-8 space-y-0 divide-y divide-[#e6e4e0] border-y border-[#e6e4e0]">
          {providerGroups.map((group) => (
            <div
              key={group.id}
              className="grid gap-4 py-5 md:grid-cols-[140px_1fr] md:items-start md:gap-8"
            >
              <p className="text-sm font-medium text-[#666]">{group.label}</p>
              <div>
                <ul className="flex flex-wrap gap-x-6 gap-y-3 text-sm font-medium">
                  {group.providers.map((provider) => (
                    <li key={provider.id}>{provider.name}</li>
                  ))}
                </ul>
                <p className="mt-3 text-xs leading-relaxed text-[#777]">
                  {group.extensibilityNote}
                </p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
};
