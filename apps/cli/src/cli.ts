import { readFileSync } from "node:fs";
import {
  AgentRuntimeError,
  collectRuntimeSecrets,
} from "@workspace/agent-runtime";
import { GatewayClientError } from "@workspace/gateway-client";
import { redactSecretText } from "@workspace/gateway-contracts";
import { help, parse } from "./args.js";
import {
  InputError,
  assemble,
  loadConfig,
  resolveExecutionConfig,
  type ResolvedExecutionConfig,
} from "./config.js";
import {
  formatDirectProviderList,
  formatGatewayProviderList,
} from "./render.js";
import { runSearchCommand } from "./search-command.js";

const cliVersion = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version?: string };
    return pkg.version ?? "0.5.3";
  } catch {
    return "0.5.3";
  }
})();

function formatCliError(error: unknown): { invalid: boolean; message: string } {
  if (error instanceof InputError) {
    return { invalid: true, message: error.message };
  }
  if (error instanceof GatewayClientError) {
    return {
      invalid: false,
      message: `Gateway error (${error.code}): ${error.message}`,
    };
  }
  if (error instanceof AgentRuntimeError) {
    return { invalid: false, message: error.message };
  }
  return { invalid: false, message: "Search execution failed." };
}

async function runListCommand(params: {
  executionConfig: ResolvedExecutionConfig;
  assembled: ReturnType<typeof assemble>;
  config: Awaited<ReturnType<typeof loadConfig>>;
  signal: AbortSignal;
  emit: (data: unknown, text: string) => void;
}): Promise<number> {
  const { executionConfig, assembled, config, signal, emit } = params;
  if (executionConfig.mode === "gateway" && assembled.gatewayClient) {
    const capabilities = await assembled.gatewayClient.capabilities(signal);
    const out = formatGatewayProviderList(capabilities, config);
    emit(out.data, out.text);
    return 0;
  }
  const out = formatDirectProviderList(assembled.catalog);
  emit(out.data, out.text);
  return 0;
}

async function dispatchCliCommand(
  parsed: ReturnType<typeof parse>,
  signal: AbortSignal,
  json: boolean,
  emit: (data: unknown, text: string) => void,
  onSecrets: (secrets: string[]) => void,
): Promise<number> {
  const { command, values, ...args } = parsed;
  if (command === "help") {
    emit({ schemaVersion: 1, help }, help);
    return 0;
  }
  if (command === "version") {
    emit({ schemaVersion: 1, version: cliVersion }, "poros " + cliVersion);
    return 0;
  }
  const executionConfig = resolveExecutionConfig(
    values["execution-mode"],
    process.env,
  );
  onSecrets(
    collectRuntimeSecrets({
      executionConfig,
      extraSecrets: [process.env.POROS_GATEWAY_TOKEN],
      directEnv: process.env,
    }),
  );
  const config = await loadConfig(values.config, command === "validate");
  const assembled = assemble(config, executionConfig);
  if (command === "list") {
    return runListCommand({ executionConfig, assembled, config, signal, emit });
  }
  if (command === "validate") {
    emit(
      { schemaVersion: 1, valid: true, executionMode: executionConfig.mode },
      `Configuration is valid (${executionConfig.mode} mode).`,
    );
    return 0;
  }
  return runSearchCommand({
    values,
    query: args.query,
    config,
    assembled,
    executionConfig,
    json,
    signal,
    emit,
  });
}

async function main(argv: string[]) {
  let json = argv.some(
    (arg, i) =>
      arg === "--format=json" || (arg === "--format" && argv[i + 1] === "json"),
  );
  const emit = (data: unknown, text: string) =>
    console.log(json ? JSON.stringify(data) : text);
  const interrupt = new AbortController();
  const cancel = () => interrupt.abort();
  process.on("SIGINT", cancel);
  let redactList = collectRuntimeSecrets({
    executionConfig: { mode: "direct" },
    extraSecrets: [process.env.POROS_GATEWAY_TOKEN],
    directEnv: process.env,
  });
  try {
    const parsed = parse(argv);
    json = parsed.values.format === "json";
    return await dispatchCliCommand(
      parsed,
      interrupt.signal,
      json,
      emit,
      (s) => {
        redactList = s;
      },
    );
  } catch (error) {
    const { invalid, message: rawMessage } = formatCliError(error);
    const message = redactSecretText(rawMessage, redactList);
    console.error(message);
    if (json) {
      emit(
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
    return interrupt.signal.aborted ? 130 : invalid ? 2 : 4;
  } finally {
    process.off("SIGINT", cancel);
  }
}

process.exitCode = await main(process.argv.slice(2));
