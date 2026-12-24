export function makeExaResponse(_scopeTag, urls) {
  return new Response(
    JSON.stringify({
      results: urls.map((u) => ({
        title: u.title,
        url: u.url,
        publishedDate: "2026-12-05T12:00:00.000Z",
        text: u.text,
      })),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

export function makeFirecrawlResponse(urls) {
  return new Response(
    JSON.stringify({
      success: true,
      data: {
        web: urls.map((u) => ({
          title: u.title,
          url: u.url,
          description: u.text,
        })),
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}
