import { AgentRuntimeError } from "@workspace/agent-runtime";
import { GatewayClientError } from "@workspace/gateway-client";
import { redactSecretText } from "@workspace/gateway-contracts";
import { InputError } from "./config.js";
import { emitResult } from "./cli-io.js";

export function cliErrorMessage(
  error: unknown,
  redactList: string[],
): { invalid: boolean; message: string } {
  const invalid = error instanceof InputError;
  const rawMessage = invalid
    ? error.message
    : error instanceof GatewayClientError
      ? `Gateway error (${error.code}): ${error.message}`
      : error instanceof AgentRuntimeError
        ? error.message
        : "Search execution failed.";
  return { invalid, message: redactSecretText(rawMessage, redactList) };
}

export function emitCliError(
  json: boolean,
  error: unknown,
  redactList: string[],
  aborted: boolean,
): number {
  const { invalid, message } = cliErrorMessage(error, redactList);
  console.error(message);
  if (json) {
    emitResult(
      true,
      {
        schemaVersion: 1,
        error: {
          code: invalid ? "invalid-input" : "execution-error",
          message,
        },
      },
      message,
    );
  }
  return aborted ? 130 : invalid ? 2 : 4;
}
