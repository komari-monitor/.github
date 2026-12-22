# `komari-web` 仓库分诊参考

- `komari-web` 是官方前端与后台（React + TypeScript + Radix Themes + Tailwind + Vite），**默认分支是 `radix`**（不是 `main`）。
- 先确认问题出现在官方 `default` 主题/管理后台，还是第三方主题；第三方主题 UI 错乱或除零 bug 应反馈到对应主题仓库。
- 检查 `src/pages/admin/`（后台配置）、`src/components/`（`Node.tsx`、`NodeTable.tsx` 等）、`src/i18n/locales/`（5 套语言包需同步：`en`、`zh_CN`、`zh_TW`、`ja_JP`、`id_ID`）。
- 若需求涉及后端字段、权限或接口变更，在 `affected_repos` 中同时标注 `komari`。
