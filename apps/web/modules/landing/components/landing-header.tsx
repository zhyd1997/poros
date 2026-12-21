"use client";

import { Github, Menu, X } from "lucide-react";
import Link from "next/link";
import { type FC, useId, useState } from "react";

import { siteLinks } from "../data/site-links";
import { PorosLogo } from "./poros-logo";

const navItems = [
  { href: "#mcp-clients", label: "Clients" },
  { href: "#providers", label: "Providers" },
  { href: "#self-host", label: "Self-host" },
  { href: siteLinks.docs, label: "Docs", external: true },
] as const;

export const LandingHeader: FC = () => {
  const [open, setOpen] = useState(false);
  const menuId = useId();

  return (
    <header className="poros-section-border border-b">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-4 md:px-6">
        <Link href="/" className="flex items-center gap-2.5">
          <PorosLogo className="h-7 w-8" />
          <span className="text-lg font-semibold tracking-tight">Poros</span>
        </Link>

        <div className="hidden items-center gap-6 md:flex">
          <nav
            className="flex items-center gap-6 text-sm text-[#333]"
            aria-label="Primary"
          >
            {navItems.map((item) =>
              "external" in item && item.external ? (
                <a
                  key={item.href}
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:text-black"
                >
                  {item.label} ↗
                </a>
              ) : (
                <a
                  key={item.href}
                  href={item.href}
                  className="hover:text-black"
                >
                  {item.label}
                </a>
              ),
            )}
          </nav>
          <span className="h-4 w-px bg-[#ddd9d2]" aria-hidden />
          <a
            href={siteLinks.github}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-sm hover:text-black"
          >
            <Github className="h-4 w-4" aria-hidden />
            GitHub ↗
          </a>
        </div>

        <div className="flex items-center gap-2 md:hidden">
          <a
            href={siteLinks.github}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-10 w-10 items-center justify-center rounded-md border border-[#e6e4e0]"
            aria-label="GitHub repository"
          >
            <Github className="h-4 w-4" />
          </a>
          <button
            type="button"
            className="inline-flex h-10 w-10 items-center justify-center rounded-md border border-[#e6e4e0]"
            aria-expanded={open}
            aria-controls={menuId}
            onClick={() => setOpen((value) => !value)}
          >
            <span className="sr-only">Menu</span>
            {open ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </div>

      {open ? (
        <nav
          id={menuId}
          className="poros-section-border border-t px-4 py-4 md:hidden"
          aria-label="Mobile"
        >
          <ul className="flex flex-col gap-3 text-sm">
            {navItems.map((item) => (
              <li key={item.href}>
                {"external" in item && item.external ? (
                  <a
                    href={item.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block py-1"
                    onClick={() => setOpen(false)}
                  >
                    {item.label} ↗
                  </a>
                ) : (
                  <a
                    href={item.href}
                    className="block py-1"
                    onClick={() => setOpen(false)}
                  >
                    {item.label}
                  </a>
                )}
              </li>
            ))}
          </ul>
        </nav>
      ) : null}
    </header>
  );
};
