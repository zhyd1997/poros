import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { collectGreenhouseRows } from "./greenhouse-map.js";
import {
  cleanText,
  fail,
  newPage,
  requestJson,
  type HttpDependencies,
} from "./http.js";

const configSchema = z.strictObject({
  boards: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).min(1),
});
const envelope = z.object({ jobs: z.array(z.unknown()) });

export const greenhouseCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: [],
};

function parseGreenhouseCursor(
  cursor: string | null,
  boards: string[],
): { board: string; afterId: number; index: number } | null {
  // A bare board token starts a board. A board:id cursor resumes its matches.
  const [token, after] = cursor?.split(":") ?? [];
  const afterId = after === undefined ? 0 : Number(after);
  const index = cursor === null ? 0 : boards.indexOf(token ?? "");
  if (
    after !== undefined &&
    (!Number.isSafeInteger(afterId) ||
      afterId <= 0 ||
      cursor !== token + ":" + afterId)
  )
    return null;
  const board = boards[index];
  if (!board) return null;
  return { board, afterId, index };
}

export function createGreenhouseProvider(
  config: unknown,
  deps: HttpDependencies = {},
): SearchProvider {
  const parsed = configSchema.safeParse(config);
  if (!parsed.success)
    throw new TypeError("Invalid Greenhouse board configuration");
  const boards = [...new Set(parsed.data.boards)];
  return {
    id: "greenhouse",
    capabilities: structuredClone(greenhouseCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      const cursor = parseGreenhouseCursor(ctx.cursor, boards);
      if (!cursor || !Number.isSafeInteger(ctx.limit) || ctx.limit < 1)
        return fail(page, "greenhouse", "invalid-request");
      const payload = await requestJson(
        "greenhouse",
        "https://boards-api.greenhouse.io/v1/boards/" +
          cursor.board +
          "/jobs?content=true",
        {},
        ctx,
        deps,
        page,
      );
      page.nextCursor = boards[cursor.index + 1] ?? null;
      if (page.errors.length) return page;
      const parsed = envelope.safeParse(payload);
      if (!parsed.success) return fail(page, "greenhouse", "invalid-response");
      collectGreenhouseRows(page, parsed.data.jobs, {
        board: cursor.board,
        afterId: cursor.afterId,
        terms: cleanText(query.text).toLowerCase().split(" "),
        retrievedAt: (deps.now?.() ?? new Date()).toISOString(),
        limit: ctx.limit,
      });
      return page;
    },
  };
}
