# Komari 组织中心仓库（`komari-monitor/.github`）

本仓库除组织主页资料（`profile/README.md`）和默认 Issue 表单（`.github/ISSUE_TEMPLATE/`，会被没有自有模板的仓库自动继承）外，还集中维护全组织的 **Issue 半自动分诊（Triage）** 与 **维护者触发 Draft PR** 工作流，业务仓库无需各自复制 AI 工作流文件。

## 目录说明

- `config/triage-repos.json`：纳管仓库列表、关联只读仓、跳过标签、语义标签映射、是否自动打标/公开回复。
- `config/repo-guides/*.md`：各仓库领域知识（架构拆分、常见问题、默认分支等），显著提升分诊准确度。
- `.github/actions/resolve-gh-token/action.yml`：双兼容认证动作（优先 GitHub App 短期令牌，未配置时回退至 Fine-grained PAT）。
- `.github/workflows/issue-triage.yml`：集中式只读分诊（每 30 分钟巡检或 `workflow_dispatch` 手动触发）。
- `.github/workflows/issue-fix.yml`：可选，仅限具有 `write`/`admin` 权限的维护者通过 `workflow_dispatch` 手动触发，在 `ai/issue-<n>` 分支提 Draft PR。
- `.github/workflows/validate-triage.yml`：配置、YAML、Python/Node 单测自检。
- `scripts/prepare_issue_context.py`：构建离线只读上下文（浅克隆、历史 Issue 查重、最新 Release、近期提交、白名单安全截图下载）。
- `scripts/triage.cjs`：内容指纹去重（免疫 bot 自我触发）、严格 JSON 校验、标签映射、拒单表述硬拦截、Summary 与 Telegram 汇总渲染。

## 快速启用

详细配置步骤见 [docs/github-app-setup.md](docs/github-app-setup.md)（同时支持 **Fine-grained PAT** 和 **GitHub App** 两种方式）。

默认 `komari`、`komari-agent`、`komari-web`、`komari-document` 已启用 `auto_label: true` 与 `auto_comment: true`（仅对 `needs_info` / `question` / `duplicate` 发公开回复，且内置拒单/关单表述硬拦截）；`theme-market` 保持两者均为 `false`。
