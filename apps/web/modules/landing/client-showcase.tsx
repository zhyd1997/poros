"use client";

import { ArrowUpRight } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import { clients } from "@/lib/landing/content";
import { links } from "@/config/app";
import { Mark } from "./brand";

export function ClientShowcase() {
  const [selected, select] = useState(0);
  const client = clients[selected]!;
  function navigate(event: KeyboardEvent<HTMLButtonElement>) {
    const mobile = window.matchMedia("(max-width: 899px)").matches;
    const offsets: Record<string, number> = {
      ArrowLeft: -1,
      ArrowRight: 1,
      Home: -selected,
      End: clients.length - selected - 1,
    };
    if (mobile) {
      offsets.ArrowUp = -3;
      offsets.ArrowDown = 3;
    }
    const offset = offsets[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    const next = (selected + offset + clients.length) % clients.length;
    select(next);
    document.getElementById(`client-${next}`)?.focus();
  }

  return (
    <>
      <div role="tablist" aria-label="MCP clients" className="client-tabs">
        {clients.map(({ name, icon }, index) => (
          <button
            key={name}
            type="button"
            role="tab"
            id={`client-${index}`}
            aria-selected={index === selected}
            aria-controls="client-panel"
            tabIndex={index === selected ? 0 : -1}
            onKeyDown={navigate}
            onClick={() => select(index)}
          >
            <Mark icon={icon} />
            {name}
          </button>
        ))}
      </div>
      <div
        id="client-panel"
        role="tabpanel"
        tabIndex={0}
        aria-labelledby={`client-${selected}`}
        className="client-panel"
      >
        <div className="connection">
          <h3>
            <Mark icon={client.icon} />
            {client.name}
          </h3>
          <dl>
            <div>
              <dt>Transport</dt>
              <dd>{client.transport}</dd>
            </div>
            <div>
              <dt>Auth</dt>
              <dd>{client.auth}</dd>
            </div>
          </dl>
          {client.guide ? (
            <a href={links[client.guide]} className="guide">
              {client.guide === "oauth" ? "OAuth notes" : "Setup guide"}{" "}
              <ArrowUpRight aria-hidden="true" />
            </a>
          ) : (
            <span className="guide">Unverified</span>
          )}
        </div>
        <div className="example" key={client.name}>
          <p className="label">Illustrative response</p>
          <p className="prompt">Find remote React jobs in UTC+8.</p>
          <ul>
            {client.examples.map(([role, detail]) => (
              <li key={role}>
                <strong>{role}</strong>
                <span>{detail}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </>
  );
}
