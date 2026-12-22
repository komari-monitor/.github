"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MARKER_PREFIX = "<!-- komari-issue-triage:v1:";
const VALID_CATEGORIES = new Set(["bug", "feature", "question", "duplicate", "needs_info", "other"]);
const VALID_CONFIDENCE = new Set(["high", "medium", "low"]);
const VALID_SEMANTIC_LABELS = new Set([
  "bug",
  "enhancement",
  "question",
  "needs_info",
  "duplicate",
  "documentation",
  "agent",
  "web",
]);
const VALID_WORTH_DOING = new Set(["yes", "maybe", "no", "needs_more_info"]);
const VALID_EFFORT = new Set(["trivial", "small", "medium", "large", "unknown"]);
const DEFAULT_COMMENT_CATEGORIES = ["needs_info", "question", "duplicate"];
const MAINTAINER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const DEFAULT_AUTO_FIX_LABEL = "ai:ready";

// Hard guardrail: even if prompt injection or model drift produces refusal text,
// never auto-publish a rejection or issue-closing promise on behalf of maintainers.
const REFUSAL_PATTERNS = [
  /暂时不(做|计划|考虑|支持|实现)/u,
  /目前不(做|计划|考虑|支持|实现)/u,
  /不计划(实现|支持|做|添加)/u,
  /不打算(实现|支持|做|添加)/u,
  /暂不(实现|支持|做|添加)/u,
  /关闭(此|该|这个)?\s*issue/iu,
  /\bwon'?t\s*fix\b/i,
  /\bnot\s*planned\b/i,
  /\bclosing\s+this\s+issue\b/i,
];

function sha256Short(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 16);
}

function normalizeText(text) {
  return String(text || "").replace(/\r\n?/g, "\n").trim();
}

function isTriageComment(comment) {
  return typeof comment?.body === "string" && comment.body.includes(MARKER_PREFIX);
}

function isBotComment(comment) {
  const login = comment?.user?.login || "";
  return comment?.user?.type === "Bot" || login.endsWith("[bot]") || isTriageComment(comment);
}

function markerFor(repo, number, fp) {
  return `${MARKER_PREFIX}repo=${repo}:issue=${number}:fp=${fp} -->`;
}

function markerPrefixForIssue(repo, number) {
  return `${MARKER_PREFIX}repo=${repo}:issue=${number}:`;
}

function extractMarkerFingerprint(comments, repo, number) {
  const prefix = markerPrefixForIssue(repo, number);
  const pattern = new RegExp(`fp=([a-f0-9]{16})\\s*-->`);
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const c = comments[i];
    if (!isBotComment(c) || typeof c.body !== "string") continue;
    if (!c.body.includes(prefix)) continue;
    const match = pattern.exec(c.body);
    if (match) return match[1];
  }
  return null;
}

function isMaintainerReply(comment) {
  return MAINTAINER_ASSOCIATIONS.has(comment?.author_association);
}

function lastHumanComment(comments = []) {
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    if (!isBotComment(comments[i])) return comments[i];
  }
  return null;
}

// Content fingerprint excludes labels, assignees, issue.updated_at, and bot comments
// so bot actions (labeling or posting/updating a triage comment) never trigger loops.
function computeFingerprint(issue, comments = []) {
  const humanComments = comments
    .filter((c) => !isBotComment(c))
    .map((c) => [c.id ?? 0, c.updated_at || c.created_at || "", sha256Short(normalizeText(c.body))]);
  const canonical = JSON.stringify({
    title: normalizeText(issue.title),
    body: normalizeText(issue.body),
    human_comments: humanComments,
  });
  return sha256Short(canonical);
}

function stateKey(repo, number) {
  return `${repo}#${number}`;
}

function loadState(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (raw && typeof raw === "object" && raw.entries && typeof raw.entries === "object") {
      return raw;
    }
  } catch {
    // Missing or corrupt cache starts fresh safely.
  }
  return { version: 1, entries: {} };
}

function pruneState(state, { now = Date.now(), maxAgeDays = 30, maxEntries = 500 } = {}) {
  const cutoff = now - maxAgeDays * 86400_000;
  const kept = Object.entries(state.entries || {}).filter(([, value]) => {
    const ts = Date.parse(value?.triaged_at || "");
    return Number.isFinite(ts) && ts >= cutoff;
  });
  kept.sort((a, b) => Date.parse(b[1].triaged_at) - Date.parse(a[1].triaged_at));
  const entries = Object.fromEntries(kept.slice(0, maxEntries));
  return { version: 1, entries };
}

function saveState(filePath, state) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const pruned = pruneState(state);
  fs.writeFileSync(filePath, JSON.stringify(pruned, null, 2) + "\n", "utf8");
}

function safePublicText(text, maxLen = 3000, allowedGitHubOwner = "komari-monitor") {
  const ownerPattern = String(allowedGitHubOwner || "komari-monitor").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const allowedGitHubURL = new RegExp(`^https://github\\.com/${ownerPattern}(?:/|$)`, "i");
  return normalizeText(text)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/</g, "&lt;")
    .replace(/@/g, "＠")
    // Block external Markdown image embeds while preserving normal punctuation.
    .replace(/!\[/g, "！[")
    // Allow only links to the configured GitHub owner; unwrap other links to plain label text.
    .replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g, (full, label, url) => {
      if (allowedGitHubURL.test(url)) {
        return `[${label}](${url})`;
      }
      return label;
    })
    .slice(0, maxLen)
    .trim();
}

function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isSafeRelativePath(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("://")) return false;
  if (/[\r\n`<>]/.test(trimmed)) return false;
  if (trimmed.split("/").some((seg) => seg === ".." || seg === "")) return false;
  return true;
}

function hasRefusalLanguage(text) {
  return REFUSAL_PATTERNS.some((re) => re.test(text || ""));
}

function mapLabels(semanticLabels, repoCfg) {
  const labelMap = repoCfg.label_map || {};
  const allowed = new Set(repoCfg.allowed_labels || []);
  const mapped = [];
  const seen = new Set();
  for (const sem of semanticLabels) {
    if (!VALID_SEMANTIC_LABELS.has(sem)) continue;
    const actual = Object.prototype.hasOwnProperty.call(labelMap, sem) ? labelMap[sem] : sem;
    if (!actual || !allowed.has(actual) || seen.has(actual)) continue;
    seen.add(actual);
    mapped.push(actual);
  }
  return mapped;
}

function assessAutoFix(parsed, warnings, repoCfg) {
  const policy = repoCfg?.auto_fix;
  if (!policy?.enabled) {
    return { eligible: false, reason: "仓库未启用自动修复" };
  }
  if (warnings.length > 0) {
    return { eligible: false, reason: "报告存在校验警告" };
  }
  if (parsed.duplicate_of !== null && parsed.duplicate_of !== undefined) {
    return { eligible: false, reason: "重复 Issue 不进入代码修复" };
  }
  if (parsed.worth_doing !== "yes") {
    return { eligible: false, reason: "Issue 尚未判断为值得直接处理" };
  }
  const minConfidence = policy.min_confidence || "high";
  if (parsed.confidence !== minConfidence) {
    return { eligible: false, reason: `置信度不足，要求 ${minConfidence}` };
  }
  const efforts = Array.isArray(policy.efforts) && policy.efforts.length > 0
    ? policy.efforts
    : ["trivial", "small"];
  if (!efforts.includes(parsed.effort)) {
    return { eligible: false, reason: "工作量超过自动修复范围" };
  }
  const categories = Array.isArray(policy.categories) && policy.categories.length > 0
    ? policy.categories
    : ["bug"];
  const isDocumentationFix = parsed.suggested_labels.includes("documentation");
  if (!categories.includes(parsed.category) && !(policy.allow_documentation && isDocumentationFix)) {
    return { eligible: false, reason: "分类不在自动修复范围" };
  }
  if (!Array.isArray(parsed.affected_repos) || parsed.affected_repos.length === 0) {
    return { eligible: false, reason: "没有确定受影响仓库" };
  }
  return {
    eligible: true,
    reason: "高置信度、低工作量且通过分诊校验",
    label: policy.label || DEFAULT_AUTO_FIX_LABEL,
  };
}

function validateReport(rawText, target, contextPayload, repoCfg, allowedGitHubOwner = "komari-monitor") {
  const parsed = typeof rawText === "string" ? JSON.parse(rawText) : rawText;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Triage report must be a JSON object");
  }
  if (!VALID_CATEGORIES.has(parsed.category)) throw new Error(`Invalid category: ${parsed.category}`);
  if (!VALID_CONFIDENCE.has(parsed.confidence)) throw new Error(`Invalid confidence: ${parsed.confidence}`);
  if (!VALID_WORTH_DOING.has(parsed.worth_doing)) throw new Error(`Invalid worth_doing: ${parsed.worth_doing}`);
  if (!VALID_EFFORT.has(parsed.effort)) throw new Error(`Invalid effort: ${parsed.effort}`);
  if (!Array.isArray(parsed.suggested_labels)) throw new Error("suggested_labels must be an array");
  if (typeof parsed.should_comment_publicly !== "boolean") throw new Error("should_comment_publicly must be boolean");
  if (typeof parsed.public_reply !== "string") throw new Error("public_reply must be a string");
  if (typeof parsed.maintainer_note !== "string" || !parsed.maintainer_note.trim()) {
    throw new Error("maintainer_note must be a non-empty string");
  }

  const warnings = [];
  const knownNumbers = new Set(
    Array.isArray(contextPayload?.known_issue_numbers) ? contextPayload.known_issue_numbers : []
  );

  let duplicateOf = parsed.duplicate_of;
  if (duplicateOf !== null && duplicateOf !== undefined) {
    if (!Number.isInteger(duplicateOf) || duplicateOf <= 0 || duplicateOf === target.number) {
      warnings.push(`已丢弃无效 duplicate_of: ${String(duplicateOf)}`);
      duplicateOf = null;
    } else if (knownNumbers.size > 0 && !knownNumbers.has(duplicateOf)) {
      warnings.push(`duplicate_of #${duplicateOf} 未出现在拉取的历史 Issue 上下文中，已置空`);
      duplicateOf = null;
    }
  } else {
    duplicateOf = null;
  }

  const affectedRepos = (Array.isArray(parsed.affected_repos) ? parsed.affected_repos : [])
    .filter((r) => typeof r === "string" && /^[A-Za-z0-9_.-]+$/.test(r.trim()))
    .map((r) => r.trim())
    .slice(0, 8);

  const relatedFiles = (Array.isArray(parsed.related_files) ? parsed.related_files : [])
    .filter(isSafeRelativePath)
    .map((f) => f.trim())
    .slice(0, 6);

  const mappedLabels = mapLabels(parsed.suggested_labels, repoCfg);

  const commentCategories = new Set(repoCfg.comment_categories || DEFAULT_COMMENT_CATEGORIES);
  let shouldComment = parsed.should_comment_publicly;
  const sanitizedReply = safePublicText(parsed.public_reply, 3000, allowedGitHubOwner);

  if (shouldComment && !commentCategories.has(parsed.category)) {
    warnings.push(`分类 ${parsed.category} 不允许自动公开回复，已拦截`);
    shouldComment = false;
  }
  if (shouldComment && !sanitizedReply) {
    shouldComment = false;
  }
  if (shouldComment && hasRefusalLanguage(parsed.public_reply)) {
    warnings.push("public_reply 命中拒单/关单敏感表述，已强制拦截公开回复");
    shouldComment = false;
  }

  const autoFix = assessAutoFix({ ...parsed, affected_repos: affectedRepos }, warnings, repoCfg);

  return {
    category: parsed.category,
    confidence: parsed.confidence,
    mapped_labels: mappedLabels,
    worth_doing: parsed.worth_doing,
    effort: parsed.effort,
    affected_repos: [...new Set(affectedRepos)],
    related_files: [...new Set(relatedFiles)],
    duplicate_of: duplicateOf,
    should_comment_publicly: shouldComment,
    public_reply: sanitizedReply,
    maintainer_note: normalizeText(parsed.maintainer_note).slice(0, 6000),
    auto_fix_eligible: autoFix.eligible,
    auto_fix_reason: autoFix.reason,
    auto_fix_label: autoFix.label || "",
    warnings,
  };
}

function renderPublicComment(target, report) {
  return [
    markerFor(target.repo, target.number, target.fingerprint),
    "> 以下为自动回复",
    "",
    report.public_reply,
  ].join("\n");
}

function renderSummary(owner, entries, runUrl) {
  const lines = [
    `# ${owner} Issue 分诊报告（仅维护者可见）`,
    "",
    `运行记录：[GitHub Actions](${runUrl})`,
    "",
  ];
  if (entries.length === 0) {
    lines.push("本次运行没有需要分诊的新 Issue。");
    return lines.join("\n");
  }

  lines.push(
    "| Issue | 分类 | 置信度 | 建议度 | 工作量 | 应用标签 | 公开回复 |",
    "| --- | --- | --- | --- | --- | --- | --- |"
  );
  for (const item of entries) {
    const url = `https://github.com/${owner}/${item.target.repo}/issues/${item.target.number}`;
    if (!item.report) {
      lines.push(`| [${item.target.repo}#${item.target.number}](${url}) | ⚪ 失败 | - | - | - | - | 否 |`);
      continue;
    }
    const r = item.report;
    const labelsText = item.appliedLabels?.length ? item.appliedLabels.map((l) => `\`${l}\``).join(" ") : "—";
    lines.push(
      `| [${item.target.repo}#${item.target.number}](${url}) | \`${r.category}\` | \`${r.confidence}\` | \`${r.worth_doing}\` | \`${r.effort}\` | ${labelsText} | ${item.commented ? "已发送" : "否"} |`
    );
  }
  lines.push("");

  for (const item of entries) {
    const url = `https://github.com/${owner}/${item.target.repo}/issues/${item.target.number}`;
    lines.push(`## [${item.target.repo}#${item.target.number}](${url})`);
    if (!item.report) {
      lines.push("", `未获得有效报告：${item.error || "请检查上游任务日志"}`, "");
      continue;
    }
    const r = item.report;
    lines.push(
      `- 分类：\`${r.category}\` | 置信度：\`${r.confidence}\` | 建议度：\`${r.worth_doing}\` | 工作量：\`${r.effort}\``,
      `- 涉及仓库：${r.affected_repos.length ? r.affected_repos.map((x) => `\`${x}\``).join(", ") : "未指定"}`,
      `- 相关文件：${r.related_files.length ? r.related_files.map((x) => `\`${x}\``).join(", ") : "无"}`,
      `- 自动修复：${r.auto_fix_eligible ? `候选（${r.auto_fix_reason}）` : `否（${r.auto_fix_reason}）`}`
    );
    if (r.duplicate_of) {
      lines.push(`- 疑似重复：#${r.duplicate_of}`);
    }
    if (r.warnings.length) {
      lines.push(`- 校验提示：${r.warnings.join("；")}`);
    }
    lines.push("", "**维护者评估**", "", r.maintainer_note, "");
    if (r.public_reply) {
      lines.push(
        `**对外回复草稿**（${item.commented ? "已发布" : "未发布，仅供参考"}）`,
        "",
        r.public_reply,
        ""
      );
    }
  }
  return lines.join("\n");
}

function shouldNotifyMaintainer(item) {
  if (!item?.report) return true;
  const r = item.report;
  if (Array.isArray(r.warnings) && r.warnings.length > 0) return true;
  if (r.auto_fix_eligible) return false;
  if (r.category === "bug" || r.category === "feature") return true;
  if (r.worth_doing === "yes" || r.worth_doing === "maybe") return true;
  // If bot did not post a public reply (e.g. theme-market or suppressed), notify maintainer so it isn't missed.
  if (!item.commented) return true;
  return false;
}

function renderTelegramDigest(owner, entries, runUrl) {
  const notable = entries.filter(shouldNotifyMaintainer);
  if (!notable.length) return "";
  const lines = [`<b>${escapeHtml(owner)} Issue 分诊（${notable.length} 条需关注）</b>`];
  for (const item of notable) {
    const url = `https://github.com/${owner}/${item.target.repo}/issues/${item.target.number}`;
    if (!item.report) {
      lines.push(
        "",
        `• <a href="${escapeHtml(url)}">${escapeHtml(`${item.target.repo}#${item.target.number}`)}</a> [分诊失败]`,
        escapeHtml(item.error || "请检查上游任务日志")
      );
      continue;
    }
    const r = item.report;
    const notePreview = r.maintainer_note.split("\n")[0].slice(0, 180);
    lines.push(
      "",
      `• <a href="${escapeHtml(url)}">${escapeHtml(`${item.target.repo}#${item.target.number}`)}</a> ` +
        `[${escapeHtml(r.category)} | 建议:${escapeHtml(r.worth_doing)} | 量:${escapeHtml(r.effort)}]`,
      escapeHtml(notePreview)
    );
  }
  if (runUrl) {
    lines.push("", `<a href="${escapeHtml(runUrl)}">查看完整 Actions Summary</a>`);
  }
  return lines.join("\n").slice(0, 3800);
}

async function plan(github, owner, cfg, state, options = {}) {
  const repoMap = new Map((cfg.repos || []).map((r) => [r.name, r]));
  const inputRepo = (options.repo || "").trim();
  const inputIssue = (options.issueNumber || "").trim();
  const force = Boolean(options.force);
  const maxIssues = Number(cfg.max_issues_per_run) || 5;
  const lookbackHours = Number(cfg.lookback_hours) || 72;

  if (inputRepo && !repoMap.has(inputRepo)) {
    throw new Error(`Repo not in config/triage-repos.json: ${inputRepo}`);
  }
  if (inputIssue && (!inputRepo || !/^[1-9][0-9]*$/.test(inputIssue))) {
    throw new Error("issue_number requires a valid repo and positive integer");
  }

  const targets = [];
  const considerIssue = async (entry, issue) => {
    if (!issue || issue.pull_request || issue.state !== "open") return false;
    const labels = (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name));
    if (!force && (entry.skip_labels || []).some((s) => labels.includes(s))) return false;

    const comments = await github.paginate(github.rest.issues.listComments, {
      owner,
      repo: entry.name,
      issue_number: issue.number,
      per_page: 100,
    });
    const fp = computeFingerprint(issue, comments);
    if (!force) {
      const markerFp = extractMarkerFingerprint(comments, entry.name, issue.number);
      const cachedFp = state?.entries?.[stateKey(entry.name, issue.number)]?.fingerprint;
      if (markerFp === fp || cachedFp === fp) return false;
      const skipMaintainer = cfg.skip_if_maintainer_replied !== false && entry.skip_if_maintainer_replied !== false;
      if (skipMaintainer) {
        const lastHuman = lastHumanComment(comments);
        if (lastHuman && isMaintainerReply(lastHuman)) return false;
      }
    }
    targets.push({
      repo: entry.name,
      related_repos: entry.related_repos || [],
      number: issue.number,
      fingerprint: fp,
      updated_at: issue.updated_at,
      auto_label: Boolean(entry.auto_label),
      auto_comment: Boolean(entry.auto_comment),
    });
    return true;
  };

  if (inputRepo && inputIssue) {
    const entry = repoMap.get(inputRepo);
    const { data: issue } = await github.rest.issues.get({
      owner,
      repo: inputRepo,
      issue_number: Number(inputIssue),
    });
    await considerIssue(entry, issue);
    return targets;
  }

  const since = new Date(Date.now() - lookbackHours * 3600_000).toISOString();
  const selected = inputRepo ? [repoMap.get(inputRepo)] : cfg.repos || [];
  for (const entry of selected) {
    const issues = await github.paginate(github.rest.issues.listForRepo, {
      owner,
      repo: entry.name,
      state: "open",
      since,
      sort: "updated",
      direction: "desc",
      per_page: 50,
    });
    for (const issue of issues) {
      await considerIssue(entry, issue);
      if (targets.length >= maxIssues) return targets;
    }
  }
  return targets;
}

async function planAutoFix(github, owner, cfg, options = {}) {
  const inputRepo = String(options.repo || "").trim();
  const inputIssue = String(options.issueNumber || "").trim();
  if (inputIssue && (!inputRepo || !/^[1-9][0-9]*$/.test(inputIssue))) {
    throw new Error("issue_number requires a valid repo and positive integer");
  }
  const repoMap = new Map((cfg.repos || []).map((entry) => [entry.name, entry]));
  if (inputRepo && !repoMap.has(inputRepo)) {
    throw new Error(`Repo not in config/triage-repos.json: ${inputRepo}`);
  }

  const defaultBlocked = new Set(["ai:needs-human", "security", "wontfix", "invalid"]);
  const entries = inputRepo ? [repoMap.get(inputRepo)] : (cfg.repos || []);
  const configuredMax = entries
    .map((entry) => Number(entry.auto_fix?.max_issues_per_run) || 0)
    .filter((value) => value > 0);
  const maxTargets = Math.max(1, Number(options.maxTargets) || 0, ...configuredMax);
  const targets = [];

  for (const entry of entries) {
    const policy = entry.auto_fix || {};
    if (!policy.enabled) continue;
    const requiredLabel = policy.label || DEFAULT_AUTO_FIX_LABEL;
    const issues = inputIssue
      ? [(await github.rest.issues.get({
          owner,
          repo: entry.name,
          issue_number: Number(inputIssue),
        })).data]
      : await github.paginate(github.rest.issues.listForRepo, {
          owner,
          repo: entry.name,
          state: "open",
          sort: "updated",
          direction: "asc",
          per_page: 50,
        });

    for (const issue of issues) {
      if (!issue || issue.pull_request || issue.state !== "open") continue;
      const labels = new Set((issue.labels || []).map((label) => label.name || label));
      if (!labels.has(requiredLabel)) continue;
      const blocked = new Set(policy.blocked_labels || [...defaultBlocked]);
      if ([...labels].some((label) => blocked.has(label))) continue;

      const branch = `ai/issue-${issue.number}`;
      const existingPRs = await github.paginate(github.rest.pulls.list, {
        owner,
        repo: entry.name,
        state: "all",
        head: `${owner}:${branch}`,
        per_page: 20,
      });
      if (existingPRs.length > 0) continue;

      targets.push({
        repo: entry.name,
        number: issue.number,
        default_branch: entry.default_branch || "main",
      });
      if (targets.length >= maxTargets) return targets;
    }
  }
  return targets;
}

async function upsertBotComment(github, owner, repo, issueNumber, markerPrefix, body) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: issueNumber,
    per_page: 100,
  });
  const existing = [...comments].reverse().find(
    (c) => isBotComment(c) && typeof c.body === "string" && c.body.includes(markerPrefix)
  );
  if (existing) {
    if (existing.body === body) return existing;
    const updated = await github.rest.issues.updateComment({
      owner,
      repo,
      comment_id: existing.id,
      body,
    });
    return updated?.data;
  }
  const created = await github.rest.issues.createComment({
    owner,
    repo,
    issue_number: issueNumber,
    body,
  });
  return created?.data;
}

async function publish(github, owner, cfg, targets, reportsDir, state, options = {}) {
  const repoMap = new Map((cfg.repos || []).map((r) => [r.name, r]));
  const forceComments = Boolean(options.forceComments);
  const dryRun = Boolean(options.dryRun);
  const existingLabelsCache = new Map();
  const entries = [];
  const nextState = { version: 1, entries: { ...(state?.entries || {}) } };

  const getExistingLabels = async (repoName) => {
    if (!existingLabelsCache.has(repoName)) {
      const labels = await github.paginate(github.rest.issues.listLabelsForRepo, {
        owner,
        repo: repoName,
        per_page: 100,
      });
      existingLabelsCache.set(repoName, new Set(labels.map((l) => l.name)));
    }
    return existingLabelsCache.get(repoName);
  };

  for (const target of targets) {
    const repoCfg = repoMap.get(target.repo);
    if (!repoCfg) {
      entries.push({ target, report: null, error: "仓库未在配置白名单中" });
      continue;
    }
    const baseDir = path.join(reportsDir, `triage-${target.repo}-${target.number}`);
    const reportPath = path.join(baseDir, "report.json");
    const contextPath = path.join(baseDir, "issue-context.json");
    if (!fs.existsSync(reportPath)) {
      entries.push({ target, report: null, error: "缺少 report.json" });
      continue;
    }
    let contextPayload = null;
    if (fs.existsSync(contextPath)) {
      contextPayload = JSON.parse(fs.readFileSync(contextPath, "utf8"));
    }

    let report;
    try {
      report = validateReport(fs.readFileSync(reportPath, "utf8"), target, contextPayload, repoCfg, owner);
    } catch (err) {
      entries.push({ target, report: null, error: err.message });
      continue;
    }

    let appliedLabels = [];
    let commented = false;

    if (!dryRun) {
      const { data: freshIssue } = await github.rest.issues.get({
        owner,
        repo: target.repo,
        issue_number: target.number,
      });
      if (freshIssue.state !== "open" || freshIssue.pull_request) {
        report.warnings.push("Issue 已关闭，跳过打标与回复");
      } else {
        if (target.auto_label) {
          const existingLabels = await getExistingLabels(target.repo);
          if (report.mapped_labels.length > 0) {
            const toAdd = report.mapped_labels.filter((l) => existingLabels.has(l));
            const missing = report.mapped_labels.filter((l) => !existingLabels.has(l));
            if (missing.length) {
              report.warnings.push(`目标仓库缺少标签，已跳过：${missing.join(", ")}`);
            }
            if (toAdd.length > 0) {
              await github.rest.issues.addLabels({
                owner,
                repo: target.repo,
                issue_number: target.number,
                labels: toAdd,
              });
              appliedLabels = toAdd;
            }
          }

          if (report.auto_fix_eligible && report.auto_fix_label) {
            if (!existingLabels.has(report.auto_fix_label)) {
              const definition = cfg.label_definitions?.[report.auto_fix_label] || {
                color: "0e8a16",
                description: "Eligible for an automated low-risk Draft PR",
              };
              try {
                await github.rest.issues.createLabel({
                  owner,
                  repo: target.repo,
                  name: report.auto_fix_label,
                  color: definition.color,
                  description: definition.description,
                });
                existingLabels.add(report.auto_fix_label);
              } catch (err) {
                report.warnings.push(`自动修复标签创建失败：${err.message}`);
              }
            }
            if (existingLabels.has(report.auto_fix_label)) {
              await github.rest.issues.addLabels({
                owner,
                repo: target.repo,
                issue_number: target.number,
                labels: [report.auto_fix_label],
              });
              appliedLabels.push(report.auto_fix_label);
            }
          }
        }

        const allowComment = target.auto_comment || forceComments;
        if (allowComment && report.should_comment_publicly) {
          const body = renderPublicComment(target, report);
          await upsertBotComment(
            github,
            owner,
            target.repo,
            target.number,
            markerPrefixForIssue(target.repo, target.number),
            body
          );
          commented = true;
        }
      }

      nextState.entries[stateKey(target.repo, target.number)] = {
        fingerprint: target.fingerprint,
        updated_at: target.updated_at,
        category: report.category,
        worth_doing: report.worth_doing,
        triaged_at: new Date().toISOString(),
      };
    } else {
      appliedLabels = report.mapped_labels;
    }

    entries.push({ target, report, appliedLabels, commented });
  }

  return { entries, state: nextState };
}

module.exports = {
  MARKER_PREFIX,
  computeFingerprint,
  escapeHtml,
  extractMarkerFingerprint,
  hasRefusalLanguage,
  isBotComment,
  isMaintainerReply,
  isSafeRelativePath,
  lastHumanComment,
  loadState,
  mapLabels,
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
  saveState,
  shouldNotifyMaintainer,
  upsertBotComment,
  validateReport,
};
