# 认证与启用指南（Fine-grained PAT / GitHub App 双兼容）

所有 Secret / Variable **只需配置在 `komari-monitor/.github` 这一个仓库中**（Settings → Secrets and variables → Actions）。

---

## 一、模型配置（必需，复用 `theme-market` 同名变量）

| 类型 | 名称 | 说明 |
| --- | --- | --- |
| Secret | `OPENAI_BASE_URL` | HTTPS Responses API 基础地址（与 `theme-market` 一致） |
| Secret | `OPENAI_API_KEY` | 模型 API Key |
| Variable | `OPENAI_MODEL` | 模型名（若需要看截图，请选支持视觉能力的模型） |

---

## 二、GitHub 认证（二选一，推荐先用 PAT 试跑或直接上 GitHub App）

### 方式 A：Fine-grained Personal Access Token（最省事）

1. 打开 **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**。
2. **Resource owner**：选 `komari-monitor`。
3. **Repository access**：选 `Only select repositories`，勾选：
   - `komari`
   - `komari-agent`
   - `komari-web`
   - `komari-document`
   - `theme-market`
4. **Permissions**（Repository permissions）：
   - 仅使用只读分诊（`issue-triage.yml`）：
     - `Issues`: **Read and write**
     - `Contents`: **Read-only**
     - `Metadata`: **Read-only**
   - 若还要使用手动 Draft PR（`issue-fix.yml`）：
     - 将 `Contents` 改为 **Read and write**
     - 额外增加 `Pull requests`: **Read and write**
5. 将生成的 Token 写入 `komari-monitor/.github` 的 **Repository Secret**：
   - `TRIAGE_GH_TOKEN`

> 说明：使用 PAT 时公开评论作者显示为你本人账号，但脚本通过隐藏标记 `<!-- komari-issue-triage:v1:... -->` 精确区分自动化评论与你的人工回复，不会循环触发，评论开头也会标注为自动化初诊。

### 方式 B：组织级 GitHub App（长期推荐，独立 Bot 身份 + 短期降权令牌）

1. 打开 **Organization `komari-monitor` → Settings → Developer settings → GitHub Apps → New GitHub App**。
2. 名称例如 `komari-triage-bot`，Homepage URL 填 `https://github.com/komari-monitor`，关闭 Webhook（不需要）。
3. **Permissions**：
   - 仅分诊：`Issues: Read & write`、`Contents: Read-only`、`Metadata: Read-only`
   - 含 Draft PR：`Contents: Read & write`、`Pull requests: Read & write`（`issue-triage.yml` 仍会在运行时主动把 token 降权为只读 `contents`、无 `pull_requests` 权限）
4. 创建后记录 **App ID**，点击 **Generate a private key** 下载 `.pem`。
5. 左侧 **Install App** → 安装到 `komari-monitor` 下需要纳管的仓库。
6. 在 `komari-monitor/.github` 写入两个 **Repository Secrets**：
   - `TRIAGE_APP_ID`
   - `TRIAGE_APP_PRIVATE_KEY`（完整 `.pem` 内容）

---

## 三、可选通知（Telegram）

| 类型 | 名称 | 说明 |
| --- | --- | --- |
| Secret | `TELEGRAM_BOT_TOKEN` | 不配置会自动跳过 |
| Secret 或 Variable | `TELEGRAM_CHAT_ID` | 接收分诊摘要的 Chat ID（兼容 Secrets 与 Variables） |

---

## 四、首次试跑验证

先手动 dry-run 一条历史 Issue（不会打标、不会发评论、不改缓存）：

```bash
gh workflow run issue-triage.yml -R komari-monitor/.github \
  -f repo=komari -f issue_number=735 -f force=true -f dry_run=true
```

在 Actions 页面打开对应 Run 的 **Summary**，检查分类、相关文件、截图解析、维护者评估与回复草稿。满意后再按仓库在 `config/triage-repos.json` 里把 `auto_comment` 改为 `true`（只有 `needs_info` / `question` / `duplicate` 会自动发公开回复，且内置拒单/关单表述硬拦截）。

---

## 五、关于 `issue-fix.yml`（手动 Draft PR）

- `issue-fix.yml` 支持 `workflow_dispatch` 手动触发，也支持由 `issue-auto-fix.yml` 以低风险策略调用。手动触发会强制校验 `github.actor` 对目标仓库拥有 `write` 或 `admin` 权限，自动触发只接受分诊产生的 `ai:ready` 标签。
- 始终在独立分支 `ai/issue-<n>` 提交并创建 **Draft PR**，不会推送默认分支或自动合并，PR 正文使用 `Refs #n`（避免误自动关单）。最终合并必须由维护者完成。
