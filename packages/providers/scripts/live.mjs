import {
  builtInProviders,
  createJobsPipeProvider,
  createTheJobsApiProvider,
  environmentCredentialResolver,
  findBuiltInProvider,
} from "@workspace/providers";

async function main(id) {
  if (!id) {
    const names = builtInProviders
      .filter((p) => !p.fixture)
      .map((p) => p.id)
      .concat(["jobspipe-sandbox", "thejobsapi-sandbox"]);
    throw new Error(
      "Select a provider for the live check: " + names.join(", "),
    );
  }
  const deps = {
    resolveCredential: environmentCredentialResolver(process.env),
  };
  let adapter;
  if (id === "jobspipe-sandbox") {
    adapter = createJobsPipeProvider({ sandbox: true }, deps);
  } else if (id === "thejobsapi-sandbox") {
    adapter = createTheJobsApiProvider({ sandbox: true }, deps);
  } else {
    const descriptor = findBuiltInProvider(id);
    if (!descriptor || descriptor.fixture)
      throw new Error("Unknown live provider: " + id);
    if (descriptor.credentialEnvVars.length) {
      const present = descriptor.credentialEnvVars.some((name) =>
        Boolean(process.env[name]),
      );
      if (!present)
        throw new Error(
          `Live ${id} check requires ${descriptor.credentialEnvVars.join(" or ")}.`,
        );
    }
    let options = {};
    if (id === "greenhouse") {
      const board = process.env.POROS_GREENHOUSE_BOARD;
      if (!board)
        throw new Error(
          "Live greenhouse check requires POROS_GREENHOUSE_BOARD.",
        );
      options = { boards: [board] };
    }
    adapter = descriptor.create(options, deps);
  }

  const page = await adapter.searchPage(
    { text: "engineer", filters: {} },
    { cursor: null, limit: 1, signal: AbortSignal.timeout(10000) },
  );
  if (page.errors.length)
    throw new Error("Live check failed (" + page.errors[0].code + ").");
  console.log(
    id +
      " live request succeeded, " +
      page.opportunities.length +
      " matching postings.",
  );
}

main(process.argv[2]).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
