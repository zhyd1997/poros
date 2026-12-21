import type { FC } from "react";

import { HeroSection } from "./components/hero-section";
import { LandingFooter } from "./components/landing-footer";
import { LandingHeader } from "./components/landing-header";
import { McpClientsSection } from "./components/mcp-clients-section";
import { ProvidersSection } from "./components/providers-section";
import { SelfHostSection } from "./components/self-host-section";
import "./landing.css";

export const LandingPage: FC = () => {
  return (
    <div className="poros-landing min-h-screen">
      <LandingHeader />
      <main>
        <HeroSection />
        <McpClientsSection />
        <ProvidersSection />
        <SelfHostSection />
      </main>
      <LandingFooter />
    </div>
  );
};
