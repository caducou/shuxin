# 安全策略 / Security Policy

「见信如树」（<https://caducous.indevs.in>）是个人项目，当前只有一条受支持的版本：仓库 `main` 分支与线上站点。

## 报告漏洞

如果你发现以下任一问题，请先**不要**公开可复现的细节或真实用户数据：

- 可以绕过限流、人机验证或后台权限；
- 能读取、篡改或删除他人的信件 / 管理链接 / 漫游公开信；
- XSS、CSP 绕过、注入、敏感信息泄露（含 Secrets、会话、IP 哈希等）；
- 其他影响线上可用性或数据完整性的缺陷。

报告方式（任选其一）：

1. 在 GitHub 仓库通过 **Security → Report a vulnerability** 提交私密报告（仓库开启私密报告时可用）；
2. 提交 [Issue](https://github.com/caducou/shuxin/issues)，只写概要（影响面与复现条件），不要附上利用细节、token、Cookie 或他人信件内容。

请在报告里说明：影响范围（线上 / 本地）、复现步骤、期望与实际结果、是否已公开。个人项目不设赏金，作者会尽力确认并修复；修复后会在 [CHANGELOG.md](CHANGELOG.md) 里记录（不公开报告人身份与细节）。

## 范围外

- 需要已验证的 Cloudflare / GitHub 账号或物理设备访问才能利用的问题；
- 垃圾报告、扫描器批量输出、社会工程；
- 由第三方服务（Cloudflare、Turnstile、GitHub）自身行为导致的问题，请直接报告给对应厂商；
- 单纯缺少安全响应头/严格 CSP 的最佳实践建议（可开普通 Issue 讨论）。

## 运行方需要知道的边界

- 线上必须通过 Cloudflare 代理的自定义域访问（橙色云）；直接暴露源站或关闭代理会让 `CF-Connecting-IP` 可被伪造，从而绕过限流。
- Worker Secrets（`ADMIN_SESSION_SECRET`、`ADMIN_PASSWORD_HASH`、`TURNSTILE_SECRET`、`IP_HASH_SECRET`、`MONITOR_TOKEN`）只保存在 Cloudflare，不进仓库；泄露后请立即轮换。
- 源码采用「保留所有权利」声明（见 [LICENSE](LICENSE)），公开浏览不代表允许复制或再分发。
