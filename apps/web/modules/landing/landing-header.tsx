"use client";

import Image from "next/image";
import { ArrowUpRight, Menu, X } from "lucide-react";
import { useRef, useState } from "react";
import { links } from "@/config/app";
import { Wordmark } from "./brand";

export function LandingHeader() {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);

  const close = () => setOpen(false);

  return (
    <header
      className="mast"
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          setOpen(false);
          toggle.current?.focus();
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <div className="wrap flex items-center justify-between">
        <Wordmark onClick={close} />
        <a
          onClick={close}
          className="mobile-github"
          href={links.repo}
          aria-label="GitHub"
        >
          <Image src="/images/github.svg" alt="" width={22} height={22} />
        </a>
        <button
          className="menu-toggle"
          ref={toggle}
          type="button"
          aria-controls="navigation"
          aria-label={open ? "Close menu" : "Open menu"}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
        </button>
        <nav id="navigation" aria-label="Main" data-open={open}>
          <a onClick={close} href="#clients">
            Clients
          </a>
          <a onClick={close} href="#providers">
            Providers
          </a>
          <a onClick={close} href="#self-host">
            Self-host
          </a>
          <a onClick={close} href={links.docs}>
            Docs <ArrowUpRight aria-hidden="true" />
          </a>
          <a onClick={close} href={links.repo} className="github-link">
            <Image src="/images/github.svg" alt="" width={22} height={22} />
            GitHub <ArrowUpRight aria-hidden="true" />
          </a>
        </nav>
      </div>
    </header>
  );
}
