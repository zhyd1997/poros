import { collectRuntimeSecrets } from "@workspace/agent-runtime";
import { help, parse } from "./args.js";
import { assemble, loadConfig, resolveExecutionConfig } from "./config.js";
import { emitCliError } from "./cli-errors.js";
import { cliVersion, emitResult, wantsJson } from "./cli-io.js";
import { listProviders } from "./cli-list.js";
import { runCliSearch } from "./cli-search.js";

async function main(argv: string[]) {
  // Recognize JSON mode even when strict argument parsing rejects another flag.
  let json = wantsJson(argv);
  const interrupt = new AbortController();
  const cancel = () => interrupt.abort();
  process.on("SIGINT", cancel);
  let redactList = collectRuntimeSecrets({
    executionConfig: { mode: "direct" },
    extraSecrets: [process.env.POROS_GATEWAY_TOKEN],
    directEnv: process.env,
  });
  try {
    const { command, values, ...args } = parse(argv);
    json = values.format === "json";
    if (command === "help") {
      emitResult(json, { schemaVersion: 1, help }, help);
      return 0;
    }
    if (command === "version") {
      emitResult(
        json,
        { schemaVersion: 1, version: cliVersion },
        "poros " + cliVersion,
      );
      return 0;
    }
    const executionConfig = resolveExecutionConfig(
      values["execution-mode"],
      process.env,
    );
    redactList = collectRuntimeSecrets({
      executionConfig,
      extraSecrets: [process.env.POROS_GATEWAY_TOKEN],
      directEnv: process.env,
    });
    const config = await loadConfig(values.config, command === "validate");
    const assembled = assemble(config, executionConfig);
    if (command === "list") {
      return await listProviders({
        json,
        executionMode: executionConfig.mode,
        catalog: assembled.catalog,
        gatewayClient: assembled.gatewayClient,
        config,
        signal: interrupt.signal,
      });
    }
    if (command === "validate") {
      emitResult(
        json,
        { schemaVersion: 1, valid: true, executionMode: executionConfig.mode },
        `Configuration is valid (${executionConfig.mode} mode).`,
      );
      return 0;
    }
    return await runCliSearch({
      json,
      values,
      query: args.query,
      config,
      assembled,
      executionMode: executionConfig.mode,
      signal: interrupt.signal,
    });
  } catch (error) {
    return emitCliError(json, error, redactList, interrupt.signal.aborted);
  } finally {
    process.off("SIGINT", cancel);
  }
}
process.exitCode = await main(process.argv.slice(2));
