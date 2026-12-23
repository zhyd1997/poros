import { parseArgs } from "node:util";
import { mkdirSync, writeFileSync } from "node:fs";
import { collect, replay } from "./capture.mjs";
try {
  const { values } = parseArgs({
    options: {
      snapshot: { type: "string" },
      type: { type: "string" },
      maxRequests: { type: "string" },
      maxUsd: { type: "string" },
    },
  });
  if (process.env.CI || process.env.POROS_ALLOW_PAID_EVAL !== "true")
    throw new Error();
  const data = await collect(values, {
    key: process.env.EXA_API_KEY,
    fetchImpl: fetch,
  });
  if (data.status === "failed") {
    console.log(JSON.stringify(data));
    process.exitCode = 1;
  } else {
    mkdirSync(".poros-eval", { recursive: true, mode: 0o700 });
    const file = ".poros-eval/exa-" + Date.now() + ".json";
    writeFileSync(file, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify({ file, ...(await replay(data)) }));
  }
} catch {
  console.error(
    "Exa evaluation failed. Check opt-in, credentials, UTC date, plan, request and USD limits, or provider response.",
  );
  process.exitCode = 1;
}
