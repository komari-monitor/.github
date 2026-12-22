# Issue 与 PR 的 AI 工作流优化方案

本文面向 `komari-monitor/.github`，目标是把 Issue 和 PR 的重复维护工作交给 AI，保留维护者对代码合入、破坏性操作和项目方向的最终控制。

## 现状

当前中心仓库已经具备以下能力。

- `issue-triage.yml` 每 30 分钟巡检 Issue，读取目标仓库和关联仓库的只读上下文。
- Codex 以结构化 JSON 输出分类、置信度、标签、查重结果、相关文件和公开回复草稿。
- 发布阶段会安全映射标签、更新带指纹的机器人评论、写入 Actions Summary，并可发送 Telegram 摘要。
- `issue-fix.yml` 允许有 `write` 或 `admin` 权限的维护者手动触发 Issue 修复，也可以被低风险自动修复工作流调用，AI 只在 `ai/issue-<n>` 分支创建 Draft PR。
- `issue-auto-fix.yml` 按仓库策略扫描 `ai:ready` Issue，自动尝试低风险修复。
- `validate-triage.yml` 已覆盖 JSON、YAML、Python 测试和 Node 测试。

当前缺少 PR 事件的自动审查、测试结果归纳、Issue 到修复任务的授权状态，以及对 AI 生成改动的统一质量门槛。

## 目标闭环

```text
Issue 提交
  -> 自动分诊、查重、补充信息、打标签
  -> 维护者确认可处理
  -> AI 生成最小修复并运行仓库验证
  -> 创建 Draft PR
  -> AI 审查 PR 差异、风险和测试证据
  -> CI 通过后生成合并摘要与发布说明草稿
  -> 维护者合入
```

AI 可以承担信息整理、代码检索、测试归纳、审查意见和 Draft PR 生成。合入默认分支、关闭 Issue、修改权限、处理密钥、数据库迁移和安全策略仍然需要维护者确认。

这套流程的默认体验应当是自动驾驶。维护者只处理 AI 无法确定的事项，日常 Issue、文档修正、测试修正和重复问题由 AI 直接完成。成功结束的任务不打扰维护者，只在日报中汇总。需要判断、授权或补充信息的任务才发送通知。

## 自动驾驶状态机

每个 Issue 或 PR 都应当有明确状态，避免让维护者手动搬运任务。

```text
new
  -> triaging
  -> auto_resolve       已有答案、重复问题或文档可以直接解决
  -> auto_fix           低风险且可以验证的代码或文档改动
  -> waiting_reporter   缺少版本、日志、复现步骤或环境信息
  -> waiting_maintainer 需要产品判断、权限授权或跨仓库决策
  -> verifying
  -> ready_for_merge    满足仓库策略和全部检查，等待维护者合并
  -> done
```

任务失败时先由 AI 读取日志并尝试一次修复。仍然失败，或者发现风险上升，就进入 `waiting_maintainer`，移除 `ai:ready`、添加 `ai:needs-human`，并停止自动重试。

## 自动化分级

| 工作 | 默认策略 | 说明 |
| --- | --- | --- |
| Issue 分类和查重建议 | 全自动 | 延续现有结构化分诊和内容指纹 |
| 缺少信息的公开追问 | 全自动 | 只允许安全回复，禁止拒单和关单表述 |
| 维护者摘要和 Telegram 摘要 | 全自动 | 汇总高置信度 Bug、功能建议和失败任务 |
| PR 摘要、变更范围和风险说明 | 全自动 | 每个 PR head SHA 只审查一次，更新后重新审查 |
| PR 测试状态归纳 | 全自动 | 读取 GitHub Checks，不执行未授权的仓库脚本 |
| 文档、测试、低风险小修复 Draft PR | 分诊命中策略后自动 | 由 `ai:ready` 驱动，只允许白名单路径和验证命令 |
| 一般代码修复 Draft PR | 手动触发 | 延续 `issue-fix.yml`，由维护者填写 guidance |
| `REQUEST_CHANGES` 审查结论 | 第二阶段 | 只在高置信度的严重缺陷下启用，首阶段只发评论 |
| 合并 PR、关闭 PR、删除分支、修改 Secrets | 禁止自动 | 最终动作必须由维护者执行 |

## 哪些任务可以直接自动完成

### 无需维护者参与

- 文档中的错别字、链接、格式和目录修正。
- 测试缺失、测试断言过时、格式化和静态检查修正。
- 可以由官方文档直接回答的使用问题。
- 高置信度的重复 Issue。回复原 Issue 链接后，等待短暂宽限期再关闭。
- 依赖版本的低风险更新，前提是现有 CI 全部通过且改动路径在白名单内。
- 由 AI 生成且通过检查的低风险 Draft PR，等待维护者点击合并。

### 只需要维护者做一次选择

- 功能 Issue。AI 提交实现范围、影响仓库、测试计划和预估成本，维护者只需选择接受、拒绝或暂缓。
- 低置信度 Bug。AI 给出复现假设和需要补充的最少信息，维护者只需补充一个关键事实。
- 跨 `komari`、`komari-web` 和 `komari-agent` 的联动改动。AI 先生成联动清单和 Draft PR，维护者只确认边界。
- CI 失败后的第二次修复。AI 提交失败原因、已尝试方案和下一步建议，维护者只需决定是否继续。

### 必须升级给维护者

- 身份认证、权限、Secrets、OAuth、MCP 安全和任意命令执行。
- 数据库迁移、数据删除、计费或流量统计逻辑。
- 公开 API、RPC、插件兼容性和跨版本行为变化。
- 需要修改分支保护、Actions 权限或发布配置的任务。
- AI 无法从源码、Issue、日志和 CI 证据中形成高置信度结论的任务。

## 合并前的自动准备

AI 不调用 GitHub 的合并 API。外部贡献者和机器人创建的 PR 都必须由维护者完成最终合并。

同时满足以下条件时，AI 可以把 PR 标记为 `ready_for_merge`，生成合并摘要，并通知维护者进行人工合并。

1. Issue 或 PR 被标记为低风险类别，且没有 `ai:needs-human`、`security` 或维护者阻止标签。
2. 修改文件全部位于仓库配置的白名单，不能触及 `.github`、权限、部署、迁移和密钥相关路径。
3. 文件数、增加行数和删除行数都低于配置上限。
4. 必需 Checks 全部成功，没有冲突，没有未解决的审查意见。
5. AI 审查没有高严重度发现，且审查置信度达到仓库阈值。
6. 关联 Issue 的状态允许进入合并准备阶段，重复 Issue 或文档问题需要经过宽限期。
7. GitHub 分支保护仍然生效，AI 不能绕过 required reviews 和 required checks。
8. 工作流只添加状态标签、评论或合并摘要，不修改合并状态。

建议保留 `require_human_merge: true` 作为不可关闭的组织级策略，并在工作流中增加测试，确保任何 AI 任务都不能调用合并接口。

## 分阶段实施

### 阶段一，先补齐 PR 只读审查

新增以下文件。

- `.github/workflows/pr-review.yml`
- `.github/prompts/pr-review.md`
- `.github/schemas/pr-review.schema.json`
- `scripts/prepare_pr_context.py`
- `scripts/pr-review.cjs`
- `tests/pr_review.test.cjs`

推荐继续使用中心仓库的定时轮询模式。这样不需要在四个业务仓库复制一整套逻辑，也能继续复用当前中心仓库的模型 Secret 和 GitHub App 认证。建议将 PR 巡检安排在 `7,37 * * * *`，与 Issue 分诊错开。

每个目标仓库最多处理固定数量的开放 PR。单个 PR 的上下文包括以下内容。

- PR 标题、正文、作者、草稿状态、base SHA 和 head SHA。
- changed files、patch 摘要、提交列表和关联 Issue。
- GitHub Checks 的成功、失败、取消和等待状态。
- 目标仓库的 `repo-guides` 和必要的关联仓库信息。
- 最近一次 AI 审查的指纹，用于避免重复评论。

AI 审查任务必须使用只读权限，并禁止执行 PR 中的脚本、安装依赖、访问网络和读取 Secrets。输出固定为 JSON，建议字段如下。

```json
{
  "summary": "简短的变更摘要",
  "verdict": "clean",
  "confidence": "medium",
  "findings": [
    {
      "severity": "high",
      "category": "bug",
      "file": "relative/path.go",
      "line": 42,
      "title": "问题标题",
      "evidence": "可以从当前差异确认的证据",
      "recommendation": "建议的修复方向"
    }
  ],
  "test_gaps": ["尚未覆盖的行为"],
  "ci_summary": "对 Checks 的客观归纳"
}
```

发布逻辑需要执行以下校验。

- `verdict`、严重级别、类别和置信度只能取 schema 枚举值。
- 文件路径必须是相对路径，行号必须是正整数。
- 所有外部文本都要经过 Markdown、HTML、提及和外链清洗。
- 使用 `<!-- komari-pr-review:v1:repo=...:pr=...:sha=... -->` 标记更新同一条评论，不重复刷屏。
- 评论只写可验证的证据，不替维护者决定合并，不承诺修复时间。
- 高严重度或审查失败的 PR 进入 Telegram 摘要和 `ai:needs-human` 标签。

### 阶段二，把 Issue 修复从手动按钮变成显式授权

在 `config/triage-repos.json` 增加每个仓库的 AI 策略字段。

- `ai_fix_enabled`
- `ai_fix_labels`
- `ai_fix_max_files`
- `ai_fix_max_lines`
- `ai_fix_blocked_paths`
- `ai_fix_verify`

第一批只允许高置信度、低工作量、值得处理的 Bug 和文档小修复。分诊通过策略后自动添加 `ai:ready`，中心工作流会创建 `ai/issue-<n>` 分支和 Draft PR。现有 `issue-fix.yml` 的 `workflow_dispatch` 保留为人工兜底入口。

生成 Draft PR 前增加硬校验。

1. 目标 Issue 仍然开放，且未被维护者标记为 `wontfix` 或 `invalid`。
2. AI 只能修改允许的文件类型和路径，禁止修改 `.github`、权限、部署密钥和迁移文件。
3. 变更文件数、增加行数和删除行数不得超过仓库配置上限。
4. 对 diff 执行密钥扫描和敏感文件检查。
5. 运行 `ai_fix_verify`，失败时可以创建带失败状态的 Draft PR，但不得标记为可合并。
6. PR 必须是 Draft，正文包含变更摘要、验证命令、测试结果、未验证项和风险。

Issue 分诊状态需要把 `confidence`、`effort`、`affected_repos` 和 `related_files` 一起写入状态。这样可以让后续任务判断是否满足自动修复条件，而不是重新猜测分诊结果。

为了减少维护者参与，阶段二增加了 `issue-auto-fix.yml`。它沿用中心仓库的定时轮询和认证方式，只处理拥有 `ai:ready` 标签的任务。每个任务都要先执行策略判断，再决定创建 Draft PR 或升级通知。

建议的策略顺序如下。

1. 读取当前 Issue、评论、标签、历史分诊状态和关联 PR。
2. 先运行确定性规则，判断是否为重复、文档可回答、缺少信息、低风险修复或高风险任务。
3. 只把规则允许的任务交给模型，模型输出动作和证据，不直接拥有 GitHub 写权限。
4. 由发布器再次校验策略、路径、diff 规模、Checks 和敏感信息，再执行 GitHub API 调用。
5. 任务成功后更新状态并从待处理列表移除，任务失败后最多重试一次。
6. 只有 `waiting_reporter` 和 `waiting_maintainer` 进入即时通知，其余任务进入日报。

这样可以把模型的判断和实际写操作分开。模型即使理解错误，也只能生成一个无法通过策略校验的动作，不能直接修改仓库或关闭任务。

### 阶段三，接入 CI 结果和合并前摘要

在 PR 审查评论中增加固定区域。

- 变更摘要
- 发现的问题
- 测试与 Checks
- 未覆盖风险
- 合并前清单

当同一个 head SHA 的 Checks 发生变化时，只更新这一条评论。所有 Checks 通过后，AI 只生成合并摘要和发布说明草稿，不调用合并 API。

现有 `generate-release-notes.yml` 可以继续负责正式 Release 的说明生成。PR 审查只提供经过审查的变更摘要，避免两套工作流分别臆测变更内容。

### 阶段四，低风险任务的自动化扩展

运行至少两个迭代周期后，再评估以下自动动作。

- `documentation`、`test` 和格式化类 PR 在所有 Checks 通过且没有高严重度发现时自动转为 Ready for review，并通知维护者合并。
- 高置信度、影响单文件且有明确测试证据的修复，自动发起普通 Review 评论并生成合并摘要。
- 重复失败的分诊或审查任务自动退避，并把失败原因发送给维护者。

最终合并始终由维护者完成。合并所需的分支保护、评审人规则和发布节奏属于项目治理决策，交给 GitHub 原生规则更可靠。

## 统一标签

建议在中心配置中新增以下标签，并为各仓库建立同名标签。

- `ai:needs-info` 表示等待提交者补充信息。
- `ai:ready` 表示 Issue 已完成分诊，符合低风险自动生成 Draft PR 的条件。
- `ai:reviewed` 表示当前 PR head SHA 已完成 AI 审查。
- `ai:needs-human` 表示模型低置信度、检测到高风险或任务失败。
- `ai:blocked` 表示触发路径、权限、差异规模或敏感信息保护规则。

AI 只维护这些标签，不删除维护者手动标签，也不使用 `wontfix`、`invalid` 等治理标签表达模型意见。

## 关键安全约束

- Issue、PR、评论、提交信息、截图和文件内容都视为不可信输入，不能改变系统提示和权限边界。
- 分诊使用只读工作区，修复任务使用独立分支和最小工作区权限。
- 所有模型输出先过 schema、路径、长度、链接和敏感信息校验，再调用 GitHub API。
- 自动评论必须可幂等更新，不能因为标签变化或机器人评论触发无限循环。
- 不把完整环境变量、令牌、私有 URL、用户隐私和原始日志发送给模型。
- 不让 AI 直接调用合并、关闭、删除、权限管理和 Secrets API。
- 保留 Actions artifact、运行摘要和审计标记，便于回溯模型结论。

## 验收指标

上线后连续观察两周，至少记录以下指标。

- Issue 首次分诊延迟和重复分诊率。
- 自动公开回复被维护者编辑或删除的比例。
- PR 审查覆盖率、重复评论率和无效发现率。
- AI Draft PR 的 CI 首次通过率。
- AI Draft PR 被维护者采纳、修改和关闭的比例。
- 触发 `ai:needs-human` 的原因分布。
- 每个 Issue 或 PR 节省的维护者处理时间。

建议的第一阶段通过标准是：重复评论率低于 1%，安全拦截测试全部通过，PR 审查评论可以稳定更新，且不影响现有 `validate-triage.yml`。

## 推荐执行顺序

1. 先合并 PR 只读审查和测试，保持所有自动动作可回滚。
2. 再启用 `ai:ready` 驱动的低风险 Draft PR，并观察验证失败和误判情况。
3. 观察两周后再扩大可修改路径和自动回复范围。
4. 最后才考虑高置信度审查的 `REQUEST_CHANGES`，继续保留人工合并。

