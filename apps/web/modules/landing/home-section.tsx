import { ArrowUpRight, ArrowRight } from "lucide-react";
import { links } from "@/config/app";
import { clients, groups } from "@/lib/landing/content";
import { Mark, Wordmark } from "./brand";
import { LandingHeader } from "./landing-header";
import { HeroSection } from "./hero-section";
import { ClientShowcase } from "./client-showcase";
import { ServerIllustration } from "./server-illustration";
import "./landing.css";

export function LandingHome() {
  return (
    <div id="top" className="poros">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <LandingHeader />
      <main id="main">
        <HeroSection />
        <section
          id="clients"
          className="wrap directory"
          aria-labelledby="clients-title"
        >
          <p className="label">
            01 <span>/</span> MCP clients
          </p>
          <h2 id="clients-title">One search, different clients.</h2>
          <p className="intro">
            Each client decides how to use tools and present results.
          </p>
          <ClientShowcase />
          <Comparison />
          <p className="note">
            Other MCP clients may work with Poros if they support the required
            transport and authentication.
          </p>
        </section>
        <section
          id="providers"
          className="wrap directory"
          aria-labelledby="providers-title"
        >
          <p className="label">
            02 <span>/</span> Providers
          </p>
          <h2 id="providers-title">Multiple providers, one interface.</h2>
          <div className="providers">
            {groups.map(({ category, providers }) => (
              <div className="provider-group" key={category}>
                <h3>{category}</h3>
                <ul>
                  {providers.map(([name, icon, url]) => (
                    <li key={name}>
                      <a href={url}>
                        <Mark icon={icon} />
                        {name}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <p className="note">
            These are a few of the available providers. You can also add your
            own through the same search interface.
          </p>
        </section>
        <section
          id="self-host"
          className="hosting"
          aria-labelledby="hosting-title"
        >
          <div className="wrap">
            <p className="label">
              03 <span>/</span> Self-hosted
            </p>
            <h2 id="hosting-title">Run Poros yourself.</h2>
            <p className="intro">
              Use local MCP or deploy to Cloudflare Workers.
            </p>
            <a href={links.hosting} className="action">
              Self-hosting guide <ArrowUpRight aria-hidden="true" />
            </a>
            <ServerIllustration />
          </div>
        </section>
      </main>
      <footer className="wrap flex items-center">
        <Wordmark />
        <a href={links.license}>MIT License</a>
        <a href={links.docs}>
          Docs <ArrowUpRight aria-hidden="true" />
        </a>
        <a href={links.repo}>
          GitHub <ArrowUpRight aria-hidden="true" />
        </a>
      </footer>
    </div>
  );
}

function Comparison() {
  return (
    <details className="comparison">
      <summary>
        Compare compatibility <ArrowRight aria-hidden="true" />
      </summary>
      <table>
        <caption className="sr-only">
          Documented MCP client compatibility
        </caption>
        <thead>
          <tr>
            <th scope="col">Client</th>
            <th scope="col">Connection</th>
            <th scope="col">What’s verified</th>
          </tr>
        </thead>
        <tbody>
          {clients.map((client) => (
            <tr key={client.name}>
              <th scope="row">{client.name}</th>
              <td>
                {client.transport}
                <br />
                {client.auth}
              </td>
              <td>{client.evidence}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}
