# `komari` 仓库分诊参考

- **架构拆分**：`komari` 是主控服务端（Go + Gin + GORM + SQLite/MySQL/Postgres），`komari-web` 是官方前端（React + Vite，默认分支 `radix`），`komari-agent` 是 Go 被控端，第三方主题在 `theme-market`。
- **数据上报链路**：
  - 实时状态（CPU/内存已用/磁盘已用/负载/速率/在线时长）通过 WebSocket 上报。
  - 静态基础信息（CPU 型号/核数、内存/Swap/磁盘总量、OS、内核、架构、虚拟化、IP）通过 HTTP POST `/api/clients/v2/rpc`（`uploadBasicInfo`）上报。
  - 若截图/描述出现“实时指标有值，但总量全为 `0 B` 或 `CPU (x0)`”，优先排查 `uploadBasicInfo` 是否失败、被自定义脚本漏调，或老版本问题；若出现极夸张百分比（如 `1222931660800.0%`），检查是否为第三方主题未做 `total === 0` 判零（官方前端已有保护）。
- **流量账本与指标保留**：
  - `database/models/traffic.go` 的 `ClientTrafficLedger` 是基于累计值的 O(1) 增量账本，支持 `agent` / `monthly`（含 `reset_day` 与 `reset_time` `HH:mm:ss`）/ `fixed_days` / `manual`。
  - `internal/metricstore/config.go` 中小时级 rollup 默认保留 `600` 小时（25 天），超出后只有天级数据；评估“滚动 N 天精确小时窗口”需求时务必核查此配置与账本模型耦合成本。
- **访客隐私能力**：
  - 现有能力：`private_site`（整站私有）、节点 `hidden`（对访客隐藏节点）、`send_ip_addr_to_guest`（访客 IP 展示/脱敏）。
  - 评估“全量字段级可见性”需求时需考虑 JSON-RPC、WebSocket、REST、历史接口全覆盖成本及第三方主题对零值/缺字段的兼容性。
- **第三方主题问题**：若明确是第三方主题 UI/兼容性 bug（非官方 `default` 主题），在 `maintainer_note` 中标明，建议引导用户向对应主题仓库或 `theme-market` 反馈。
- **标签映射提示**：同时涉及被控端或官方前端时，可附带 `agent` 或 `web` 标签。
