# 部署与运维

本文汇总「见信如树」的上线、凭证、发版注意、健康检查、备份恢复与持续监控；新手本地跑起来只需要看根目录 [README.md](../README.md) 的「快速体验」与「本地开发」。


站点已经部署在 Cloudflare：Worker `shuxin`，KV `shuxin-letters`，自定义域 `caducous.indevs.in`（Zone 已 Active，证书自动签发）。

### 凭证

推荐用作用域 Token：Dashboard → My Profile → API Tokens → Create Token → Custom token，权限：

- Account · Workers Scripts · Edit
- Account · Workers KV Storage · Edit
- Zone · Workers Routes · Edit
- Zone · Zone · Read

```bash
export CLOUDFLARE_API_TOKEN=...
```

也可以在本地用 Global API Key（`cfk_` 开头的新格式）配账号邮箱，wrangler 认这两个变量：

```bash
export CLOUDFLARE_API_KEY=cfk_...
export CLOUDFLARE_EMAIL=你的 Cloudflare 账号邮箱
```

### 改代码后重新发布

```bash
npx wrangler deploy
```

`wrangler.toml` 里已经写好了 `account_id`、KV id 和 `[[routes]] custom_domain`，一条命令同时更新静态资源和 Worker。首次部署新环境时需要先建 KV，把返回的 id 填进 `[[kv_namespaces]]`：

```bash
npx wrangler kv namespace create LETTERS
```

`caducous.indevs.in` 是独立 Zone（不是 `indevs.in` 的子记录），NS 指向 Cloudflare；自定义域由 Cloudflare 自动建 DNS 记录并签证书，不需要手工加 CNAME。


### 生成链接前的人机验证（Cloudflare Turnstile）

为了避免脚本批量创建信件，生成链接前会弹出一张「确认一下，是你本人在寄信」的小卡片：前端渲染 Cloudflare Turnstile（托管模式，`action=create_letter`），验证通过后拿到一次性 token，再带着 token 调用 `POST /api/letters`。服务端用 `siteverify` 校验通过后才写入 KV；取消弹层不会丢草稿，也可以重新点「生成链接」再验。

配置方式：

- 在 Cloudflare 控制台（Turnstile → 添加站点）或 API 创建 widget，域名填 `caducous.indevs.in`，模式选「托管」；
- 把 sitekey 写到 `wrangler.toml` 的 `[vars] TURNSTILE_SITE_KEY`；
- 把 secret 存成 Worker Secret：`npx wrangler secret put TURNSTILE_SECRET`；
- **两项同时存在才会启用**；任一缺失（或本地没有配置）时 `/api/config` 返回 `{ turnstile: null, counters, version }`，前端直接生成，服务端也跳过校验，方便本地开发与降级。

前端细节：启动时预取 `/api/config`，点击「生成链接」后把验证卡片叠在分享面板上方（背景与分享面板设为 `inert`，Tab 锁在卡片内，Esc/取消后焦点回到「生成链接」）；组件加载失败、超时、过期或验证失败都会在卡片里给出原因和「重试」；验证失败时分享面板保留草稿并显示「重新验证」。验证通过后加密仍只在浏览器本地完成，token 与密文一起提交。CSP 已放行 `https://challenges.cloudflare.com`（`script-src` / `connect-src` / `frame-src`）。顶部字标「见信如树」右侧的短句为站长寄语本地轮播（内置句子按日期/顺序轮换，短句放得下就静态省略号显示，超过可用宽度时自动首尾相接、按约 26px/s 匀速向左无缝循环滚动，`prefers-reduced-motion` 下保持静态，字体加载完成和窗口缩放后会重新测量）；不请求任何第三方接口，隐私说明同步声明「不向第三方请求」。测试可用 Cloudflare 官方 dummy key（sitekey `1x00000000000000000000AA`、secret `1x0000000000000000000000000000000AA` 永远通过），本地联调时用 `wrangler dev --var TURNSTILE_SITE_KEY:... --var TURNSTILE_SECRET:...` 传入即可。


### 发版注意

- `public/_headers` 给 `/js/*`、`/style.css`、`/roam.css`、`/fonts/*` 设了 `immutable` 长缓存，靠 URL 上的 `?v=` 换版本。**改前端必须同步改版本号**：`public/index.html` 里的 `style.css?v=` / `app.js?v=` / `boot.js?v=` / `boot-legacy.js?v=` 与 modulepreload，`public/js/app.js` 里 import 的 `art.js?v=` / `tree.js?v=`，以及 `worker/index.js` 里管理页引用的 `manage.js?v=`；`npm run check` 会检查这些版本号是否一致。**每次更新静态资源时同步提升 `public/sw.js` 的 `CACHE`（`shuxin-vN`）**（当前 `shuxin-v67`，对应前端 `?v=82`、`APP_VERSION=82`）。CI 的版本门禁（`worker/version-gate.mjs`）会比较基准提交：改了前端资源却没提升 `?v=` 与 `CACHE` 版本会直接失败。`PRECACHE` 只收首屏必需资源，脚本/样式带 `?v=` 严格匹配，不再预缓存非首屏的 `og.png`；逐项 `try/catch` 容错安装，单个资源失败不会让整份预缓存失效。
- 发布新代码前确认线上 `ADMIN_PASSWORD_HASH` 已是 `pbkdf2-sha256$` 且迭代次数不超过 10 万（线上 Secret 已轮换为 10 万次 PBKDF2，原密码不变）；新代码已移除旧版无盐 SHA-256 兼容路径，未轮换就部署会锁死后台。
- `wrangler.toml` 新增 `COUNTERS` Durable Object 绑定与 `new_sqlite_classes = ["Counters"]` 迁移（tag `v1`）；首次部署会自动创建迁移，旧 KV 数据无需搬迁，已有 `views:<id>` 会在该信第一次打开时作为 DO 计数基数继续累加。
- 公开页面（首页、`/s/:id`、`/privacy`、`/m/:id`）都带限制型 CSP：`default-src 'self'`，脚本只允许同源、Cloudflare Web Analytics 信标与 Turnstile（`https://challenges.cloudflare.com`，同时放行 `connect-src` 与 `frame-src`；启动兜底和管理页脚本都已拆成独立文件，**不再保留 `script-src 'unsafe-inline'`**；后台页面用 nonce CSP），样式、连接、字体、`data:`/`blob:` 图片也限制在同源与 CF 信标；同时带 HSTS、`nosniff`、`Referrer-Policy: no-referrer` 与 `Cross-Origin-Opener-Policy: same-origin`（`_headers` 与 Worker 兜底响应都已补上）。
- 所有页面与静态资源都带 `Strict-Transport-Security: max-age=31536000; includeSubDomains`（`_headers` 与 Worker 两条路径同步设置）。
- Cloudflare 免费版 Bot Fight Mode 依赖 JavaScript Detections（`enable_js`），会在 HTML 末尾注入一条带动态 ray / 时间戳的内联脚本（加载 `/cdn-cgi/challenge-platform/scripts/jsd/main.js`）。脚本每请求都变，固定 SHA-256 hash 无法稳定匹配；放宽 `script-src 'unsafe-inline'` 又会削弱 CSP。因此已在 Cloudflare Zone 关闭 Bot Fight Mode 与 JavaScript Detections（`bot_management: { fight_mode: false, enable_js: false }`），控制台 CSP 报错随之消失，**CSP 本身没有放宽**。创建链接仍有 Turnstile 人机验证，Worker 侧仍有创建/打开限流；若以后重新开启 Bot Fight Mode，需要改用 nonce CSP 或接受该控制台报错。
- 安全边界：Turnstile 必须同时配置 Worker 变量 `TURNSTILE_SITE_KEY` 与 Secret `TURNSTILE_SECRET` 才启用，缺一会跳过验证只剩 IP 限流（本地开发方便；线上两项均已配置，`/api/config` 返回 siteKey）。Worker 只读取 Cloudflare 覆盖后的 `CF-Connecting-IP`，站点只通过 Cloudflare 自定义域（橙色云、Proxied）提供服务、没有可绕过的源站地址；**禁止关闭代理或把 Worker 源站/其他直连地址暴露给公网**，否则客户端可伪造 `CF-Connecting-IP` 绕过限流。管理员密码哈希、会话撤销、`noindex`、`frame-ancestors 'none'` / `X-Frame-Options: DENY` 均已具备。
- Service Worker 会跳过 `/api/`、`/s/`、`/admin`、`/m/`，不会把后台页面或接口响应写进缓存。
- 页面兜底：脚本 6 秒没起来会自动重载一次（每个会话一次），再失败就显示「没加载出来」和重试按钮，不会留一张白纸。



### 历史漫游信补建 `roamid:` 索引

v73 之前的漫游公开信可能只有 `roam:<反转时间戳>:<id>` 主记录、没有 `roamid:<id>` 索引。线上按 id 的删除、举报和 `/roam/l/:id` 分享页会优先走索引，索引缺失时回退扫描最近 3 页（600 键）并惰性补建；超出窗口且索引缺失时返回 `503 pending`（不会误判 404）。每小时 cron（`23 * * * *`）还会顺带执行 `repairRecentRoamIndexes`：按 16 并发分批读取最近一页（200 条）漫游信，为缺失/写坏的 `roamid:<id>` 索引补建；再扫一页 `roamid:` 索引，确认主记录已不存在（过期/被删）或索引值非法时删除悬空索引（读取失败的条目跳过，不会因 KV 抖动误删）。日志事件 `roam_index_repair` 带 `checked/repaired/cleaned`，**只在有补建或清理时输出**；没有缺口时该小时没有这条日志属正常，可结合 Worker 调用统计确认每小时 `:23` 有一次成功的定时调用。要一次性全量补齐更早的历史记录（之后全部按索引 O(1) 定位、不受扫描窗口限制），用回填脚本（幂等，可重复执行）：

```bash
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... KV_NAMESPACE_ID=... \
  npm run backfill:roam -- --dry-run   # 只扫描统计，不写入
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... KV_NAMESPACE_ID=... \
  npm run backfill:roam                # 批量写入 roamid:<id>，TTL 与主记录剩余寿命对齐
```

> 2026-12-31 生产核对：`roam:` 主记录 2 条、`roamid:` 索引 2 条，已执行正式回填（2 条，0 跳过/0 失败）；最近 24 小时每小时 `:23` 的定时调用均成功；KV 错误指标（`metric:err:<日期>:roam.report_purge_failed`）中没有举报清理失败记录。后续若出现该指标，先查 `roam-rep:<id>` 对象健康与 KV 删除是否抖动。

### 健康检查、冒烟、预览与回滚

- `GET /api/health`：轻量健康检查，只探测 KV 可读并返回 `{ ok, version, kv, counters, time }`，不暴露配置或内部细节；KV 不可读时返回 503。
- 发布后冒烟：`npm run smoke`（或 `node worker/smoke.mjs https://caducous.indevs.in`）检查健康接口、前端版本一致、首页/隐私页/入口脚本/SW 缓存版本。
- 自动化：所有 workflow 都显式声明最小权限（普通 job 仅 `contents: read`，`preview.yml` 为评论另加 `pull-requests: write`）。
  - `.github/workflows/ci.yml`：分支 push / PR 时跑 `npm run lint`（ESLint 9 flat config，覆盖 Worker、`public/js`、SW 与 E2E 脚本）、`npm test`、`npm run check`、版本门禁、`wrangler deploy --dry-run`，以及 Playwright E2E（`mobile-chromium` 390/360px + `desktop-chromium` 视觉基线，本地自动拉起 Turnstile mock 与两个 `wrangler dev`）。push 触发限定为分支（`branches: ['**']`），推送版本 tag 不会为每个 tag 各触发一次 CI。
  - `.github/workflows/deploy.yml`：push 到 main（或手动）时用 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` 部署，部署前依次跑 lint、单测、自检、版本门禁与完整 Playwright E2E，部署后自动冒烟；部署门禁不依赖并行触发的 CI 结果。
  - 版本标签：每个版本发布后给对应提交打 annotated tag `vN`（如 `v80`，含版本主题与验证摘要）。`v53`～`v79` 已回补；更早的 `v47`～`v52` 为历史轻量 tag。回溯线上版本可 `git show vN` / `git checkout vN`，也可在 GitHub 的 Tags 页查看。
  - `.github/workflows/preview.yml`：PR 上 `wrangler versions upload --config wrangler.preview.toml --preview-alias ...` 上传不切流量的预览版本，`LETTERS` 绑定独立预览 KV `shuxin-letters-preview` 并注入 `PREVIEW_READONLY=1`；预览域（`*.workers.dev`）或 `PREVIEW_READONLY=1` 时所有非 GET/HEAD 的 `/api*`、`/admin/api*` 请求直接返回 `403 { "error": "preview_readonly" }` 和 `x-shuxin-preview: readonly`，预览页面不能创建/撤回/清理信件、写遥测或登录后台，不会污染生产 KV/DO；生产域 `caducous.indevs.in` 与本地 `localhost/127.0.0.1` 正常可写。
  - `.github/workflows/backup.yml`：每周日 UTC 03:17 自动备份生产 KV 并加密上传（见下节）。
  - `.github/workflows/monitor.yml`：每 30 分钟运行 `worker/monitor.mjs` 持续检查线上健康（见下节）。
  - `.github/workflows/rollback.yml`：按版本 ID 一键回滚并冒烟。
  - `.github/workflows/pages.yml`：旧 GitHub Pages 地址（`https://caducou.github.io/shuxin/`）的跳转页。仓库 Pages 的构建源已从 legacy `main` 根目录改为 GitHub Actions（`build_type=workflow`），只发布由 `.github/pages/index.html` 复制的 `index.html` 与 `404.html`：带 `noindex` 与 canonical，通过 `meta refresh` + JS 跳转到 `https://caducous.indevs.in/` 并保留 query/hash。这样旧链接不再 404，也不会再把仓库源码/文档文件暴露到 Pages；Pages 只做静态跳转，不能运行 Worker、KV 或 Durable Object，完整站点仍以 Cloudflare 为准。修改跳转页后 push 到 main 会自动部署（也可在 Actions 页手动触发 `GitHub Pages redirect`）。
- 手动回滚：`npx wrangler deployments list` 找到上一个正常版本 ID，再 `npx wrangler rollback <version-id>`；GitHub Actions 里也可触发 “Rollback production” workflow。


### KV 备份与恢复手册

1. 生成 Cloudflare API Token（权限：Account → Workers KV Storage → Edit；只读备份时给 Read 即可），记下 Account ID 与 KV 命名空间 ID（`wrangler.toml` 里 `b5fdd394bfea4afabb7cc1179b10a6fb`）。
2. 备份（二进制安全，逐键读取后 base64 保存，包含 `letter:` gzip 值、`meta:`、`admin:meta:`、`admin:idx:`、`views:`、`audit:` 等）：
   `CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... KV_NAMESPACE_ID=... node worker/backup.mjs backup shuxin-backup-$(date +%Y%m%d).json`
   可用 `--prefix letter:` 分批、`--no-audit` 排除审计日志（体积最大）。建议每次批量清理/迁移前先手动备份，定期备份由 `backup.yml` 自动完成；备份里含信件正文，按敏感数据保管，不要把备份提交到仓库（`.gitignore` 已忽略 `backup-*.json` / `backup-*.json.gpg`）。
3. 自动备份：`.github/workflows/backup.yml` 每周日 UTC 03:17 运行（也可在 Actions 页手动触发 `workflow_dispatch`）。它调用 `worker/backup.mjs backup` 导出全量 KV，随即用 `gpg`（AES-256、SHA512 迭代）加密为 `backup-YYYYMMDD-HHMMSS.json.gpg`，删除 runner 上的明文，把密文作为 Actions artifact 保留 90 天（`if-no-files-found: error`）。为避免只依赖 GitHub artifact，配置 `BACKUP_ARCHIVE_KV_NAMESPACE_ID`（独立的归档 KV namespace，勿与生产/预览/演练复用）后，workflow 还会用 `node worker/backup.mjs archive <file.gpg> <key> 15552000` 把同一份密文写进归档 KV 保留 180 天；恢复时 `archive-get <key> backup.json.gpg` 取回再 `gpg --decrypt`。需要在仓库 Secrets 配置：`BACKUP_CLOUDFLARE_API_TOKEN`（或复用 `CLOUDFLARE_API_TOKEN`，建议 KV Read；启用归档需该 namespace 的写权限）、`CLOUDFLARE_ACCOUNT_ID`、`KV_NAMESPACE_ID`（也可放 Variables）、`BACKUP_PASSPHRASE`，以及可选的 `BACKUP_ARCHIVE_KV_NAMESPACE_ID`；缺必需项会显式失败而不是静默产出空备份。`worker/backup.mjs` 还带 `prefixStats` 分类统计与条目校验（restore 时逐条要求合法 `key/value`），归档前检查单值 ≤20MB（KV 25MB 上限）。
4. 恢复前先解密并 `--dry-run` 核对：`gpg --decrypt backup-*.json.gpg > backup.json`，再 `node worker/backup.mjs restore backup.json --dry-run`；`--dry-run` 会校验条目结构、输出各类前缀（`letter:/meta:/admin:meta:/admin:idx:/views:/audit:/metric:/rl:/other`）条数后直接返回、不写 KV。确认后去掉 `--dry-run`，脚本按每批 100 条走 `bulk/put`（保留 metadata 与过期时间）。恢复演练请指向独立/隔离的 KV namespace（见下节多环境建议），不要在生产 namespace 上试跑。
5. Durable Object（`COUNTERS`）里只保存临时/可重建状态：`create:<ip-hash>` 每小时创建额度、`view:<id>` 打开计数、`id:<候选>` 已发号记录，以及登录失败计数与漫游空间的种树限频/全站日配额/举报限频与举报去重计数。这些不在 KV 备份内：打开次数可由 `views:` 镜像与后台 `admin:meta.viewCount` 近似重建（恢复后第一次打开会以 KV 计数为基数继续累加）；限流计数丢失只影响短时额度；发号记录丢失只增加极小概率撞号，不需要恢复。物理清理某封信时会同时调用 DO `/purge` 清掉对应计数，残留失败会记录 `admin:purgeq:<id>` 待清理队列并在后台统计时自动重试。
6. **灾难恢复演练（KV 恢复 + DO 重置）**：`worker/test.mjs` 第十四轮用例模拟了“旧数据备份 → 全新 KV 恢复 → 清空重建 `Counters`（DO 重置）”的完整链路，验证：旧信可读、旧索引 metadata 可回退兼容（`x-letter-meta.v=2`）、再次打开上报后 KV `views:` 从 2 继续累加到 3、新建信件不会与旧发号记录撞号且新旧信同时可读。口径约定：**RPO ≈ 7 天**（以每周自动备份为准；批量清理或迁移前先手动 `backup` 可降到分钟级）；**RTO ≈ 数分钟**（解密 + `restore` bulk/put + 冒烟/健康检查）；DO 临时计数（限流、发号、未落 KV 的增量）不承诺恢复，按近似重建处理。
7. Secret 不进入 KV 备份，也不能导出：`ADMIN_PASSWORD_HASH`、`ADMIN_SESSION_SECRET`、`TURNSTILE_SECRET`（以及可选的 `IP_HASH_SECRET`）请从密码管理器/离线备份恢复；轮换用 `npx wrangler secret put <NAME>`。⚠️ 更换/丢失 `ADMIN_SESSION_SECRET` 或 `IP_HASH_SECRET` 会让旧会话失效、IP 哈希口径变化（限流键重置），不影响已存信件。


### 持续健康监控、扩容阈值与运维边界

- `worker/monitor.mjs`（`npm run monitor`，`.github/workflows/monitor.yml` 每 30 分钟跑一次）会：检查 `GET /api/health` 的 HTTP 状态、`kv`、`counters` 与线上/仓库版本一致；检查 `GET /api/config` 版本一致；检查首页可访问；后台运行健康优先用 `MONITOR_TOKEN`（Worker Secret 与 GitHub Secret 同名，≥16 字符随机串，Worker 只允许它访问 `GET /admin/api/health`，SHA-256 恒定时间比对，不授予其他后台接口），未配置令牌时可用专用只读 viewer 账号 `MONITOR_ADMIN_USERNAME` + `MONITOR_ADMIN_PASSWORD` 登录（不再回退真管理员 `ADMIN_PASSWORD`）。要求 `status === 'ok'` 且 `issues` 为空——把 `counters_degraded`、`index_meta_near_budget`/`index_meta_over_budget`、`index_scale_near_limit`、`index_scan_truncated`、`purge_backlog`、错误/遥测突增、Turnstile 未启用或半配置都纳入失败输出；失败时退出码 1，workflow 变红触发通知并在 step summary 列出告警项。后台健康页的手动巡检可继续使用。
- KV 索引扩容阈值：`worker/index.js` 定义 `INDEX_SCALE_WARN = 40000`。后台总览/健康快照会统计已扫描信件量 `letterCount`（来自快照 `total`）并随 `health.index` 返回 `letterCount` 与 `scaleWarnAt`；达到阈值时后台健康产生 `index_scale_near_limit` 告警（含“迁移 D1 或 Durable Object 有序索引”建议），`renderHealth` 的索引行也会显示“已扫描约 N 封”。当前列表/统计/导出仍依赖 KV prefix list 与游标分页（`scanCapped` / `scannedPages` / `truncated` 标记继续保留），长期方案是迁移 D1 或 DO 有序索引。
- Cloudflare WAF 与后台访问策略（已配置）：当前 Zone 为 Free 套餐，速率限制阶段只允许 1 条规则且周期/缓解时间只能是 10 秒（`period: 10`、`mitigation_timeout: 10`）。唯一规则 `shuxin: leaked credential check + POST /api/letters & /admin/api/login flood limit (5/10s per IP)` 在保留原有泄漏凭据检查的同时，对 `POST /api/letters` 与 `POST /admin/api/login` 合计限制每 IP 每 10 秒 5 次，超过直接 block 10 秒；`POST /api/letters/:id/opened` 仍依赖 Worker 内 Durable Object 的原子限流（每 IP 每分钟 30 次），创建另有每 IP 每小时 15 封的 Worker 限流，登录失败 5 次锁 15 分钟。升级付费套餐后可把三个端点拆成独立规则并放宽窗口。
- 后台访问保护：按站点所有者要求不使用 Cloudflare Access（访问 `/admin` 不增加邮箱验证码步骤），直接由后台自身登录保护——`ADMIN_PASSWORD_HASH` / KV 多管理员账号 PBKDF2 校验、登录失败 5 次锁定 15 分钟（DO 原子计数、跨并发/跨 isolate 不可绕过，未知用户名同样跑等成本 PBKDF2 防时序枚举，失败审计仅首次/阈值/首次锁定写入）、独立 `ADMIN_SESSION_SECRET` 会话 HMAC 签名与注销名单、后台写接口校验 `Origin`/`Sec-Fetch-Site`，叠加 Cloudflare 速率规则对 `POST /admin/api/login` 的每 IP 每 10 秒 5 次限制与 Worker 层限流。监控已改用只读 `MONITOR_TOKEN` 或专用 viewer 账号，不再用真管理员密码每 30 分钟登录。
- 多环境 KV 隔离（已配置）：生产 `LETTERS` = `b5fdd394bfea4afabb7cc1179b10a6fb`（`shuxin-letters`）；预览专用 `994def0cfbba46e198b0ff3421a4dd7d`（`shuxin-letters-preview`，由 `wrangler.preview.toml` 绑定并注入 `PREVIEW_READONLY=1`，`preview.yml` 使用 `--config wrangler.preview.toml` 上传版本）；恢复演练专用 `5e129d949c1d45649b99843655e1e51c`（`shuxin-letters-restore`，只用于 `backup.mjs restore` 演练，禁止指向生产 namespace）。预览版本只读中间件已在本地预览配置与单测验证（写接口 403 `preview_readonly`），隔离版本通过 Cloudflare API 核对绑定为预览 KV。
- Cloudflare 账号域名设置核对：Bot Fight Mode 与 JavaScript Detections 均保持关闭（`fight_mode: false`、`enable_js: false`）；Worker Secret 名称包含 `ADMIN_PASSWORD_HASH`、`ADMIN_SESSION_SECRET`、`TURNSTILE_SECRET`（Secret 值不可也不应通过 API 读取，按交接记录线上哈希已是 PBKDF2-SHA256 ≤ 10 万次迭代）。
- 多环境绑定分离（已配置）：生产 `wrangler.toml` 绑定 `shuxin-letters`（`b5fdd394bfea4afabb7cc1179b10a6fb`）；预览使用 `wrangler.preview.toml` 绑定 `shuxin-letters-preview`（`994def0cfbba46e198b0ff3421a4dd7d`）并注入 `PREVIEW_READONLY=1`；恢复演练使用 `shuxin-letters-restore`（`5e129d949c1d45649b99843655e1e51c`），演练时把 `KV_NAMESPACE_ID` 指向它而不是生产 ID；独立备份归档使用 `shuxin-backups`（`c0ef30ef76ed46b597a8acd8a66936d3`，已配置为仓库变量 `BACKUP_ARCHIVE_KV_NAMESPACE_ID`，只存 gpg 加密副本，保留 180 天）。备份 workflow 继续从 `secrets.KV_NAMESPACE_ID || vars.KV_NAMESPACE_ID` 取生产 ID；预览上传不切生产流量、不改生产绑定。监控只读令牌 `MONITOR_TOKEN` 已在仓库 Secret 与 Worker Secret 同步（`deploy.yml` 自动写入）。

### Cloudflare 边缘注入（robots、AI 爬虫与分析脚本）

以下内容来自 Cloudflare 控制台/边缘而非本仓库，发版前后如有疑问需在控制台确认：

- **robots.txt**：线上 `https://caducous.indevs.in/robots.txt` 会在 `public/robots.txt` 的规则前自动拼接一段 `Cloudflare Managed Content`（`Content-Signal: search=yes,ai-train=no,use=reference`，并 `Disallow: /` 屏蔽 Bytespider、CCBot、ClaudeBot、GPTBot、anthropic-ai、PerplexityBot 等 AI 爬虫）。这是 Zone 的 Managed robots.txt / AI 爬虫管理开关；若要让 robots 完全由仓库内容决定，在控制台关闭该项，否则保持现状即可。仓库规则仍在其后生效（允许 `/`、`/s/`，禁止 `/admin`、`/m/`、`/api/`、`/roam/write` 并给出 Sitemap）。
- **Bot Fight Mode / JavaScript Detections**：已关闭，避免 Cloudflare 往 HTML 注入内联脚本（否则会与限制型 CSP 冲突）。重新开启前需评估 CSP。
- **Web Analytics**：CSP 的 `connect-src` 允许 Cloudflare Web Analytics 信标域名；若在控制台开启 Web Analytics，页面会被注入对应信标脚本，隐私说明中应同步披露。线上当前首页未检测到 `cloudflareinsights`/`beacon.min.js` 注入，如后续开启请复核 CSP 与隐私页。
- 这些开关变更后可以用 `curl -sS https://caducous.indevs.in/robots.txt | head` 与 `curl -sS https://caducous.indevs.in/ | grep -i cloudflareinsights` 复核。
