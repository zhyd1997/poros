import {
  createExaProvider,
  createGreenhouseProvider,
  environmentCredentialResolver,
} from "@workspace/providers";

async function main(id) {
  let adapter;
  if (id === "exa") {
    if (!process.env.EXA_API_KEY)
      throw Error("Live Exa check requires EXA_API_KEY.");
    adapter = createExaProvider(
      {},
      { resolveCredential: environmentCredentialResolver(process.env) },
    );
  } else if (id === "greenhouse") {
    const board = process.env.POROS_GREENHOUSE_BOARD;
    if (!board)
      throw Error("Live Greenhouse check requires POROS_GREENHOUSE_BOARD.");
    adapter = createGreenhouseProvider({ boards: [board] });
  } else throw Error("Select exa or greenhouse for the live check.");
  const page = await adapter.searchPage(
    { text: "engineer", filters: {} },
    { cursor: null, limit: 1, signal: AbortSignal.timeout(10000) },
  );
  if (page.errors.length)
    throw Error("Live check failed (" + page.errors[0].code + ").");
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
