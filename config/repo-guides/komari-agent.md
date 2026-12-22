# `komari-agent` 仓库分诊参考

- `komari-agent` 是独立 Go 被控端，负责采集系统静态信息与实时指标并上报给 `komari` 主控。
- 重点核查：`monitoring/unit/`（CPU/内存/磁盘/ZFS/配额/虚拟化/OS/内核）、`server/basicInfo.go`（`uploadBasicInfo` 上报与 gzip/IPv4/IPv6 偏好）、`cmd/flags/`（启动参数如 `--month-rotate`）。
- PaaS 或受限容器场景下，先区分：
  1. 是否是官方 `komari-agent` 二进制还是第三方/AI 脚本；
  2. 是否上报了 `Basic info uploaded successfully` 或报错 `Error uploading basic info`；
  3. `/proc`、`/sys` 或挂载点受限导致的采集异常 vs 服务端/主题渲染问题。
- 若实际属于主控 API、数据库或前端展示问题，在 `affected_repos` 标注 `komari` 或 `komari-web`。
