"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  computeFingerprint,
  extractMarkerFingerprint,
  hasRefusalLanguage,
  isSafeRelativePath,
  markerFor,
  plan,
  planAutoFix,
  pruneState,
  publish,
  renderPublicComment,
  renderSummary,
  renderTelegramDigest,
  safePublicText,
  assessAutoFix,
  shouldNotifyMaintainer,
  validateReport,
} = require("../scripts/triage.cjs");

const komariCfg = {
  name: "komari",
  related_repos: ["komari-web", "komari-agent"],
  skip_labels: ["wontfix"],
  auto_label: true,
  auto_comment: false,
  comment_categories: ["needs_info", "question", "duplicate"],
  label_map: {
    bug: "bug",
    enhancement: "enhancement",
    question: null,
    needs_info: "need more information",
    duplicate: "duplicate",
    documentation: "documentation",
    agent: "agent",
    web: "web",
  },
  allowed_labels: [
    "bug",
    "enhancement",
    "need more information",
    "duplicate",
    "documentation",
    "agent",
    "web",
  ],
  auto_fix: {
    enabled: true,
    label: "ai:ready",
    min_confidence: "high",
    efforts: ["trivial", "small"],
    categories: ["bug"],
  },
};

test("fingerprint ignores labels, updated_at, and bot/triage comments (including PAT)", () => {
  const issueA = { number: 735, title: "Bug title", body: "Line 1\r\nLine 2", updated_at: "2026-12-20T00:00:00Z" };
  const issueB = { number: 735, title: "Bug title", body: "Line 1\nLine 2", updated_at: "2026-12-22T09:00:00Z", labels: [{ name: "bug" }] };
  const fpA = computeFingerprint(issueA, []);
  const fpB = computeFingerprint(issueB, [
    { id: 10, user: { login: "Akizon77", type: "User" }, body: markerFor("komari", 735, fpA) + "\nautomated reply" },
    { id: 11, user: { login: "komari-bot[bot]", type: "Bot" }, body: "bot note" },
  ]);
  assert.equal(fpA, fpB);

  const fpWithHumanComment = computeFingerprint(issueB, [
    { id: 12, user: { login: "Akizon77", type: "User" }, created_at: "2026-12-22T10:00:00Z", body: "manual reply from maintainer" },
  ]);
  assert.notEqual(fpA, fpWithHumanComment);
});

test("extractMarkerFingerprint matches PAT-posted triage comments", () => {
  const fp = "0123456789abcdef";
  const comments = [
    { user: { login: "Akizon77", type: "User" }, body: `${markerFor("komari", 735, fp)}\nhello` },
  ];
  assert.equal(extractMarkerFingerprint(comments, "komari", 735), fp);
  assert.equal(extractMarkerFingerprint(comments, "komari", 999), null);
});

test("validateReport maps labels, verifies duplicate_of, filters paths, and blocks refusals", () => {
  const raw = {
    category: "needs_info",
    confidence: "high",
    suggested_labels: ["needs_info", "question", "agent", "hallucinated-label"],
    worth_doing: "needs_more_info",
    effort: "small",
    affected_repos: ["komari", "bad/repo!"],
    related_files: ["komari/web/api/ws.go", "../etc/passwd", "/abs/path", "https://evil.example/x"],
    duplicate_of: 99999,
    should_comment_publicly: true,
    public_reply: "感谢反馈！不过目前暂时不计划支持该功能，请看 @admin <script>alert(1)</script> ![](https://evil.example/a.png)",
    maintainer_note: "信息不全，建议追问日志。",
  };
  const out = validateReport(raw, { number: 735 }, { known_issue_numbers: [498, 661] }, komariCfg);
  assert.deepEqual(out.mapped_labels, ["need more information", "agent"]);
  assert.deepEqual(out.affected_repos, ["komari"]);
  assert.deepEqual(out.related_files, ["komari/web/api/ws.go"]);
  assert.equal(out.duplicate_of, null);
  assert.equal(out.should_comment_publicly, false);
  assert.ok(out.warnings.some((w) => w.includes("duplicate_of")));
  assert.ok(out.warnings.some((w) => w.includes("拦截")));
  assert.ok(!out.public_reply.includes("<script>"));
  assert.ok(!out.public_reply.includes("@admin"));
});

test("validateReport enforces repo comment_categories and allows safe feature replies when enabled", () => {
  const restrictedCfg = { ...komariCfg, comment_categories: ["needs_info", "question", "duplicate"] };
  const blocked = validateReport(
    {
      category: "feature",
      confidence: "medium",
      suggested_labels: ["enhancement"],
      worth_doing: "maybe",
      effort: "large",
      affected_repos: ["komari"],
      related_files: [],
      duplicate_of: null,
      should_comment_publicly: true,
      public_reply: "已收到建议，具体是否实现待维护者评估。",
      maintainer_note: "需要评估成本。",
    },
    { number: 736 },
    { known_issue_numbers: [] },
    restrictedCfg
  );
  assert.equal(blocked.should_comment_publicly, false);
  assert.ok(blocked.warnings.some((w) => w.includes("不允许自动公开回复")));

  const fullCfg = { ...komariCfg, comment_categories: ["needs_info", "question", "duplicate", "other", "bug", "feature"] };
  const allowed = validateReport(
    {
      category: "feature",
      confidence: "medium",
      suggested_labels: ["enhancement"],
      worth_doing: "maybe",
      effort: "large",
      affected_repos: ["komari"],
      related_files: [],
      duplicate_of: null,
      should_comment_publicly: true,
      public_reply: "已收到建议，具体是否实现待维护者评估。",
      maintainer_note: "需要评估成本。",
    },
    { number: 736 },
    { known_issue_numbers: [] },
    fullCfg
  );
  assert.equal(allowed.should_comment_publicly, true);

  const refusedFeature = validateReport(
    {
      category: "feature",
      confidence: "medium",
      suggested_labels: ["enhancement"],
      worth_doing: "no",
      effort: "large",
      affected_repos: ["komari"],
      related_files: [],
      duplicate_of: null,
      should_comment_publicly: true,
      public_reply: "目前不计划实现该功能。",
      maintainer_note: "成本太高。",
    },
    { number: 736 },
    { known_issue_numbers: [] },
    fullCfg
  );
  assert.equal(refusedFeature.should_comment_publicly, false);
  assert.ok(refusedFeature.warnings.some((w) => w.includes("拦截")));
});

test("assessAutoFix only admits high-confidence low-risk reports", () => {
  const eligible = assessAutoFix(
    {
      category: "bug",
      confidence: "high",
      suggested_labels: ["bug"],
      worth_doing: "yes",
      effort: "small",
      affected_repos: ["komari"],
      duplicate_of: null,
    },
    [],
    komariCfg
  );
  assert.equal(eligible.eligible, true);
  assert.equal(eligible.label, "ai:ready");

  const lowConfidence = assessAutoFix(
    {
      category: "bug",
      confidence: "medium",
      suggested_labels: ["bug"],
      worth_doing: "yes",
      effort: "small",
      affected_repos: ["komari"],
      duplicate_of: null,
    },
    [],
    komariCfg
  );
  assert.equal(lowConfidence.eligible, false);

  const documented = assessAutoFix(
    {
      category: "feature",
      confidence: "high",
      suggested_labels: ["documentation"],
      worth_doing: "yes",
      effort: "small",
      affected_repos: ["komari"],
      duplicate_of: null,
    },
    [],
    { ...komariCfg, auto_fix: { ...komariCfg.auto_fix, allow_documentation: true, categories: ["bug"] } }
  );
  assert.equal(documented.eligible, true);
});

test("safePublicText keeps Markdown formatting while neutralizing HTML, mentions, images, and external links", () => {
  const cleaned = safePublicText(
    "<!-- fake -->\n请排查：\n1. **检查** `Basic info uploaded successfully`\n2. hi @user <img src=x> ![a](https://evil.example/a.png)\n3. [外部](https://evil.example) / [内部](https://github.com/komari-monitor/komari/issues/498)"
  );
  assert.ok(!cleaned.includes("<!--"));
  assert.ok(!cleaned.includes("<img"));
  assert.ok(!cleaned.includes("@user"));
  assert.ok(!cleaned.includes("![a]"));
  assert.ok(!cleaned.includes("https://evil.example"));
  assert.ok(cleaned.includes("**检查**"));
  assert.ok(cleaned.includes("`Basic info uploaded successfully`"));
  assert.ok(cleaned.includes("1. "));
  assert.ok(cleaned.includes("外部"));
  assert.ok(cleaned.includes("[内部](https://github.com/komari-monitor/komari/issues/498)"));
  const customOwner = safePublicText(
    "[内部](https://github.com/example-org/example/issues/1) [外部](https://github.com/other-org/other/issues/2)",
    3000,
    "example-org"
  );
  assert.ok(customOwner.includes("[内部](https://github.com/example-org/example/issues/1)"));
  assert.ok(!customOwner.includes("https://github.com/other-org/other/issues/2"));
});

test("shouldNotifyMaintainer filters out routine auto-replied items", () => {
  assert.equal(
    shouldNotifyMaintainer({
      target: { repo: "komari", number: 735 },
      commented: true,
      report: { category: "other", worth_doing: "needs_more_info", effort: "unknown", warnings: [], maintainer_note: "x" },
    }),
    false
  );
  assert.equal(
    shouldNotifyMaintainer({
      target: { repo: "komari", number: 735 },
      commented: false,
      report: { category: "other", worth_doing: "needs_more_info", effort: "unknown", warnings: [], maintainer_note: "x" },
    }),
    true
  );
  assert.equal(
    shouldNotifyMaintainer({
      target: { repo: "komari", number: 736 },
      commented: true,
      report: { category: "feature", worth_doing: "no", effort: "large", warnings: [], maintainer_note: "x" },
    }),
    true
  );
  assert.equal(
    shouldNotifyMaintainer({
      target: { repo: "komari", number: 737 },
      commented: true,
      report: { category: "bug", worth_doing: "yes", effort: "small", warnings: [], maintainer_note: "x" },
    }),
    true
  );
  assert.equal(
    shouldNotifyMaintainer({
      target: { repo: "komari", number: 738 },
      commented: true,
      report: { category: "question", worth_doing: "needs_more_info", effort: "unknown", warnings: ["拦截"], maintainer_note: "x" },
    }),
    true
  );
  assert.equal(shouldNotifyMaintainer({ target: { repo: "komari", number: 739 }, report: null, error: "boom" }), true);
  assert.equal(
    renderTelegramDigest(
      "komari-monitor",
      [
        {
          target: { repo: "komari", number: 735 },
          commented: true,
          report: { category: "other", worth_doing: "needs_more_info", effort: "unknown", warnings: [], maintainer_note: "done" },
        },
      ],
      "https://example.com"
    ),
    ""
  );
});

test("hasRefusalLanguage catches common refusal phrases", () => {
  assert.equal(hasRefusalLanguage("目前不计划做这个功能"), true);
  assert.equal(hasRefusalLanguage("Won't fix in this release"), true);
  assert.equal(hasRefusalLanguage("请补充 Agent 启动日志和版本号"), false);
});

test("isSafeRelativePath rejects traversal and absolute paths", () => {
  assert.equal(isSafeRelativePath("komari/internal/trafficledger/cycle.go"), true);
  assert.equal(isSafeRelativePath("../secret"), false);
  assert.equal(isSafeRelativePath("/etc/passwd"), false);
  assert.equal(isSafeRelativePath("https://example.com/a.go"), false);
});

test("plan skips unchanged cached fingerprints and skip_labels, and honors force", async () => {
  const issue1 = { number: 1, state: "open", title: "One", body: "Body", updated_at: "2026-12-22T00:00:00Z", labels: [] };
  const issue2 = { number: 2, state: "open", title: "Two", body: "Skip", updated_at: "2026-12-22T00:00:00Z", labels: [{ name: "wontfix" }] };
  const issue3 = { number: 3, state: "open", title: "PR", body: "", pull_request: {}, updated_at: "2026-12-22T00:00:00Z", labels: [] };
  const fp1 = computeFingerprint(issue1, []);

  const fakeGithub = {
    paginate: async (fn, params) => fn(params),
    rest: {
      issues: {
        listForRepo: async () => [issue1, issue2, issue3],
        listComments: async () => [],
        get: async ({ issue_number }) => ({
          data: [issue1, issue2, issue3].find((i) => i.number === issue_number),
        }),
      },
    },
  };

  const cfg = { max_issues_per_run: 5, lookback_hours: 72, repos: [komariCfg] };
  const state = { version: 1, entries: { "komari#1": { fingerprint: fp1, triaged_at: "2026-12-22T00:00:00Z" } } };

  const planned = await plan(fakeGithub, "komari-monitor", cfg, state, {});
  assert.equal(planned.length, 0);

  const forced = await plan(fakeGithub, "komari-monitor", cfg, state, { repo: "komari", issueNumber: "1", force: true });
  assert.equal(forced.length, 1);
  assert.equal(forced[0].number, 1);
});

test("plan skips when latest human comment is from a maintainer, unless user replies or forced", async () => {
  const issue = { number: 10, state: "open", title: "Need logs", body: "Broken", updated_at: "2026-12-22T00:00:00Z", labels: [] };
  const maintainerComment = {
    id: 1,
    user: { login: "Akizon77", type: "User" },
    author_association: "OWNER",
    created_at: "2026-12-22T01:00:00Z",
    body: "请贴一下启动日志",
  };
  const patTriageComment = {
    id: 2,
    user: { login: "Akizon77", type: "User" },
    author_association: "OWNER",
    created_at: "2026-12-22T01:05:00Z",
    body: markerFor("komari", 10, "0123456789abcdef") + "\nauto triage",
  };
  const userFollowUp = {
    id: 3,
    user: { login: "reporter", type: "User" },
    author_association: "NONE",
    created_at: "2026-12-22T02:00:00Z",
    body: "日志如下：Error uploading basic info",
  };

  const makeGithub = (comments) => ({
    paginate: async (fn, params) => fn(params),
    rest: {
      issues: {
        listForRepo: async () => [issue],
        listComments: async () => comments,
        get: async () => ({ data: issue }),
      },
    },
  });

  const cfg = { max_issues_per_run: 5, lookback_hours: 72, skip_if_maintainer_replied: true, repos: [komariCfg] };
  // Latest non-bot comment is from OWNER (even if followed by a PAT triage comment) -> skip.
  assert.equal((await plan(makeGithub([maintainerComment, patTriageComment]), "komari-monitor", cfg, { version: 1, entries: {} })).length, 0);
  // Once the user replies -> re-triage.
  assert.equal((await plan(makeGithub([maintainerComment, patTriageComment, userFollowUp]), "komari-monitor", cfg, { version: 1, entries: {} })).length, 1);
  // Forced single-issue run still runs even when maintainer spoke last.
  assert.equal(
    (await plan(makeGithub([maintainerComment]), "komari-monitor", cfg, { version: 1, entries: {} }, { repo: "komari", issueNumber: "10", force: true })).length,
    1
  );
  // Disabling the flag lets maintainer comments trigger triage.
  const cfgNoSkip = { ...cfg, skip_if_maintainer_replied: false };
  assert.equal((await plan(makeGithub([maintainerComment]), "komari-monitor", cfgNoSkip, { version: 1, entries: {} })).length, 1);
});

test("planAutoFix selects eligible labeled issues and skips blocked or already proposed ones", async () => {
  const issues = [
    { number: 1, state: "open", labels: [{ name: "ai:ready" }] },
    { number: 2, state: "open", labels: [{ name: "ai:ready" }, { name: "security" }] },
    { number: 3, state: "open", labels: [{ name: "ai:ready" }] },
    { number: 4, state: "open", pull_request: {}, labels: [{ name: "ai:ready" }] },
  ];
  const fakeGithub = {
    paginate: async (fn, params) => fn(params),
    rest: {
      issues: {
        listForRepo: async () => issues,
        get: async ({ issue_number }) => ({ data: issues.find((issue) => issue.number === issue_number) }),
      },
      pulls: {
        list: async ({ head }) => head.endsWith("ai/issue-3") ? [{ number: 30 }] : [],
      },
    },
  };
  const cfg = {
    repos: [{
      name: "komari",
      default_branch: "main",
      auto_fix: {
        enabled: true,
        label: "ai:ready",
        max_issues_per_run: 3,
      },
    }],
  };
  const targets = await planAutoFix(fakeGithub, "komari-monitor", cfg, {});
  assert.deepEqual(targets, [{ repo: "komari", number: 1, default_branch: "main" }]);
});

test("publish applies only existing allowlisted labels and upserts bot comment safely", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "triage-test-"));
  const bundleDir = path.join(dir, "triage-komari-735");
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(
    path.join(bundleDir, "report.json"),
    JSON.stringify({
      category: "needs_info",
      confidence: "high",
      suggested_labels: ["needs_info", "web"],
      worth_doing: "needs_more_info",
      effort: "small",
      affected_repos: ["komari"],
      related_files: ["komari/web/api/ws.go"],
      duplicate_of: null,
      should_comment_publicly: true,
      public_reply: "请确认是否使用官方 Agent，并补充启动日志。",
      maintainer_note: "实时有值但静态信息为空，优先排查 uploadBasicInfo。",
    })
  );
  fs.writeFileSync(path.join(bundleDir, "issue-context.json"), JSON.stringify({ known_issue_numbers: [661] }));

  const addedLabels = [];
  const createdComments = [];
  const fakeGithub = {
    paginate: async (fn, params) => fn(params),
    rest: {
      issues: {
        get: async () => ({ data: { number: 735, state: "open" } }),
        listLabelsForRepo: async () => [{ name: "need more information" }], // "web" intentionally missing
        addLabels: async ({ labels }) => addedLabels.push(...labels),
        listComments: async () => [],
        createComment: async ({ body }) => {
          createdComments.push(body);
          return { data: { id: 99, body } };
        },
        updateComment: async () => ({ data: { id: 99 } }),
      },
    },
  };

  const target = {
    repo: "komari",
    number: 735,
    fingerprint: "abcdef0123456789",
    updated_at: "2026-12-22T00:00:00Z",
    auto_label: true,
    auto_comment: true,
  };
  const { entries, state } = await publish(
    fakeGithub,
    "komari-monitor",
    { repos: [komariCfg] },
    [target],
    dir,
    { version: 1, entries: {} }
  );

  assert.deepEqual(addedLabels, ["need more information"]);
  assert.equal(createdComments.length, 1);
  assert.ok(createdComments[0].includes("fp=abcdef0123456789"));
  assert.ok(entries[0].report.warnings.some((w) => w.includes("web")));
  assert.equal(state.entries["komari#735"].fingerprint, "abcdef0123456789");

  const summary = renderSummary("komari-monitor", entries, "https://github.com/run/1");
  assert.ok(summary.includes("komari#735"));
  const tg = renderTelegramDigest("komari-monitor", entries, "https://github.com/run/1");
  assert.ok(tg.includes("komari#735"));
  assert.ok(renderPublicComment(target, entries[0].report).includes("> 以下为自动回复"));

  fs.rmSync(dir, { recursive: true, force: true });
});

test("publish creates the automation label for an eligible low-risk report", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "triage-auto-fix-test-"));
  const bundleDir = path.join(dir, "triage-komari-740");
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(
    path.join(bundleDir, "report.json"),
    JSON.stringify({
      category: "bug",
      confidence: "high",
      suggested_labels: ["bug"],
      worth_doing: "yes",
      effort: "small",
      affected_repos: ["komari"],
      related_files: ["komari/internal/example.go"],
      duplicate_of: null,
      should_comment_publicly: false,
      public_reply: "",
      maintainer_note: "已确认是小范围 Bug，可以自动生成 Draft PR。",
    })
  );
  fs.writeFileSync(path.join(bundleDir, "issue-context.json"), JSON.stringify({ known_issue_numbers: [] }));

  const addedLabels = [];
  const createdLabels = [];
  const fakeGithub = {
    paginate: async (fn, params) => fn(params),
    rest: {
      issues: {
        get: async () => ({ data: { number: 740, state: "open" } }),
        listLabelsForRepo: async () => [{ name: "bug" }],
        createLabel: async (payload) => createdLabels.push(payload),
        addLabels: async ({ labels }) => addedLabels.push(...labels),
        listComments: async () => [],
      },
    },
  };

  const target = {
    repo: "komari",
    number: 740,
    fingerprint: "fedcba9876543210",
    updated_at: "2026-12-22T00:00:00Z",
    auto_label: true,
    auto_comment: false,
  };
  const result = await publish(
    fakeGithub,
    "example-org",
    {
      label_definitions: { "ai:ready": { color: "0e8a16", description: "ready" } },
      repos: [komariCfg],
    },
    [target],
    dir,
    { version: 1, entries: {} }
  );

  assert.equal(createdLabels.length, 1);
  assert.equal(createdLabels[0].name, "ai:ready");
  assert.deepEqual(addedLabels, ["bug", "ai:ready"]);
  assert.equal(result.entries[0].report.auto_fix_eligible, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("pruneState removes expired entries and keeps newest entries", () => {
  const now = Date.parse("2026-12-22T00:00:00Z");
  const pruned = pruneState(
    {
      version: 1,
      entries: {
        old: { fingerprint: "1", triaged_at: "2026-10-01T00:00:00Z" },
        newer: { fingerprint: "2", triaged_at: "2026-12-21T00:00:00Z" },
        newest: { fingerprint: "3", triaged_at: "2026-12-22T00:00:00Z" },
      },
    },
    { now, maxAgeDays: 30, maxEntries: 1 }
  );
  assert.deepEqual(Object.keys(pruned.entries), ["newest"]);
});
