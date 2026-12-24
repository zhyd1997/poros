import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createPorosMcpServer } from "../dist/server.js";

export async function connectInMemoryMcp(runtime, getCallContext) {
  const handler = createMcpHandler(
    () => createPorosMcpServer({ runtime, getCallContext }),
    { legacy: "stateless", responseMode: "sse", keepAliveMs: 0 },
  );
  const transport = new StreamableHTTPClientTransport(
    new URL("https://poros-mcp.test/mcp"),
    { fetch: (input, init) => handler.fetch(new Request(input, init)) },
  );
  const client = new Client({
    name: "v033-cross-agent-test",
    version: "0.3.3",
  });
  await client.connect(transport);
  return {
    client,
    async close() {
      await client.close();
      await handler.close();
    },
  };
}

export function makeRichJoboRecords(count) {
  const items = [];
  for (let i = 0; i < count; i++) {
    items.push({
      id: `jobo-${i + 1}`,
      title:
        i % 2 === 0
          ? `Senior AI Platform Engineer #${i + 1} (Remote)`
          : `高级 TypeScript 全栈工程师 #${i + 1}（远程办公 · 亚太时区）`,
      company: {
        name: i % 2 === 0 ? `Acme Cloud ${i + 1}` : `星河科技 ${i + 1}`,
      },
      locations: [
        {
          location: i % 2 === 0 ? "Remote - Worldwide" : "远程 / 新加坡 / 上海",
          country: i % 2 === 0 ? "United States" : "Singapore",
        },
      ],
      workplace_type: "Remote",
      employment_type: "Full-time",
      date_posted: "2026-12-07T08:00:00Z",
      listing_url: `https://jobs.example.com/roles/jobo-${i + 1}`,
      apply_url: `https://jobs.example.com/apply/jobo-${i + 1}`,
      description: `${"Build distributed LLM systems, Rust & TypeScript services, and real-time search pipelines. ".repeat(14)}支持远程办公与灵活时区。`,
    });
  }
  return items;
}
