import { ExternalLink } from "lucide-react";
import Link from "next/link";
import type { FC } from "react";

import { siteLinks } from "../data/site-links";
import { ServerIllustration } from "./server-illustration";

export const SelfHostSection: FC = () => {
  return (
    <section
      id="self-host"
      className="border-y border-[#2a2a2a] bg-[var(--poros-charcoal-band)] text-white"
    >
      <div className="mx-auto grid max-w-6xl gap-8 px-4 py-12 md:grid-cols-2 md:items-center md:px-6 md:py-14">
        <div>
          <p className="poros-label mb-3 text-[#ff4d00]">03 / SELF-HOSTED</p>
          <h2 className="text-3xl font-semibold tracking-tight md:text-4xl">
            Run Poros yourself.
          </h2>
          <p className="mt-3 max-w-md text-sm leading-relaxed text-[#d8d8d6] md:text-base">
            Use local MCP or deploy to Cloudflare Workers.
          </p>
          <Link
            href={siteLinks.selfHosting}
            className="mt-6 inline-flex items-center gap-2 rounded-full bg-white px-6 py-3 text-sm font-medium text-[#111]"
          >
            Self-hosting guide
            <ExternalLink className="h-4 w-4" aria-hidden />
          </Link>
        </div>
        <ServerIllustration />
      </div>
    </section>
  );
};
