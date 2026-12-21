import { ArrowRight, Terminal } from "lucide-react";
import { links } from "@/config/app";
import { HeroArtwork } from "./hero-artwork";

export function HeroSection() {
  return (
    <section className="wrap hero" aria-labelledby="hero-title">
      <div className="hero-copy">
        <p className="label">
          Open source <span>/</span> MIT
        </p>
        <h1 id="hero-title">
          <span>The open-source</span> <span>job search engine</span>{" "}
          <span>
            for AI agents<span className="period">.</span>
          </span>
        </h1>
        <p>
          Search multiple sources, merge duplicates, and rank jobs through one
          MCP server.
        </p>
        <div className="actions flex">
          <a className="action primary" href={links.start}>
            Get started <ArrowRight aria-hidden="true" />
          </a>
          <a className="action" href="#self-host">
            <Terminal aria-hidden="true" /> Self-host
          </a>
        </div>
      </div>
      <HeroArtwork />
    </section>
  );
}
