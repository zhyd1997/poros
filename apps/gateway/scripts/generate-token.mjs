#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";

const token = "pgw_" + randomBytes(32).toString("base64url");
const sha256 = createHash("sha256").update(token, "utf8").digest("hex");

console.log(
  JSON.stringify(
    {
      token,
      tokenSha256: sha256,
      note: "Store ONLY tokenSha256 in GATEWAY_PRINCIPALS_JSON. Deliver token securely to the caller and never commit it.",
    },
    null,
    2,
  ),
);
