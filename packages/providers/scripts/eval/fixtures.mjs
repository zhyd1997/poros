export const instant = "2026-12-23T12:00:00Z";
const job = (id, title, text = "", extra = {}) => ({
  url: "https://boards.greenhouse.io/example/jobs/" + id,
  title,
  text,
  ...extra,
});
const frontend = job(
  101,
  "Frontend Engineer",
  "Remote. React Next.js TypeScript. UTC+8.",
);
const restricted = job(102, "Frontend Engineer", "Remote US only.");
const sales = job(103, "Sales Manager");
const full = job(104, "Full Stack Engineer", "React Next.js TypeScript");
const sg = job(105, "Software Engineer", "Singapore");
const eu = job(106, "Software Engineer", "Germany");
const fresh = job(107, "Software Engineer", "Posted on 2026-12-22");
const stale = job(108, "Software Engineer", "Posted on 2025-11-21");
const closed = job(109, "Frontend Engineer", "This position has been filled.");
const zh = job(110, "前端工程师", "远程工作 React");
const unknown = job(111, "Frontend Engineer", "APAC team");
const seed = {
  url: "https://boards.greenhouse.io/example",
  title: "Open positions",
};
const direct = job(112, "Frontend Engineer", "Apply now");
const bounty = {
  url: "https://github.com/example/repo/issues/12",
  title: "Bounty: fix React bug",
  text: "Paid open source bounty $500",
};
const unpaid = {
  ...bounty,
  url: bounty.url + "3",
  title: "Volunteer wanted",
  text: "Unpaid volunteer",
};
export const summaries = new Map([
  [
    frontend.url,
    {
      geoRestrictions: ["CN"],
      remoteEligible: true,
      company: "Example",
      salary: { min: 70000, max: 90000, currency: "USD", period: "year" },
    },
  ],
  [restricted.url, { remoteEligible: true, geoRestrictions: ["US"] }],
  [sg.url, { locations: ["Singapore"] }],
  [eu.url, { locations: ["Germany"], visaSponsorship: true }],
  [fresh.url, { publishedAt: "2026-12-22" }],
  [zh.url, { remoteEligible: true }],
]);
export const children = new Map([[seed.url, [direct, closed]]]);
// Grades 0 (negative), 1 (useful), 2 (strong). Include unseen positives.
function scenario(
  name,
  query,
  rows,
  grades,
  filters = {},
  preferences = {},
  duplicate = false,
) {
  return {
    name,
    request: { query, filters, preferences },
    rows,
    duplicate,
    labels: new Map(
      [...rows, ...rows.flatMap((row) => children.get(row.url) ?? [])].map(
        (row, i) => [row.url, grades[i]],
      ),
    ),
  };
}
export const cases = [
  scenario(
    "mainland",
    "Frontend Engineer",
    [frontend, restricted, sales],
    [2, 0, 0],
    { remote: true, geoRestrictions: ["CN"] },
  ),
  scenario("stack", "Full Stack", [frontend, full, sales], [1, 2, 0], {
    includeKeywords: ["React", "Next.js", "TypeScript"],
  }),
  scenario(
    "utc8",
    "Engineer",
    [frontend, sg, sales],
    [2, 1, 0],
    {},
    { timezones: ["UTC+8"] },
  ),
  scenario("singapore", "Software Engineer", [sg, eu, sales], [2, 0, 0], {
    locations: ["Singapore"],
  }),
  scenario("visa", "Software Engineer", [eu, sg, sales], [2, 0, 0], {
    locations: ["Germany"],
    visaSponsorship: true,
  }),
  scenario("48h", "Software Engineer", [fresh, stale, sales], [2, 0, 0], {
    publishedFrom: "2026-12-21T12:00:00Z",
    publishedUntil: instant,
  }),
  scenario(
    "direct",
    "Frontend Engineer",
    [seed, frontend, sales],
    [0, 2, 0, 2, 0],
  ),
  scenario("bounty", "React", [bounty, unpaid, sales], [2, 0, 0], {
    employmentTypes: ["paid-open-source"],
  }),
  scenario(
    "duplicates",
    "Frontend Engineer",
    [frontend, full, sales],
    [2, 1, 0],
    {},
    {},
    true,
  ),
  scenario(
    "noise",
    "Frontend Engineer",
    [
      closed,
      {
        ...closed,
        url: closed.url + "9",
        text: "Applications are closed. Job expired.",
      },
      sales,
      frontend,
    ],
    [0, 0, 0, 2],
  ),
  scenario("restricted", "Frontend Engineer", [restricted, frontend], [0, 2], {
    geoRestrictions: ["China"],
  }),
  scenario(
    "ambiguous",
    "Frontend Engineer",
    [unknown, frontend, sales],
    [0, 2, 0],
    { remote: true, unknownPolicy: "include" },
  ),
  scenario("bilingual", "React", [zh, frontend, sales], [2, 1, 0], {
    includeKeywords: ["React"],
  }),
];
