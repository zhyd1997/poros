import test from "node:test";
import assert from "node:assert/strict";
import { classifyCandidate, publicUrl } from "@workspace/providers";

test("deterministic candidate classifier distinguishes all 9 opportunity and non-opportunity categories", () => {
  const check = (url, title, text = "") =>
    classifyCandidate({ url: new URL(url), title, text });

  assert.equal(
    check(
      "https://boards.greenhouse.io/acme/jobs/123",
      "Senior Backend Engineer",
    ).kind,
    "job-posting",
  );
  assert.equal(
    check(
      "https://careers.acme.com/jobs/staff-frontend-engineer",
      "Staff Frontend Engineer",
    ).kind,
    "job-posting",
  );
  assert.equal(
    check(
      "https://news.ycombinator.com/item?id=999",
      "Acme (YC S24) is hiring a Senior Systems Engineer",
      "Remote full-time role",
    ).kind,
    "recruitment-post",
  );
  assert.equal(
    check(
      "https://reddit.com/r/forhire/comments/abc/hiring_react_dev/",
      "[Hiring] Freelance React Developer for 3-month contract",
      "$80/hour freelance gig",
    ).kind,
    "freelance-opportunity",
  );
  assert.equal(
    check(
      "https://reddit.com/r/forhire/comments/def/for_hire_react_dev/",
      "[For Hire] Senior React Developer available",
      "Looking for freelance work",
    ).kind,
    "unrelated",
  );
  assert.equal(
    check(
      "https://github.com/org/repo/issues/10",
      "Implement dark mode",
      "Users want a dark theme.",
    ).kind,
    "unrelated",
  );
  assert.equal(
    check(
      "https://github.com/org/repo/issues/11",
      "Bounty $800: Implement OAuth PKCE",
      "Reward $800 USD via Algora upon PR merge.",
    ).kind,
    "bounty",
  );
  assert.equal(
    check(
      "https://github.com/org/repo/discussions/22",
      "Paid Open Source Fellowship 2026",
      "Open source grant program with $6,000 stipend for contributors.",
    ).kind,
    "paid-open-source",
  );
  assert.equal(
    check("https://wellfound.com/jobs", "Remote Frontend Jobs").kind,
    "listing-page",
  );
  assert.equal(
    check("https://acme.com/careers", "Careers at Acme").kind,
    "career-landing-page",
  );
  assert.equal(
    check(
      "https://example.org/post/2026",
      "Senior Engineer",
      "Competitive salary $150,000",
    ).kind,
    "uncertain",
  );
  assert.equal(
    check(
      "https://job-boards.greenhouse.io.evil.example/acme/jobs/1",
      "Senior Frontend Engineer",
    ).kind,
    "unrelated",
  );

  // publicUrl preserves functional query params and strips only tracking params.
  assert.equal(
    publicUrl(
      "https://careers.acme.com/apply?req=42&lang=en&utm_source=exa&gclid=abc#top",
    )?.href,
    "https://careers.acme.com/apply?req=42&lang=en",
  );
});

test("candidate classifier rejects aggregate recruitment pages, bounty directories, and company-wide announcements", () => {
  const check = (url, title, text = "") =>
    classifyCandidate({ url: new URL(url), title, text });

  // HN monthly Who is hiring? thread
  const hnMonthly = check(
    "https://news.ycombinator.com/item?id=42000001",
    "Ask HN: Who is hiring? (April 2026)",
    "Please state the job location. Remote Senior Frontend Engineer, Backend Developer.",
  );
  assert.equal(hnMonthly.accepted, false);
  assert.equal(hnMonthly.kind, "listing-page");

  // Recruitment megathreads (EN & ZH)
  assert.equal(
    check(
      "https://reddit.com/r/cscareerquestions/comments/xyz/monthly_hiring_megathread/",
      "April 2026 Hiring Megathread",
      "Post open Senior Engineer roles here. We are hiring!",
    ).accepted,
    false,
  );
  assert.equal(
    check(
      "https://www.v2ex.com/t/1099001",
      "2026年5月远程招聘汇总贴",
      "本帖汇总各公司前端工程师、后端开发岗位招聘信息",
    ).accepted,
    false,
  );

  // Job board category / listing pages
  assert.equal(
    check(
      "https://remoteok.com/remote-jobs/remote-react-jobs",
      "Remote React Jobs",
      "Browse 120+ remote React developer jobs",
    ).accepted,
    false,
  );
  assert.equal(
    check(
      "https://careers.acme.com/jobs/engineering",
      "Engineering Jobs at Acme",
      "Explore all open engineering roles across our teams.",
    ).accepted,
    false,
  );

  // Company-wide hiring announcement without a specific role
  assert.equal(
    check(
      "https://blog.acme.com/posts/we-are-hiring-2026",
      "We're hiring across Engineering, Product, and Design!",
      "Acme raised Series B and is hiring across multiple teams and roles.",
    ).accepted,
    false,
  );

  // Bounty directories
  const algoraDir = check(
    "https://algora.io/acme/bounties",
    "Acme Open Bounties | Algora",
    "$25,000 in total active bounties across open issues.",
  );
  assert.equal(algoraDir.accepted, false);
  assert.equal(algoraDir.kind, "listing-page");
});

test("candidate classifier distinguishes paid OSS/bounties, uncertain compensation, unpaid issues, discussions, and closed tasks", () => {
  const check = (url, title, text = "") =>
    classifyCandidate({ url: new URL(url), title, text });

  // Explicitly paid bounty on bounty platform detail page
  const paidAlgora = check(
    "https://algora.io/challenges/acme/123",
    "Implement WebAuthn passkeys",
    "Bounty reward: $1,500 USD upon PR merge.",
  );
  assert.equal(paidAlgora.accepted, true);
  assert.equal(paidAlgora.kind, "bounty");

  // Bounty host or keyword alone without explicit monetary amount -> uncertain (NOT confirmed paid!)
  const noAmountAlgora = check(
    "https://algora.io/challenges/acme/124",
    "Add OAuth2 PKCE support",
    "Open bounty task on Algora, reward details TBD.",
  );
  assert.equal(noAmountAlgora.accepted, false);
  assert.equal(noAmountAlgora.kind, "uncertain");
  assert.equal(noAmountAlgora.confidence, "unknown");

  const ghTbdBounty = check(
    "https://github.com/org/repo/issues/55",
    "Bounty: Add streaming SSR support",
    "Bounty available for this feature, compensation TBD.",
  );
  assert.equal(ghTbdBounty.accepted, false);
  assert.equal(ghTbdBounty.kind, "uncertain");

  // Explicitly unpaid issue (even if it mentions another dollar amount)
  const unpaid = check(
    "https://github.com/org/repo/issues/56",
    "Add dark mode theme",
    "Note: this is an unpaid issue with no bounty (unlike our $500 security bounty).",
  );
  assert.equal(unpaid.accepted, false);
  assert.equal(unpaid.kind, "unrelated");

  // General bounty discussion
  const discussion = check(
    "https://github.com/org/repo/discussions/57",
    "RFC: Should we introduce a $1,000 bounty program?",
    "Let's discuss bounty policy and how bounties work for contributors.",
  );
  assert.equal(discussion.accepted, false);
  assert.equal(discussion.kind, "unrelated");

  // Closed/awarded/completed bounty
  const closedBounty = check(
    "https://github.com/org/repo/issues/58",
    "[Closed] Bounty $1,500: Implement WebAuthn",
    "Bounty awarded and completed via Algora.",
  );
  assert.equal(closedBounty.accepted, false);
});
