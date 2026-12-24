import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { coordinator, digest } from "../src/oauth-provider.js";
import { origin, bindings } from "./oauth-helpers.js";

describe("OAuth connection", () => {
  it("expires an issued code before the storage cleanup alarm", async () => {
    const store = coordinator(bindings);
    const code = "fixture-expiring-code";
    const id = await digest(code);
    await store.registerCode(id);
    await runInDurableObject(store, (_object, state) => {
      state.storage.sql.exec("UPDATE records SET expiry=0 WHERE id=?", id);
    });
    const result = await store.exchange(
      new Request(origin + "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: "fixture",
        }),
      }),
    );
    expect(result.status).toBe(400);
    expect(await result.json()).toEqual({ error: "invalid_grant" });
  });
});
