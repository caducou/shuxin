# 见信如树

写一封信，把它碎成像素、堆成小丘，长成一棵树，再把链接寄出去。对方打开链接时，树会重新长一遍，信就挂在枝头。

- Cloudflare 版：<https://caducous.indevs.in/>（Worker + KV，短链、密码、有效期、撤回都在这里）
- 旧的 GitHub Pages：<https://caducou.github.io/shuxin/>（仍可用；没有接口，分享会自动退回长链接）

## 流程

挑一张像素封面 → 翻过来写信 → 撕开把信喂进碎纸机：卡片被槽口吞进去、碎成像素块掉下来堆成小土丘，再从丘里飞起来长成一棵树（长成后一阵风吹散一部分叶子）→ 生成链接 → 对方打开，树重新长一遍，点卡片翻信。

画面——六种像素森林封面、信纸、碎纸机、像素碎片、土丘、树——都是 Canvas 2D 实时绘制的，没有一张外部图片。

上传自己的照片时，照片先被抖成 120×160 的像素画；长出来的树，叶子就是这张像素画切出来的小方块：先按树冠的实际范围把照片铺进去（cover 裁切，不拉宽脸），再把颜色中位切分成 20 支，每一片叶子取自己所在位置的那个像素。所以树冠远看仍然是那张照片——夕阳的橙、人像的肤色与发色，都会长在树上。

## 两种分享方式

| | 长链接 `#l=` | 短链 `/s/xxxx` |
| --- | --- | --- |
| 生成 | 纯前端，把信压进 URL hash | POST 到 Worker，存进 KV |
| 长度 | 几千字符，容易被聊天软件截断 | 8 位随机 ID，几十字符 |
| 有效期 | 无 | 1 天 / 7 天 / 30 天（“永久”已下线；旧永久信仍兼容读取） |
| 打开次数 | 不限 | 不限 / 只看一次 / 3 次 / 5 次（服务端支持 1–99） |
| 密码 | 不支持 | 支持，浏览器端 AES-GCM 加密 |
| 撤回 | 不支持 | 支持，管理链接或当场撤回 |
| 依赖 | 无 | 需要 Cloudflare Worker + KV |

前端会先试短链；接口不通（比如还挂在 GitHub Pages、或者断网）就自动退回长链接，旧链接永远能打开。

## 架构

```
浏览器
  │  静态页面（index.html / js / css / fonts）
  ▼
Cloudflare Worker  ── /s/:id      → 注入 og:title 后返回首页
  │                ── /m/:id      → 写信人管理页（查看次数 / 撤回）
  │                ── /privacy    → 公开隐私说明（保存内容、保留期、管理员范围、撤回方式）
  │                ── /sitemap.xml → 站点地图（只列首页与隐私页，不含短链）
  │                ── /roam, /roam/write → 漫游空间与公开信写信页（静态 roam*.html）
  │                ── /api/roam/* → 公开信列表/种树/自删/举报
  │                ── /api/*      → 创建、读取、撤回
  │                ── /admin      → 管理员监管后台（独立密码 + 短期会话）
  │                ── /admin/api/* → 后台接口（全部要求管理员会话）
  ▼
Cloudflare KV
  letter:<id>        = gzip(信件 JSON)   metadata: 时间、过期、主题、owner hash
  meta:<id>          = 很小的一份摘要，/s 页注入 og 用
  views:<id>         = 打开次数 KV 镜像（真源是 Durable Object；无绑定时回退 KV 近似）
  admin:meta:<id>    = 后台记录：风险、备注、IP/UA 哈希、最近打开时间（加密信不含正文相关字段）
  admin:idx:<倒序时间>:<id> = 后台列表索引，KV cursor 倒序分页
  audit:<时间>:<id>  = 管理员操作审计日志（摘要放 metadata，保留 180 天）
  admin:booted       = 旧信索引已补建标记
  admins:<username>  = 后台多管理员账号（角色 viewer/moderator/admin、PBKDF2-SHA256 密码哈希、创建/更新时间；列表接口永不返回哈希）
  admin:backfill     = 旧信补建进度（阶段 queued/counting/scanning/paused/done、cursor、已处理/总数/修复数，最多保留 7 天）
  admin:revoked:<nonce> = 已退出登录的会话 nonce，到原过期时间为止
  admin:lastAccess / admin:lastAccessId = 旧版本遗留的全局最近访问标记（新版本不再写入，改为汇总每封索引 metadata 的 a 字段；清理旧信时兼容删除）
  exportfilter:<hash> = 导出筛选条件过长时另存的完整条件记录（保留 180 天）
  admin:cd:export:<nonce> = 同一后台会话的导出冷却时间戳（默认 30 秒）
  admin:cd:batch:<nonce>  = 同一后台会话的批量操作冷却时间戳（默认 5 秒）
  metric:err:<日期>:<类别> = 当日接口异常分类近似计数（创建失败/限流/Turnstile/照片拒绝/未授权/内部错误等，只含类别与数量，保留 14 天）
  roam:<倒序时间>:<id> = 漫游空间公开信（只存 id/to/from/body/theme/createdAt/deleteHash，180 天过期）
  roamid:<id>        = 公开信 ID → KV key 索引（供「我种过的树」按本机凭证回查，180 天过期；删除时同步清理）
  roamrep:<id> / roamrepip:<id>:<hash> = 公开信举报计数与同 IP 24 小时去重标记
  rl:roam:*          = 漫游种树每 IP 每小时限频与全站每日上限计数
```

静态资源统一放在 `public/` 白名单目录里，直接挂在 Worker 的 assets 上（`wrangler.toml` 中 `directory = "public"`），不经过 Pages 构建；仓库根目录只保留 Worker 源码、配置、脚本与文档，新增文件默认不会被公开。

**Durable Object（`COUNTERS` 绑定，类 `Counters`）**：`create:<ip>` 对象串行处理每小时创建额度的 reserve/release，`view:<id>` 对象串行处理打开次数与“只看一次”上限判断，`ids` 对象串行发放 8 位信件 ID 并在 storage 记录 `id:<候选>`，跨 isolate 并发创建也不会撞号（已发号记录保留 90 天后每天顺带清理一批，每日最多清理少量记录，避免随累计发信量无限增长）；`wrangler.toml` 用 `new_sqlite_classes` 迁移。绑定存在时计数跨 isolate 也是原子的；没有绑定时（或 DO 异常）自动回退到 KV 读改写 + isolate 内 `pendingCreates` / `pendingOpens` 占位，ID 退回写入前探重最多 12 次，并继续标记为近似值。

### 接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/api/letters` | `{ payload, enc, expires, theme, maxViews?, turnstileToken? }` → `{ id, url, manage, key }`；站点启用 Turnstile 时必须带有效 token（也接受 `cf-turnstile-response` 请求头） |
| GET | `/api/letters/:id` | 返回 gzip 正文，元数据在 `X-Letter-Meta` 头里；**不计数** |
| GET | `/api/config` | 公开配置：`{ turnstile: { siteKey } }`；未启用 Turnstile 时 `{ turnstile: null }`（不暴露 secret），只允许 GET/HEAD |
| POST | `/api/letters/:id/opened` | 前端把信真正展示出来后上报一次，返回 `{ views, maxViews }` |
| POST | `/api/letters/:id/revoke` | `{ key }`，把信标记为已撤回 |
| POST | `/api/letters/:id/manage` | `{ key }` → 创建时间、过期时间、打开次数、状态；密钥不放 URL |
| GET | `/api/roam/letters` | 漫游公开信列表（最新 60 封，`max-age=30`）；带 `?ids=a,b,c` 时按本机凭证索引回查最多 50 封「我种过的树」（`no-store`），不返回删除哈希 |
| POST | `/api/roam/letters` | `{ to, from, body, theme?, publicAck: true, turnstileToken? }` → `{ ok, letter, deleteToken, url }`；每人每小时 5 棵、全站每日 100 棵、敏感词过滤 |
| POST | `/api/roam/letters/:id/delete` | `{ deleteToken }` 自删自己种的公开信并清理索引 |
| POST | `/api/roam/letters/:id/report` | 举报公开信（同 IP 同信 24 小时去重，计数只进后台） |
| GET | `/roam`、`/roam/write` | 漫游空间与公开信写信页（静态 `roam.html` / `roam-write.html`） |
| GET | `/s/:id` | 信件页，按内容注入 `og:title` / `og:description`（读 `meta:<id>`，不拉正文）；只允许 GET/HEAD |
| GET | `/m/:id` | 管理页，密钥放在 `#k=` 里，随后用 POST 换数据；只允许 GET/HEAD |
| GET | `/privacy` | 公开隐私说明页（静态 `privacy.html`） |
| GET | `/admin` | 管理员后台页面；未登录返回登录页（401），登录后返回后台 |
| POST | `/admin/api/login` | `{ password }` → 下发 HttpOnly 会话 cookie（1 小时） |
| POST | `/admin/api/logout` | 退出登录，清除 cookie 并把当前会话 nonce 写入注销名单 |
| GET | `/admin/api/stats` | 信件总数 / 未加密 / 加密 / 撤回 / 高风险 / 最近创建 / 最近访问 / `indexing` |
| GET | `/admin/api/letters` | 列表：`q / to / from / theme / encrypted / status / risk / since / until / cursor / limit`，响应带 `indexing` |
| GET | `/admin/api/letters/:id` | 详情；未加密返回正文与 `photoUrl`（不内嵌照片 base64），加密信只返回元数据与密文存在状态 |
| GET | `/admin/api/letters/:id/photo` | 后台按需取未加密信件的照片（二进制，需要管理员会话；加密信返回 404） |
| POST | `/admin/api/letters/:id/flag` | `{ risk: none\|low\|medium\|high }` 标记风险等级 |
| POST | `/admin/api/letters/:id/note` | `{ note, mode? }` 保存后台备注（普通用户不可见）；`mode` 缺省 `append` 追加并保留原备注，`replace` 覆盖（后台页提供「追加 / 覆盖」两个按钮与旧备注确认） |
| POST | `/admin/api/letters/:id/review` | `{ reviewed?: boolean }` 标记已审核或撤销审核（`reviewed: false`） |
| POST | `/admin/api/letters/:id/revoke` | 管理员撤回，普通短链立即返回 `revoked` |
| POST | `/admin/api/letters/:id/purge` | 管理员物理清理：删除正文/密文、照片、打开次数、后台记录与列表索引，只留审计 |
| POST | `/admin/api/batch` | 批量操作 `{ action: flag\|note\|review\|revoke\|purge, ids, risk?, note?, reviewed? }`，单次最多 100 封，逐条执行并逐条写审计；同会话 5 秒冷却 |
| GET | `/admin/api/export` | 按列表筛选条件导出元数据：`format=json\|csv`，最多 1000 条，不导出正文/照片/密文；响应带 `x-export-count` / `x-export-truncated` / `x-export-limit`，JSON 含 `exportedAt/count/truncated/limit/filters/items`，CSV 在 BOM 后写入导出时间、筛选条件、是否截断与实际条数；同会话 30 秒冷却 |
| GET | `/admin/api/audit` | 审计日志：`letterId / action / cursor / limit` |
| GET | `/admin/api/backfill` | 旧信补建进度：`{ indexing, done, stage, scanned, total, remaining, startedAt, updatedAt }`（`stage` 为 `queued/counting/scanning/paused/done`，后台显示“补建中 X/Y”） |
| POST | `/admin/api/backfill` | 手动触发旧信补建（异步启动，立即返回 `{ started: true }`） |

公开与后台接口对已知路径都做方法限制：方法不对时返回 JSON `405 { error: "method_not_allowed" }` 并带 `Allow` 头（`/api/config` 只接受 GET/HEAD，`/api/letters` 只接受 POST，`/api/letters/:id` 只接受 GET，`opened / revoke / manage` 只接受 POST），路径不存在仍是 404；`/s/:id`、`/m/:id`、`/privacy` 只接受 GET/HEAD。

站点启用 Turnstile 时，创建接口会先把 token 发到 Cloudflare `siteverify` 校验（只接受 `action=create_letter` 的 token）；缺 token 返回 `403 turnstile_required`，校验不通过返回 `403 turnstile_failed`，上游不可达/超时返回 `503 turnstile_unavailable`（带 `Retry-After: 5`）；验证失败不占用创建限流额度。创建时会校验：`expires` 必须在白名单里（`1d/7d/30d`；旧版 `never` 已拒绝），`payload` 必须是可解析的 JSON——普通信要有非空 `m` 且不超过 300 字，收件人 `to` / 署名 `from` 各不超过 14 字且不允许控制字符（换行、制表符等），主题在六种之内；照片必须是 `data:image/(png|jpeg|webp);base64,`，解码后不超过 160KB，且尺寸为前端的 120×160 像素画；加密信要有完整的 `s/i/d` base64url 信封，并严格校验 `v` 版本（缺省或 1）、盐 16 字节、IV 12 字节、密文至少 16 字节 GCM tag 且不超过 40 万字节。校验通过后按白名单重新序列化再写入 KV：普通信只保留 `v/t/to/from/m/p`，加密信只保留 `v/enc/s/i/d`，未知字段不会跟着进存储；收件人、署名与未加密信正文在服务端统一做 Unicode NFC 规范化，去除零宽字符、双向控制符、变体选择符等不可见格式字符（`\p{Cf}`、`U+034F`、`U+FE00–FE0F` 等），名字再折叠连续空白并拒绝控制字符；名字规范化后 ≤14 字且原始长度 ≤64 字符，正文规范化后计 300 字上限，存储与后台展示/筛选都使用同一份规范化结果。整个 `payload` 的 UTF-8 字节上限仍是 40 万字节。信件 ID 优先由 Durable Object `ids` 单例串行发号并记录已发放值，跨 isolate 并发也不撞号；没有 DO 绑定时退回写入前探重最多 12 次。每次创建失败（参数错误、体积超限、限流、Turnstile 失败、照片拒绝）、无效 ID 读取（404）、已撤回/已过期/次数用完访问、错误管理密钥、打开上报限流、管理员未授权/登录失败/内部错误等会按天写入 `metric:err:<日期>:<类别>` 近似计数（保留 14 天），后台总览与“运行健康”展示当日摘要；阅读端还会把资源/字体加载失败、接口超时/失败、计数模块降级、解锁失败、离线与新版本提示等客户端问题按短代码计数批量上报到 `POST /api/telemetry`（按 IP 每分钟限 30 次、单次最多 12 个代码，写入 `metric:client:<日期>:<代码>`，不含正文/链接/个人信息）。

读取时依次检查：是否存在 → 是否撤回 → 是否过期 → 是否超过次数。**限次信（如「只看一次」）在服务端交付正文时通过 Durable Object 原子扣减次数**：绕过页面直接反复 GET 也会继续消耗次数，无法无限读取；`POST /opened` 对限次信不再累加，避免无凭证请求替别人刷掉次数，只对不限次数的信保留打开上报并额外按 IP 哈希限流（每分钟最多 30 次，超了返回 429 与 `Retry-After`）。同一 isolate 内的并发打开先占位（`pendingOpens`），配置 DO 时跨 isolate 也严格串行；创建接口的 429 同样带 `Retry-After`。所有接口统一使用 `readJsonCapped` 带上限读取请求体（登录/撤回/管理 4KB、备注 16KB、批量 64KB、创建 400KB+16KB），超限直接 413 `too_large`，chunked 请求同样按流式封顶截停。IP 不落原始值：限流键、DO 对象名与后台 IP/UA 哈希统一使用带密钥、按用途分离的 HMAC（`purposeHash`）；管理密钥比对使用固定时间比较（`timingSafeEqual`）。

### 密码

密码不经过服务器：

```
密码 ──PBKDF2-SHA256(18 万次, 随机 salt)──▶ 密钥
信件 JSON ──AES-GCM(随机 IV)──▶ 密文
上传 { salt, iv, 密文 }
```

收件人输入密码后在浏览器本地解密，密码错了 AEAD 校验就会失败。Worker 只拿到密文，og 预览也只能显示「一封上了锁的信」。

### 数据与限制

- 单封信上限 40 万 UTF-8 字节（约 400KB，中文一个字算 3 字节）；正文 300 字、姓名 14 字、照片 120×160 / 160KB 以内（与前端一致），照片会先在 PNG / JPEG 里挑更小的那个。
- 同一 IP 每小时最多创建 15 封；同一 IP 每分钟最多上报 30 次打开。配置 `COUNTERS` 后创建额度与打开次数由 Durable Object 原子计数（跨并发、跨 isolate 不超限），未配置绑定的环境回退 KV 近似计数。
- 过期后 KV 记录再保留 30 天，方便给出「已过期」而不是「不存在」的提示。
- KV 是最终一致存储：刚写完立刻读偶尔会慢半拍（所以 `/s` 的预览元数据单独放 `meta:<id>`，读单 key 比 `list()` 稳）；限流/次数判断与“只看一次”以 Durable Object 为准，不依赖 KV 的最终一致。
- 打开次数真源在 `view:<id>` Durable Object：并发打开串行处理，超过 `maxViews` 直接返回 410；旧信已有 KV `views:<id>` 时以较大的旧值为基数继续递增。KV `views:<id>`、`admin:meta:<id>` 与列表索引 metadata（`v` / `a`）只是镜像，用于后台列表/筛选/导出展示，极端情况下可能短暂滞后。统计接口在配置 DO 时返回 `viewsApproximate: false` 且 `counters: true`，未配置时回退 `viewsApproximate: true`；仍返回 `purgeable`（过期超过 30 天保留窗口却仍留在索引里的残片数）。
- 不适合放超大附件、语音、多图；要这些就得上 R2，并把照片 key 放进元数据。

## 隐私说明

`/privacy`（`privacy.html`）是面向普通用户的公开隐私说明，首页左下角与帮助弹窗都有入口。内容包括：

- 信件保存正文、收件人、署名、照片和元数据，管理员后台可以查看。
- 保留期限：1/7/30 天（旧永久信不再新增，已有记录继续兼容）；过期或撤回后再保留 30 天清理；审计日志 180 天；管理员会话 1 小时。
- 管理员可批量标记风险/备注/审核/撤回、按筛选导出元数据（不含正文与照片），以及执行物理清理；清理后信件与后台记录立即删除，但对应审计日志保留 180 天。
- 管理员访问范围、审计记录字段、撤回方式（分享面板 / 管理链接 / 管理员撤回）。
- 长链接 `#l=` 与短链预览的差别。
- 应监管要求尽量减少引导用户使用密码：帮助弹窗不再提及密码/密文，隐私说明不再描述密码信件与密文边界；密码功能仍保留，入口仍收在分享面板右下角极淡小字里，点击才展开。

## 管理员监管后台

后台挂在 `/admin`，使用**独立的管理员凭证**，和写信人的 `ownerKey` 完全无关：`ownerKey` 只能管理自己那封信，不能进入后台；管理员会话也不能拿来打开普通管理接口。

### 配置（凭证不进仓库）

管理员密码推荐保存带独立随机盐的 PBKDF2 哈希，放在 Worker Secret 里：

```bash
# 本地生成哈希（不要把明文写进文件或提交到仓库）
node worker/hash-admin-password.mjs '你的管理员密码'
# 或避免进 shell 历史：
ADMIN_PASSWORD='你的管理员密码' node worker/hash-admin-password.mjs
# 输出形如 pbkdf2-sha256$100000$<salt>$<hash>（base64url）

npx wrangler secret put ADMIN_PASSWORD_HASH      # 填入上面输出的整串
npx wrangler secret put ADMIN_SESSION_SECRET     # 必填：独立的随机会话签名密钥（32+ 字节）
```

Workers 运行时 WebCrypto 的 PBKDF2 迭代上限是 **10 万次**（超过会抛错，服务端按未配置处理），所以脚本与校验都限定 `10000–100000`。旧版 64 位无盐 SHA-256 的兼容解析路径已经移除：线上 `ADMIN_PASSWORD_HASH` 已轮换为 PBKDF2（幂等保留原密码），格式不认识时登录返回 503。更换密码或怀疑泄露时，建议同时轮换 `ADMIN_SESSION_SECRET`，让旧会话签名一并失效。

没有设置 `ADMIN_PASSWORD_HASH`（或格式无法识别）时，`/admin` 始终停在登录页，登录接口返回 503，不会匿名放行。**`ADMIN_SESSION_SECRET` 是独立必填项**：会话签名不再回退 `ADMIN_PASSWORD_HASH`，缺失时即便密码校验通过也返回 503 `admin_unconfigured`（纯 KV 多管理员环境同样要求），避免多管理员或密码哈希兼职签名被伪造/500。本地开发可以在 `.dev.vars`（已在 `.gitignore`）里写这几项。

### 登录与会话

- `POST /admin/api/login` 校验密码（仅 PBKDF2-SHA256，带独立随机盐），失败按 IP 哈希计数：15 分钟内连续错 5 次返回 429，成功后清零。
- 登录成功签发 HMAC 签名的会话 token，放在 `HttpOnly; SameSite=Strict; Path=/admin` 的 cookie 里，有效期 1 小时；token 带随机 nonce。
- `POST /admin/api/logout` 除了清除 cookie，还会把 nonce 写入 `admin:revoked:<nonce>`（TTL 到原过期时间），之后携带旧 token 的请求一律 401；KV 跨地域传播通常为数秒级，极端情况下可能有短暂延迟。
- 后台页面响应头带 `X-Robots-Tag: noindex, nofollow`、`X-Frame-Options: DENY` 和带 nonce 的 CSP；所有后台接口响应都 `no-store`。
- 后台页面默认不内嵌任何信件数据，前端全部用 `textContent` 渲染；错误统一返回 `{ error }`，不暴露栈信息或 KV key 结构。
- 公开首页、`/s/:id`、`/m/:id` 里没有后台入口，也不含任何管理员字段。

### 数据与兼容

- 创建新信时同时写入 `admin:meta:<id>` 与 `admin:idx:<倒序时间>:<id>`（索引 metadata 里带可筛选的紧凑字段：主题 `t`、自定义照片标记 `p`、加密 `x`、撤回 `r`、风险 `risk`、审核 `rv`、最大打开次数 `m`、最近同步的打开次数 `v` 与最近访问 `a`，后续筛选/列表不必再逐个读 `admin:meta` 或 `views:`）。加密信不写 `to / from / snippet`，只保留密文存在标记、主题、时间、次数与风险。
- 每次成功打开（`POST /api/letters/:id/opened`）会把 `viewCount` 与 `lastAccessAt` 回写进 `admin:meta:<id>`，后台详情也会显示「最近打开」。
- IP 与 UA 只保存 SHA-256 截断哈希，后台详情也只显示截断后的哈希，不展示原始 IP。
- 旧信没有 `admin:meta` / `admin:idx`：后台详情会从原 `letter` metadata 与 `meta:<id>` 兜底读取，默认 `risk=none`、备注为空。
- 旧信补建不再阻塞后台请求：列表/总览发现 `admin:booted` 为空时立即返回 `indexing: true`，把补建交给 `ctx.waitUntil()` 分片执行（单次 15 秒时间预算，超时保存 `admin:backfill` cursor 并标记 `paused` 等下一次请求接着跑）。补建分两阶段：先统计有效 `letter:<id>` 键数得到总数 `total`，再逐页扫描并校验已有 `admin:meta` 与索引 metadata 的字段完整性（缺字段的旧记录会按规范化默认值自动修复并累计 `repaired`）；后台页面会显示“旧信索引正在后台补建：已处理 X / Y 封”，并自动轮询刷新，也可点「补建旧信索引」调用 `POST /admin/api/backfill` 手动启动。
- 后台列表按创建时间倒序，用 KV 原生 cursor 分页；索引 key 用倒序时间做前缀，所以不需要全量拉取。列表接口直接支持按关键词、收件人、署名、主题、加密状态（`encrypted`）、风险等级（`risk`）、审核状态（`reviewed=0|1`）、审核时间（`reviewedSince` / `reviewedUntil`）、创建时间与状态筛选；索引 metadata 带 `reviewedAt`（`rv`）、`viewCount`（`v`）与 `lastAccessAt`（`a`），旧索引缺失时回退读后台记录/`views:` 键。状态筛选与列表/导出显示的 `status` 用同一优先级（撤回 > 过期 > 次数用完 `limit` > 正常 `normal`），次数用完的信不会混进「正常」；`status=limit` 直接用索引里的 `v` 判断，不再逐封读取 `views:`。筛选会按页扫描，每页请求最多扫 25 段索引（`MAX_SCAN_PAGES`），条件稀疏没凑满时仍返回 `nextCursor` 与 `scannedPages`，下一页接着扫、不会跳过未检查的记录；测试覆盖了稀疏条件跨 10 段以上索引与筛选后分页不重不漏。数据量继续增长时可迁移到 D1 / Durable Object。
- 加密信件：后台只显示「信件已加密，服务端无法查看正文」与密文存在状态，**不提供解密入口、也不设后门**，也不会把密文当正文返回。产品上明确选择保留端到端加密与“不可人工逐封审核”的边界：遇到举报/申诉只能撤回、清理或要求写信人/收信人提交原文配合，需内容可审核时只能改用未加密信件；不会为了审核在现有加密机制里加解密后门或托管密钥。
- 未加密信件的照片不放进详情 JSON：详情只返回 `hasPhoto` 与 `photoUrl`，前端按需请求 `GET /admin/api/letters/:id/photo`，避免大 base64 把详情接口和页面拖重。
- 管理员撤回会同时更新 `letter:<id>` 的 `r=1`，所以原 `POST /api/letters/:id/revoke` 与公开 `GET /api/letters/:id` 的过期/撤回/次数逻辑都保持不变；写信人撤回与管理员撤回（含批量撤回）都会删除 `meta:<id>` 预览摘要。
- 短链预览的隐私边界：`/s/:id` 只有在信件仍可打开时才注入收件人/署名/摘要；已撤回、已过期或打开次数用完的信统一显示中性标题「这封信现在打不开了」，不再从 `meta:<id>` 或 `letter` metadata 里泄露内容。预览摘要 `meta:<id>` 新增 `m`（最大打开次数），用于判断次数是否耗尽。
- 后台支持勾选当前页批量标记风险、追加备注（追加在原备注后，不覆盖）、标记/撤销审核、撤回、物理清理；批量操作逐条执行并逐条写审计，再补一条 `batch_completed` 汇总（操作范围数量与成功/失败数），结果逐项返回；后台把「未找到」单独显示为跳过数量，与真正的失败分开汇总。批量追加备注时如果“旧备注 + 新备注”合并后超过 1000 字，该条直接拒绝并返回 `note_too_long`，旧备注原样保留，不再从末尾静默裁切。
- 勾选状态只对当前页有效：翻页/重新查询自动清空，列表自动刷新也会剔除当前页之外的 ID；批量栏固定显示“批量操作仅作用当前页已勾选的信件”，已选数量标注“（当前页）”，并显示 ID 列表（可一键清空），撤回与物理清理的确认框会列出涉及 ID，且服务端限制单次最多 100 封。
- 后台可按当前列表筛选导出 JSON / CSV 元数据（收件人、署名、摘要、次数、风险、备注等，不含正文、照片、密文）；单次最多 1000 条、超出标 `truncated`，JSON 带导出时间/条数/截断/上限/筛选条件，CSV 带 UTF-8 BOM（文件头写入导出时间、筛选条件、是否截断与实际条数）并对 `= + - @` 开头字段加前缀防公式注入，响应头同时带 `x-export-count` / `x-export-truncated` / `x-export-limit`；导出审计的 `detail` 会带上生效的筛选条件（`filters=…`），条件太长放不进 160 字摘要时改记 `filter_hash=…`，并把完整条件另存到 `exportfilter:<hash>`（保留 180 天）。后台导出请求带 20 秒超时中止、导出期间禁用按钮防重入、失败后恢复按钮并延迟释放 Blob URL。
- 导出与批量操作按后台会话做冷却（默认导出 30 秒、批量 5 秒，可用 `ADMIN_EXPORT_COOLDOWN` / `ADMIN_BATCH_COOLDOWN` 调整，测试里设为 0）；被冷却拒绝或参数校验拒绝的请求同样写入审计（`result=rate_limited` / `rejected`），并返回 429 与 `Retry-After`（或 400）。
- 物理清理（单封或批量）会删除 `letter / meta / views / admin:meta / admin:idx`，短链立即 404；旧信如果 `letter` metadata 与 `admin:meta` 都缺 `createdAt`，会按 `admin:idx:` 前缀扫描并清理末尾匹配该 ID 的索引；被清理的恰好是最近打开的信时，会一并清除 `admin:lastAccess` / `admin:lastAccessId`。审计日志保留 180 天，不会被清理。
- 审计写入失败会自动重试一次；普通标记/备注/审核等操作仍保持“先操作、后记日志”，导出与物理清理这类合规敏感操作会检查审计结果，写入失败时返回 `500 { error: "audit_failed" }` 且物理清理不执行删除；批量操作无论清理还是标记/备注/审核/撤回，单条审计写入失败都会在 `results` 里逐项返回 `audit_failed`（批量清理不执行删除）。
- 后台审计页支持按操作类型（登录成功/失败、查看、风险标记、备注、审核、撤回、物理清理、批量汇总、导出等）和信件 ID 组合筛选，与后端 `action` 参数对齐。
- 后台总览统计每次最多扫描 50 页索引（约 5 万条）；未扫完时返回 `truncated: true` 与 `scannedPages`，页面用黄色提示条明确“统计未覆盖全部信件”，总数与分类数字可能偏少，规模继续增长后应改用 Durable Object 或独立计数器。统计页同时展示当日接口异常分类计数（近似，可据此发现刷量/爬虫/兼容性问题）。后台列表、统计、审计等 GET 请求在网络失败、超时或 5xx 时自动短退避（600ms）重试一次，写操作与导出不自动重试；页面每 30 秒向 `/admin/api/session` 查询剩余时间，剩余约 5 分钟时提示重新登录，并在重新登录/401 前把未保存的后台备注暂存到 `sessionStorage`（`shuxin-admin-pending-v1`），重新登录后尝试恢复；正常退出或保存备注成功后清除暂存。
- 后台总览卡片可点击作为快捷筛选（总计、未加密、已加密、已撤回、已过期、高风险、已审核、未审核、加密待审核），点击「加密待审核」或工具栏「只看加密未审核」都会先清空其它条件，避免叠加旧筛选导致队列不全；统计接口新增 `expired`（未撤回且已过期的数量）。
- 后台接口请求带 20 秒超时（`AbortController`），网络失败/超时转成中文提示；详情里的标记风险、审核、追加/覆盖备注、撤回按钮在请求期间禁用，避免连点导致重复追加备注；管理页 `/m/:id` 的撤回按钮在数据加载成功前保持禁用，网络异常时给出可读提示。
- 后台页面补了请求竞态与连点保护：列表、详情、审计、总览各自带请求序号，慢的旧响应回来时直接丢弃，不会覆盖新查询；详情加载期间操作按钮先锁住，加载失败时清空当前详情并给出中文错误；列表行内「撤回」用当前行按钮禁用并只刷新列表（只有详情正显示这封信时才重拉详情），提示写到对应区域；物理清理、批量执行、导出同样防连点；登录失败锁定后登录页会提示还需等待的秒数，错误区带 `role="alert"`；审计筛选框按回车、切换操作类型即查询。导出读取 `admin:meta` 与 `views` 改为每批 10 条并发，最多 1000 条时不会因为逐条串行 KV 读取拖到超时。
- 审计动作包括 `admin_login_success`、`admin_login_failed`、`admin_logout`、`letter_viewed`、`letter_reviewed`、`letter_flagged`、`letter_revoked_by_admin`、`note_added`、`risk_changed`、`letter_purged`、`batch_completed`、`data_exported`，记录操作人、信件 ID、时间、结果与摘要，保留 180 天。摘要字段同时写入 KV metadata，列表读取不再对每条记录单独 GET；旧日志没有完整 metadata 时自动回退读 value。

## 部署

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
- **两项同时存在才会启用**；任一缺失（或本地没有配置）时 `/api/config` 返回 `{ turnstile: null }`，前端直接生成，服务端也跳过校验，方便本地开发与降级。

前端细节：启动时预取 `/api/config`，点击「生成链接」后把验证卡片叠在分享面板上方（背景与分享面板设为 `inert`，Tab 锁在卡片内，Esc/取消后焦点回到「生成链接」）；组件加载失败、超时、过期或验证失败都会在卡片里给出原因和「重试」；验证失败时分享面板保留草稿并显示「重新验证」。验证通过后加密仍只在浏览器本地完成，token 与密文一起提交。CSP 已放行 `https://challenges.cloudflare.com`（`script-src` / `connect-src` / `frame-src`）。顶部字标「见信如树」右侧有一道细竖线和一句来自一言公开接口（`https://v1.hitokoto.cn/?encode=json&charset=utf-8&max_length=32`）的短句：页面启动时先立刻显示一句按日期挑选的站内内置默认句子，再异步请求一次（6 秒超时、不带凭据与 referrer），成功后替换为今日一言；请求失败、超时或返回为空时保留内置句子，标题区不会空着，也不阻塞启动；短句放得下就静态省略号显示，超过可用宽度时自动复制一份首尾相接、按约 26px/s 匀速向左无缝循环滚动（`prefers-reduced-motion` 下保持静态，字体加载完成和窗口缩放后会重新测量）；CSP 的 `connect-src` 已放行 `https://v1.hitokoto.cn`，隐私说明中同步披露该请求会向一言暴露常规请求信息（IP/UA），不发送任何信件内容。测试可用 Cloudflare 官方 dummy key（sitekey `1x00000000000000000000AA`、secret `1x0000000000000000000000000000000AA` 永远通过），本地联调时用 `wrangler dev --var TURNSTILE_SITE_KEY:... --var TURNSTILE_SECRET:...` 传入即可。

## 本地开发

```bash
npm ci                 # 按 package-lock.json 安装（wrangler 版本固定为 4.42.0）
npx wrangler dev       # http://127.0.0.1:8788，KV 用本地模拟，不需要登录
npm test               # Worker 单测（1093 条断言，含漫游空间公开信/审核/加载占位/草稿/遥测/「我种过的树」等第二十至二十五轮）…
npm run check          # 发版自检：版本号一致性、关键文件、字体体积（≤300KB）、前后端主题清单/文案一致、PWA manifest、SW 预缓存覆盖、安全头（含 COOP）、Wrangler 配置与各轮工程断言
npm run lint           # ESLint 9：Worker、public/js、Service Worker、E2E 与配置（未使用变量/空 catch/事件名/DOM 竞态等）
npm run test:e2e       # Playwright（本地自动拉起 Turnstile mock 8788、Worker 8787、Turnstile Worker 8789）
npm run monitor        # 线上持续健康检查（见上文，优先用只读 MONITOR_TOKEN；否则用专用 viewer 账号）
npm run admin:hash -- '你的管理员密码'   # 生成带盐 PBKDF2 哈希
```

单测不依赖 wrangler / miniflare：`worker/test.mjs` 里用一个内存 KV 与 `FakeCounters`（直接实例化 `Counters` 并按对象排队串行执行）调 Worker 的 `fetch`，改接口时先跑一遍；本地 `wrangler dev` 会按 `wrangler.toml` 的迁移自动模拟 `COUNTERS` Durable Object，没有绑定的旧测试环境走 KV 兜底。仓库提交了 `package-lock.json`，本地与 CI 用 `npm ci` 安装，安装结果可复现；升级 wrangler 时同步改 `package.json` 并重新生成锁文件。`.github/workflows/ci.yml` 会在 push / PR 时自动跑 `npm run lint`、`npm test`、`npm run check`、版本门禁、`wrangler deploy --dry-run` 与 Playwright E2E。`package.json` 的 `devDependencies` 精确锁定 `@playwright/test` 1.64.1、`@axe-core/playwright` 4.14.1、`eslint` 9.39.2、`wrangler` 4.42.0，并写入 `package-lock.json`，CI 使用 `npm ci` 安装，不再临时 `npm install --no-save`。E2E 用例位于 `tests/e2e/`：`core.spec.mjs`（启动/主题/字数/短链/限次/隐私）、`flows.spec.mjs`（加密信创建/错误密码/正确密码解锁、照片像素化与非法/超大图拒绝、管理链接撤回与按钮状态、本地 Turnstile mock 先验证后生成）、`a11y.spec.mjs`（axe-core WCAG 2A/AA 对比度、390/360px 溢出与重叠、深色模式、帮助弹窗焦点锁）、`pwa.spec.mjs`（预缓存、离线降级页与更新提示条，缓存名与 `?v=` 从当前 `sw.js`/`index.html` 动态读取）、`roam-mine.spec.mjs`（「我种过的树」按本机凭证回查、自删并清理过期记录）、`visual.spec.mjs`（移动/桌面首页、分享面板、深色隐私页截图基线 `tests/e2e/visual.spec.mjs-snapshots/`，容差 2%）。axe 检查显式忽略 `nested-interactive`（首页 `#card[role=button]` 内含可编辑输入控件，属卡片可点设计）。

只改前端时也可以 `python3 -m http.server 8787`，这时没有接口，分享会自动走长链接。

## 细节

- 树形随机：每次撕开或阅读页再长一次都用新的随机种子；主干高矮/微倾、高位侧枝与低位侧枝的长度和张角在受控区间内小幅变化，分叉角度/长度也收窄范围，并把枝条角度与坐标夹在画面内，保证每次形态不同但端正、不越界、不垂枝。
- 卡片尺寸固定 300×400，布局用 CSS 变量 `--s` 按视口缩放；宽屏卡片偏左、缩略图竖排；横屏按钮移到右侧。页面声明 `interactive-widget=resizes-visual`，打开软键盘时不再缩小信纸和按钮（布局基准用键盘弹出前的布局视口，兼容把 `innerHeight` 一起缩小的内核）；写信阶段只把信纸按需轻轻上提，让正文输入区完整露在键盘上方，同时给顶部字标和「写好了」按钮留出净空、互不遮挡，收起键盘后回到默认位置。
- 所有像素画都用 2px 网格落笔，缩略图直接从封面裁切。
- 树枝递归生成；挂到树上时卡片改用一张烘焙快照，压在枝叶之上；落枝有回弹，开信时卡片会先抬起再摆正。
- 正文行高 `1.66`，字号 12px→9px 自适应；信纸左下角常驻「名字 n/14 · 署名 n/14 · 正文 n/300」计数，接近上限变色。收信人/署名/正文到上限会直接阻止继续输入并 toast 提示，不再静默裁字；阅读端不删字——缩到 9px 还放不下就变成可滚动文本框（`pointer-events` 仅在该状态下打开，`touch-action: pan-y`，键盘也可聚焦滚动）。粘贴改用 `setRangeText` / Selection API，`execCommand` 只留作老浏览器兜底。
- 分享面板提供「返回修改」：撕开长成树后可以带着照片、主题、姓名和正文回到写信面继续改，不会重播碎纸/长树动画；如果已经生成过链接，返回前会确认旧链接仍指向旧内容。
- 分享面板的打开次数提供不限 / 只看一次 / 3 次 / 5 次，和后端 1–99 的范围对齐。
- 上传照片会优先用 `createImageBitmap(..., { imageOrientation: 'from-image' })` 按 EXIF 方向摆正再像素化，避免手机竖拍照片在树冠/信封上横躺或倒置；不支持该选项的浏览器退回普通 `Image` 加载。上传前先做本地校验：类型只接受 JPG/PNG/WebP（与服务端白名单一致，GIF/BMP/AVIF 直接提示换图）、文件体积（≤12MB）；并从文件头先读 PNG/JPEG/WebP 的宽高，在解码前就拒绝最长边 >12000 或总像素 >4000 万的图片（防止解压炸弹拖垮手机内存），解码后再校验一次尺寸，不合格直接提示换图/缩小，不进入像素化。
- 写完信后的动效（`js/tree.js` 的 `Fx.shred` / `Fx.grow({ fromHeap: true })`）：卡片先滑到横置碎纸机上方，再被槽口吞入（卡片只露出槽口线以上部分，机器轻微抖动、黄灯亮起）；被吞掉的每一行按 16×21 的像素网格切成小方块，从机器下方喷出、受重力下落，按拱形轮廓堆成一座小土丘（落满后沿坡滑到脚边）；随后机器淡出，碎片分批沿弧线飞向树冠成为叶子（颜色从封面像素过渡到树冠色），剩下的深色碎片落在树根周围当落叶残渣；树长成后起一阵风（约 0.4s 升到峰值、保持 0.6s、1.5s 慢慢回落），约 8.5% 的叶子向斜上方飘散淡出，同时分享面板出现、卡片落回枝头。整段约 5.7 秒，手机上 60fps；`prefers-reduced-motion` 时直接跳到长成的树。
- 交互与无障碍：首页主标题用 `<h1>`，并提供 `<noscript>` 提示（禁用 JavaScript 时说明页面需要在浏览器里运行）；小字（隐私链接、字数计数、提示文案、隐私说明页的表格头/页脚等）对比度提升；窄于 360px 的屏幕收紧封面缩略图间距避免溢出；减少动效时禁用的按钮不再闪烁。收信人/署名补 `aria-placeholder` 与 `aria-describedby`（字数上限对读屏可见）；帮助弹窗打开后焦点移入关闭按钮、Tab 焦点锁在弹窗内、关闭（含 Esc）后焦点回到触发按钮；解锁密码输入框旁常驻「密码不可找回」提示，并提供显示/隐藏密码按钮；分享密码区为应监管要求尽量不引导加密码，整体收进分享面板右下角极淡的小字「加个密码」里，点击才展开，展开后才显示密码输入与「密码不可找回」提示（有密码时小字变为「已加密码」）；阅读端「再长一次」下方有小字说明不会重复计入打开次数；网络失败退回长链接时显示长链接字符数与截断风险提示；阅读端照片带 `alt` 与 `decoding="async"`。`resize` 与 `visualViewport.resize` 合并到同一帧布局，避免软键盘/横屏重复重绘。首页补标准 `mobile-web-app-capable`（保留 `apple-` 兼容旧 iOS）；所有按钮显式 `type`，分享选项与密码锁包进 `<form>`（回车提交、密码管理器/读屏语义，回车不会重复触发）；360px 及以下把七枚封面缩略图收小到 36px 并拉开间距（330px 以下再收一档）；移动端密码/链接输入用 16px 避免 iOS 聚焦时自动缩放；页面设置 `overscroll-behavior:none` 抑制橡皮筋。
- 阅读端正文设为只读（`readOnly`），滚动长信时不会弹出键盘或误改文字；长信打开后焦点移到纸面便于键盘 PageDown 滚动。分享阶段自动把焦点移到「生成链接」，生成后移到「复制链接」；「再写一封」回到封面时焦点回到翻面按钮；解锁错误提示 `role="alert"`、分享提示与长链接提示 `aria-live="polite"`；密码框内按 Enter 直接生成链接，聚焦链接输入框自动全选；首页预加载像素字体（`<link rel="preload">`）并声明 `color-scheme: light dark`（与浅/深色主题一致）。
- 几个容易卡死的边角都补了兜底：碎纸/长树动效抛错时恢复到可继续编辑的封面（`recoverFromCommit`），不会锁在 busy 状态；「再写一封」会清掉上一封的自定义照片缩略图、`card` 的透明/过渡/掉落状态；分享成功后点撤回如果网络异常会恢复按钮并提示；启动流程任何异常都会落到「打不开」或启动兜底（这个兜底现在能盖住已启动但后续出错的页面），不留白屏；长链接/密文里非字符串字段做了类型清洗，`#l=` 里超过 400KB 或非 `data:image/` 的照片字段会被忽略。
- 生成链接前的人机验证小卡片：标题「确认一下，是你本人在寄信」，内嵌 Cloudflare Turnstile；它作为第二层模态叠在分享面板上方（分享面板与背景都 `inert`，Tab 锁在卡片内，Esc/取消关闭并把焦点还给「生成链接」）。加载/超时/过期/校验失败都有中文提示与「重试」；验证不过时分享面板保留草稿并提示「重新验证」，不创建设置次数限制的短链。托管模式下 Turnstile 常无感通过，所以收到 token 后先显示「验证通过」与对勾提示，停留 650ms 再关闭并继续生成；停留期间按 Esc 可取消且不丢草稿。
- 分享面板与密码锁改为真正的模态层：带 `role="dialog"` / `aria-modal="true"`，打开时把背景节点设为 `inert`，Tab 在面板内循环，关闭/解锁后释放 `inert`；帮助弹窗仍用原生 `dialog`，点内边距不误关。
- 照片格式前后端对齐：前端 `accept` 与校验只保留 JPG / PNG / WebP（去掉 GIF / BMP / AVIF 的尝试），错误提示与服务端白名单一致，减少无效格式上传。
- 加密短链接生成失败时草稿仍留在当前页面，分享面板上用常驻提示区分网络、限流（显示等待秒数）、参数和体积问题，按钮变成「重试生成」，不会退回会丢失密码的长链接，也不让用户误以为内容丢了。
- OG 图统一使用 PNG（`og:image` / `twitter:image` 都指向 `/og.png`，`og:image:type` 为 `image/png`）；`og.webp` 文件与缓存规则已移除，Service Worker 不再预缓存 `og.png`（非首屏资源，交给运行时缓存）。
- 草稿自动保存：普通信的收信人、署名、正文、封面主题、照片与分享选项写入当前标签页的 `sessionStorage`（`shuxin-draft-v1`，约 180ms 防抖并在 `pagehide` 落盘），刷新/误关同标签页后恢复；生成链接成功（含退回长链接）、撤回、再写一封或关闭标签页后清除。在分享面板填入密码的瞬间（以及提交前兜底）草稿立刻降级为只含 `theme / expires / maxViews` 的加密草稿，正文、姓名、照片不落本地，密码从不保存。只有填了实质内容（正文、收件人、署名、照片或分享密码）且未生成链接时，离开才会提示；翻到空白信纸不拦截。点击站内链接（隐私说明等）走站内确认对话框，明确区分「保留草稿并离开」「放弃草稿」「继续写」；刷新、关闭标签等浏览器级离开仍由 `beforeunload` 原生确认兜底。
- 长链接降级提前估算：普通信在分享面板打开、修改密码框与点「生成链接」前，按当前 payload 估算退回 `#l=` 时的 URL 长度；超过 500 字符就在生成前提示“若短链生成失败会退回约 N 字符的长链接”，加密信不退回长链接所以不显示该提示。
- 服务端照片结构收紧：不再只看文件头——PNG 逐块校验 CRC，并用 `DecompressionStream('deflate')` 真实解压全部 IDAT，核对扫描线字节数、每行 filter 类型与 IHDR 尺寸一致；JPEG 按段检查长度并在 SOS 后走到 EOI；WebP 校验 RIFF 总长度与 chunk 边界（VP8X/VP8/VP8L），同时保持 120×160 与 160KB 上限。Worker 运行时没有重编码器，不做重采样，后台照片接口按白名单 MIME + `nosniff` 返回。
- 密码表单无障碍：分享选项与密码锁两个 `<form>` 各带一个 `sr-only`、`tabindex="-1"`、`aria-hidden="true"` 的隐藏 `input[name="username"][autocomplete="username"]`，消除浏览器“密码表单缺少 username”警告；`contenteditable` 姓名框保留 `role="textbox"` / `aria-label` / `aria-placeholder` 播报。
- 浅色 / 深色主题：首页与隐私页声明 `meta color-scheme: light dark` 及两条 `theme-color`（浅色 `#d9dbdd`、深色 `#17191d`），`style.css` 与隐私页在 `prefers-color-scheme: dark` 下切换为深灰底、浅色文字的完整配色（标题、按钮、分享面板、弹窗、输入框、选项芯片、管理提示与焦点圈都有对应深色样式）；封面与信纸仍保持浅色纸张，纸上的深色正文对比度不变。
- PWA：`manifest.webmanifest` 新增「写一封」快捷方式（`/?write=1`），首页启动识别后清掉查询参数并直接翻到写信面；maskable 图标内容均落在中央安全区内，`start_url` / `theme_color` / `background_color` 与页面一致。
- `robots.txt`：静态提供站点规则，`Allow: /` 与 `Allow: /s/`（短链需要被抓取以生成聊天预览），`Disallow: /admin`、`/admin/`、`/m/`、`/api/`；`_headers` 设 1 小时缓存，Worker 也保留同源兜底路由并限制只读方法。
- 服务端名称与正文规范化：`to` / `from` 与未加密正文在入库前统一 NFC、去除零宽/双向控制/变体选择符等不可见格式字符，名字再 trim 并折叠连续空白，摘要、后台列表/筛选/详情与前端阅读端使用同一口径（前端同样规范化后再提交与展示）；照片服务端仍只做文件头与结构校验（PNG 解压核验 IDAT + CRC、JPEG/WebP 分段检查），不做完整图像解码、像素内容审核或服务端重采样，隐私页与后台详情均明确披露。
- 前端请求竞态：主站创建链接、配置加载与撤回使用递增序号（`createSeq` / `revokeSeq`），面板关闭、返回修改、重写或切换信件后迟到的旧响应直接丢弃，不再覆盖当前面板状态或按钮文案；像素字体栈补 `PingFang SC` / `Microsoft YaHei` / `Noto Sans CJK SC` / `system-ui` / `sans-serif` 系统字体兜底。分享成功页新增提示：管理链接和密钥需要单独保存，丢失后无法重新获取，也无法自助撤回。
- 阅读端交互防误触：点击正文（`textarea`）、输入框、按钮、链接等可交互元素不会触发卡片翻面——以前在可滚动长信里点一下正文选字/滚动，卡片会被翻回封面；上锁的信在解锁前点封面也不会把空白信纸翻出来。翻面写字后 520ms 的自动聚焦如果期间已点「写好了」回封面会取消，不会在封面上把手机键盘弹起来；重选照片/切主题/重新写时，正在解码的旧照片任务会作废，不会在切主题后又被旧照片盖回去；短链读取与打开上报带 12 秒 / 8 秒超时，网络卡住会落到离线提示而不是一直空转；帮助弹窗点内边距不会误关，只有点遮罩才关；解锁错误提示在重新输入时自动收起。
- 碎片生命周期显式命名：`queued → falling → heap → flying / ground / vanish → canopy / gone`；叶子带 `t / dur / freq / ph / amp / front`，前层稍晚冒出并轻微过冲，前后层摆幅（1.7×）、频率、相位各不相同；飞升过渡色按 20 档量化缓存，不每帧拼字符串。
- 运动参数集中在 `style.css` 的 `:root`（`--ease-soft` / `--ease-out` / `--ease-spring`、`--dur-fast/normal/slow`、`--stagger-step`）；首屏分三组交错（卡片 → 7 个封面缩略图 → 底部按钮），分享/锁面板内部按组交错，`--i` 由 JS 写入，不再写死 `nth-child`。
- 卡片倾斜改为目标值 + 当前值，由一条 UI RAF 每帧按 `1 - exp(-14·dt)` 收敛，背景柔光同源；鼠标离开/失焦后自然回正。写信前整张卡片可按住拖拽（位移 ±18%/10%/6% 有界，随横向位移倾斜 ±3.2°），松手用弹簧（刚度 170、阻尼 18）带初速回弹；拖拽用指针捕获，触屏不触发倾斜；翻面写字、阅读、上锁、忙碌与减少动效时禁用拖拽；松手后补发的 click 会被吞掉，不会误触翻面。写信前卡片带 `tabindex/role/button`，Tab 可聚焦、Enter/空格翻开写信。
- 减少动效：碎纸和生长不播动画、树静态一帧，入场延迟归零、拖拽/倾斜/阵风全部关闭，装饰性的循环动画用 `animation:none` 停掉。
- 空闲不烧 CPU：没有树的时候不跑 `requestAnimationFrame`，切到后台直接停（UI 的倾斜/拖拽 RAF 也一起停）；树长完后树干烘焙、叶片按颜色合批、30fps 按时间节流重绘（`now - lastDraw < 31ms`，不依赖刷新率），阵风与吹叶期间恢复 60fps。
- 前后端主题 ID（`leaves / petals / ginkgo / maple / snow / wave`）与名称（绿叶 / 粉樱 / 银杏 / 枫红 / 雪林 / 海浪）由 `npm run check` 做一致性校验，后台筛选与标签、首页按钮文案必须与 `js/art.js` 对齐；后台主题筛选额外包含 `custom`（自定义）用于筛选上传过自定义照片的信件。
- 信纸（信封内页）六种内置主题都有四周边缘装饰：绿叶/粉樱/银杏/枫红沿用叶、花瓣、银杏、枫叶边框，雪林使用霜枝、雪花与雪屑边框，海浪使用波纹、浪花、贝壳与水珠边框；上传自定义照片后，内页边缘装饰改为从照片本身取色——沿边铺一圈照片像素拼贴，再用同色像素叶片/小花点缀。后台列表/详情/导出会把上传过照片的信件主题显示为“自定义”（底层主题仍保留用于纸色与树色），`theme=custom` 可筛选照片信、内置主题筛选会排除照片信；旧记录在补建索引时会读取载荷自动补上 `customTheme` 与索引 `p` 标记。
- 收信人或署名留空时，阅读端显示「亲爱的朋友」，也不画那根孤零零的破折号。
- 首页有 PWA `manifest.webmanifest`（含 `id: "/"`）与 180/192/512 像素树图标，以及 512 的 `maskable` 适配图；隐私说明在 `/privacy`，首页左下角和帮助弹窗都有入口。
- 打开次数语义：阅读页完整渲染（树长完）后上报，不等用户点开卡片；加密信在密码正确、本地解密渲染后才上报。

## 发版注意

- `public/_headers` 给 `/js/*`、`/style.css`、`/fonts/*` 设了 `immutable` 长缓存，靠 URL 上的 `?v=` 换版本。**改前端必须同步改版本号**：`public/index.html` 里的 `style.css?v=` / `app.js?v=` / `boot.js?v=` / `boot-legacy.js?v=` 与 modulepreload，`public/js/app.js` 里 import 的 `art.js?v=` / `tree.js?v=`，以及 `worker/index.js` 里管理页引用的 `manage.js?v=`；`npm run check` 会检查这些版本号是否一致。**每次更新静态资源时同步提升 `public/sw.js` 的 `CACHE`（`shuxin-vN`）**（当前 `shuxin-v58`，对应前端 `?v=73`、`APP_VERSION=73`）。CI 的版本门禁（`worker/version-gate.mjs`）会比较基准提交：改了前端资源却没提升 `?v=` 与 `CACHE` 版本会直接失败。`PRECACHE` 只收首屏必需资源，脚本/样式带 `?v=` 严格匹配，不再预缓存非首屏的 `og.png`；逐项 `try/catch` 容错安装，单个资源失败不会让整份预缓存失效。
- 发布新代码前确认线上 `ADMIN_PASSWORD_HASH` 已是 `pbkdf2-sha256$` 且迭代次数不超过 10 万（本轮已把线上 Secret 轮换为 10 万次 PBKDF2，原密码不变）；新代码已移除旧版无盐 SHA-256 兼容路径，未轮换就部署会锁死后台。
- `wrangler.toml` 新增 `COUNTERS` Durable Object 绑定与 `new_sqlite_classes = ["Counters"]` 迁移（tag `v1`）；首次部署会自动创建迁移，旧 KV 数据无需搬迁，已有 `views:<id>` 会在该信第一次打开时作为 DO 计数基数继续累加。
- 公开页面（首页、`/s/:id`、`/privacy`、`/m/:id`）都带限制型 CSP：`default-src 'self'`，脚本只允许同源、Cloudflare Web Analytics 信标与 Turnstile（`https://challenges.cloudflare.com`，同时放行 `connect-src` 与 `frame-src`），`connect-src` 另放行首页字标旁一言短句的公开接口 `https://v1.hitokoto.cn`（启动兜底和管理页脚本都已拆成独立文件，**不再保留 `script-src 'unsafe-inline'`**；后台页面用 nonce CSP），样式、连接、字体、`data:`/`blob:` 图片也限制在同源与 CF 信标；同时带 HSTS、`nosniff`、`Referrer-Policy: no-referrer` 与 `Cross-Origin-Opener-Policy: same-origin`（`_headers` 与 Worker 兜底响应都已补上）。
- 所有页面与静态资源都带 `Strict-Transport-Security: max-age=31536000; includeSubDomains`（`_headers` 与 Worker 两条路径同步设置）。
- Cloudflare 免费版 Bot Fight Mode 依赖 JavaScript Detections（`enable_js`），会在 HTML 末尾注入一条带动态 ray / 时间戳的内联脚本（加载 `/cdn-cgi/challenge-platform/scripts/jsd/main.js`）。脚本每请求都变，固定 SHA-256 hash 无法稳定匹配；放宽 `script-src 'unsafe-inline'` 又会削弱 CSP。因此已在 Cloudflare Zone 关闭 Bot Fight Mode 与 JavaScript Detections（`bot_management: { fight_mode: false, enable_js: false }`），控制台 CSP 报错随之消失，**CSP 本身没有放宽**。创建链接仍有 Turnstile 人机验证，Worker 侧仍有创建/打开限流；若以后重新开启 Bot Fight Mode，需要改用 nonce CSP 或接受该控制台报错。
- 安全边界：Turnstile 必须同时配置 Worker 变量 `TURNSTILE_SITE_KEY` 与 Secret `TURNSTILE_SECRET` 才启用，缺一会跳过验证只剩 IP 限流（本地开发方便；线上两项均已配置，`/api/config` 返回 siteKey）。Worker 只读取 Cloudflare 覆盖后的 `CF-Connecting-IP`，站点只通过 Cloudflare 自定义域（橙色云、Proxied）提供服务、没有可绕过的源站地址；**禁止关闭代理或把 Worker 源站/其他直连地址暴露给公网**，否则客户端可伪造 `CF-Connecting-IP` 绕过限流。管理员密码哈希、会话撤销、`noindex`、`frame-ancestors 'none'` / `X-Frame-Options: DENY` 均已具备。
- Service Worker 会跳过 `/api/`、`/s/`、`/admin`、`/m/`，不会把后台页面或接口响应写进缓存。
- 页面兜底：脚本 6 秒没起来会自动重载一次（每个会话一次），再失败就显示「没加载出来」和重试按钮，不会留一张白纸。


### 健康检查、冒烟、预览与回滚

- `GET /api/health`：轻量健康检查，只探测 KV 可读并返回 `{ ok, version, kv, counters, time }`，不暴露配置或内部细节；KV 不可读时返回 503。
- 发布后冒烟：`npm run smoke`（或 `node worker/smoke.mjs https://caducous.indevs.in`）检查健康接口、前端版本一致、首页/隐私页/入口脚本/SW 缓存版本。
- 自动化：所有 workflow 都显式声明最小权限（普通 job 仅 `contents: read`，`preview.yml` 为评论另加 `pull-requests: write`）。
  - `.github/workflows/ci.yml`：push / PR 时跑 `npm run lint`（ESLint 9 flat config，覆盖 Worker、`public/js`、SW 与 E2E 脚本）、`npm test`、`npm run check`、版本门禁、`wrangler deploy --dry-run`，以及 Playwright E2E（`mobile-chromium` 390/360px + `desktop-chromium` 视觉基线，本地自动拉起 Turnstile mock 与两个 `wrangler dev`）。
  - `.github/workflows/deploy.yml`：push 到 main（或手动）时用 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` 部署，部署前跑 lint 与单测/自检，部署后自动冒烟。
  - `.github/workflows/preview.yml`：PR 上 `wrangler versions upload --config wrangler.preview.toml --preview-alias ...` 上传不切流量的预览版本，`LETTERS` 绑定独立预览 KV `shuxin-letters-preview` 并注入 `PREVIEW_READONLY=1`；预览域（`*.workers.dev`）或 `PREVIEW_READONLY=1` 时所有非 GET/HEAD 的 `/api*`、`/admin/api*` 请求直接返回 `403 { "error": "preview_readonly" }` 和 `x-shuxin-preview: readonly`，预览页面不能创建/撤回/清理信件、写遥测或登录后台，不会污染生产 KV/DO；生产域 `caducous.indevs.in` 与本地 `localhost/127.0.0.1` 正常可写。
  - `.github/workflows/backup.yml`：每周日 UTC 03:17 自动备份生产 KV 并加密上传（见下节）。
  - `.github/workflows/monitor.yml`：每 30 分钟运行 `worker/monitor.mjs` 持续检查线上健康（见下节）。
  - `.github/workflows/rollback.yml`：按版本 ID 一键回滚并冒烟。
- 手动回滚：`npx wrangler deployments list` 找到上一个正常版本 ID，再 `npx wrangler rollback <version-id>`；GitHub Actions 里也可触发 “Rollback production” workflow。

### KV 备份与恢复手册

1. 生成 Cloudflare API Token（权限：Account → Workers KV Storage → Edit；只读备份时给 Read 即可），记下 Account ID 与 KV 命名空间 ID（`wrangler.toml` 里 `b5fdd394bfea4afabb7cc1179b10a6fb`）。
2. 备份（二进制安全，逐键读取后 base64 保存，包含 `letter:` gzip 值、`meta:`、`admin:meta:`、`admin:idx:`、`views:`、`audit:` 等）：
   `CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... KV_NAMESPACE_ID=... node worker/backup.mjs backup shuxin-backup-$(date +%Y%m%d).json`
   可用 `--prefix letter:` 分批、`--no-audit` 排除审计日志（体积最大）。建议每次批量清理/迁移前先手动备份，定期备份由 `backup.yml` 自动完成；备份里含信件正文，按敏感数据保管，不要把备份提交到仓库（`.gitignore` 已忽略 `backup-*.json` / `backup-*.json.gpg`）。
3. 自动备份：`.github/workflows/backup.yml` 每周日 UTC 03:17 运行（也可在 Actions 页手动触发 `workflow_dispatch`）。它调用 `worker/backup.mjs backup` 导出全量 KV，随即用 `gpg`（AES-256、SHA512 迭代）加密为 `backup-YYYYMMDD-HHMMSS.json.gpg`，删除 runner 上的明文，把密文作为 Actions artifact 保留 90 天（`if-no-files-found: error`）。为避免只依赖 GitHub artifact，配置 `BACKUP_ARCHIVE_KV_NAMESPACE_ID`（独立的归档 KV namespace，勿与生产/预览/演练复用）后，workflow 还会用 `node worker/backup.mjs archive <file.gpg> <key> 15552000` 把同一份密文写进归档 KV 保留 180 天；恢复时 `archive-get <key> backup.json.gpg` 取回再 `gpg --decrypt`。需要在仓库 Secrets 配置：`BACKUP_CLOUDFLARE_API_TOKEN`（或复用 `CLOUDFLARE_API_TOKEN`，建议 KV Read；启用归档需该 namespace 的写权限）、`CLOUDFLARE_ACCOUNT_ID`、`KV_NAMESPACE_ID`（也可放 Variables）、`BACKUP_PASSPHRASE`，以及可选的 `BACKUP_ARCHIVE_KV_NAMESPACE_ID`；缺必需项会显式失败而不是静默产出空备份。`worker/backup.mjs` 还带 `prefixStats` 分类统计与条目校验（restore 时逐条要求合法 `key/value`），归档前检查单值 ≤20MB（KV 25MB 上限）。
4. 恢复前先解密并 `--dry-run` 核对：`gpg --decrypt backup-*.json.gpg > backup.json`，再 `node worker/backup.mjs restore backup.json --dry-run`；`--dry-run` 会校验条目结构、输出各类前缀（`letter:/meta:/admin:meta:/admin:idx:/views:/audit:/metric:/rl:/other`）条数后直接返回、不写 KV。确认后去掉 `--dry-run`，脚本按每批 100 条走 `bulk/put`（保留 metadata 与过期时间）。恢复演练请指向独立/隔离的 KV namespace（见下节多环境建议），不要在生产 namespace 上试跑。
5. Durable Object（`COUNTERS`）里只保存三类临时状态：`create:<ip-hash>` 每小时创建额度、`view:<id>` 打开计数、`id:<候选>` 已发号记录。这些不在 KV 备份内：打开次数可由 `views:` 镜像与后台 `admin:meta.viewCount` 近似重建（恢复后第一次打开会以 KV 计数为基数继续累加）；限流计数丢失只影响短时额度；发号记录丢失只增加极小概率撞号，不需要恢复。物理清理某封信时会同时调用 DO `/purge` 清掉对应计数，残留失败会记录 `admin:purgeq:<id>` 待清理队列并在后台统计时自动重试。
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

### 第十轮：审查清单修复

- 第一梯队：管理员密钥缺失时直接拒绝会话验签，移除 `'unconfigured'` 默认密钥；限次信在服务端交付时原子消费，`/opened` 不再累加；IP/UA 统一用途分离 HMAC；全部接口换 `readJsonCapped`；物理清理失败返回 207 `partial` + `admin:purgeq:<id>` 待清理队列、DO 支持 `/purge` 与 alarm 清理；导出扫满 50 页未完成时也标 `truncated`。
- 第二梯队：首屏不再等字体（1 秒竞速，字体到后重绘，art/tree 加 modulepreload）；分享密码框与解锁面板按 visualViewport 避让软键盘；旋转/缩放后用 `setSceneBase` 重排树；SW 预缓存瘦身、逐项容错、带 `?v=` 严格匹配；管理链接复制失败时展示可选中输入框并在返回修改/再写一封时清理隐藏 DOM；选图放宽到 `image/*` 由浏览器解码；正文与名字按 Unicode 码点计数（含服务端）；草稿超配额时降级只存文字并提示；manifest 不锁竖屏；粗指针设备触控目标 ≥ 40px。
- 第三梯队：`public/` 静态资源白名单；版本门禁；健康检查与发布冒烟；预览/部署/回滚 workflow；Playwright 核心流程；KV 备份/恢复脚本与本手册。增长向（专属 OG 图、二维码、回一封、漏斗、sitemap）尚未纳入本轮。

### 第十三轮：代码追溯、运行健康与体验/可观测性跟进

- 仓库同步与发版追溯：v48–v50 的 Worker、前端、`wrangler.toml`、测试与工作流已推送回 GitHub `main`，打版本 tag；部署从 `main` 的提交出包，线上版本（`/api/health`、`?v=`、`shuxin-vN`）与仓库一一对应。
- 运行健康视图：后台新增 `#healthCard`“运行健康”面板与只读接口 `GET /admin/api/health`（需管理员会话）。实时探测 KV 与 Durable Object `/ping`（不读写存储），结合最近一次总览快照汇总 DO 未绑定/不可达、Turnstile 未启用或半配置（未启用会作为提醒并把健康标为“需关注”）、索引 metadata 超过 80%/超过 1024 字节（附最大记录 ID）、索引扫描截断、清理队列积压、接口错误/客户端错误突增（阈值：接口 25/单项 10，客户端 50/单项 20）；总览接口同时返回 `health`、`turnstile`、`clientErrors`、`indexMetaMaxId` 并写入 `admin:health:snapshot` 供轻量健康接口使用。
- 全局最近访问与扫描：确认打开只写每封 `admin:meta.lastAccessAt` 与索引 metadata `a`，不再写全局 `admin:lastAccess*`；列表/导出/总览的 `scannedPages`、`scanCapped`、`truncated` 继续在后台和健康检查中显式提示（规模再大时迁移 DO 有序索引或独立索引表）。
- metadata 预算策略落地：`fitIndexMeta`（导出供测试）明确“先按比例截断摘要 `s` → 清空收件人/署名 → 丢弃摘要 → 固定字段仍超限则抛 `index_meta_overflow` 拒绝写入”，后台告警与健康视图都会带出体积最大记录 ID。
- 照片校验加固：PNG 继续逐块 CRC + 解压校验；JPEG 增加精度/分量/段长度/EOI 尾部约束；WebP 严格校验 RIFF 长度、chunk 顺序/填充/未知块/动图拒绝、VP8 关键帧与首分区边界、VP8L 签名/版本/尺寸、VP8X 保留位与画布尺寸一致性，画布与内存预算限制在 120×160 像素内（Worker 仍不做完整熵解码，隐私说明已同步口径）。
- 访问分类指标：读取/上报/撤回/管理接口补充 `view.invalid_id|revoked|expired|limit`、`open.invalid_id|revoked|expired|limit`、`revoke.forbidden|invalid_id`、`manage.forbidden|invalid_id` 等指标；加密信密码只在浏览器参与解密，输错通过客户端 `unlock_failed` 聚合上报。
- 长链接与分享提示：生成链接前在分享面板常驻提示“链接就是钥匙：拿到链接的人就能打开；可设有效期、只看一次，发出后也能撤回”；退回长链接时提前与结果处提示长度、聊天软件截断、聊天记录/浏览器历史/剪贴板残留以及不支持次数限制，服务端日志不记录完整链接。
- 前端体验与可观测性：外部一言成功结果按日期缓存进 `sessionStorage`（`shuxin-quote-v1`），弱网先用缓存/内置句；`tree.js` 改为首次交互或空闲时动态加载（移除首页 modulepreload，封面只依赖 `art.js`）；SW 增加离线导航说明页与静态资源 503 降级、检测到新版本显示“刷新更新/稍后”提示条，离线/恢复有轻提示；客户端错误按短代码聚合批量上报，`/api/config` 返回 `counters`/`version` 供前端识别计数降级与版本。
- 版本与校验：`?v=51`、`shuxin-v36`、`APP_VERSION=51`；`worker/test.mjs` 新增第十三轮回归（共 782 条断言），覆盖 metadata 截断/拒绝、WebP 畸形样本、遥测校验与限流、无效访问分类指标、健康接口各告警分支；`worker/check.mjs`、Playwright 用例与隐私说明同步更新。（第十四轮基线为 `?v=52`、`shuxin-v37`、`APP_VERSION=52`、806 条断言；第十六轮已升至 `?v=53`、`shuxin-v38`、`APP_VERSION=53`、866 条断言。）

### 第十四轮：仓库工程与 CI、预览只读、备份自动化与灾备演练

- 依赖锁定与静态门禁：`@playwright/test` 1.64.1、`@axe-core/playwright` 4.14.1、`eslint` 9.39.2 精确写入 `devDependencies` 与 `package-lock.json`；CI 改为 `npm ci` + `npx playwright install --with-deps chromium` 后 `npx playwright test`，删除原先的 `npm install --no-save @playwright/test@1.49.1`。新增 `eslint.config.mjs`（flat config，基于 `@eslint/js` recommended 与自定的正确性规则：未使用变量、禁止空 catch、重复键/声明、`require-atomic-updates`、危险字符串定时器、`innerHTML +=`、自定义 `local/valid-event-name` 校验 `addEventListener/removeEventListener` 的事件名白名单），覆盖 Worker、`public/js`、Service Worker、E2E 与配置文件，`npm run lint` 0 error 并接入 CI 与 deploy 前检查。
- Workflow 最小权限：`ci.yml`、`deploy.yml`、`rollback.yml`、`backup.yml`、`monitor.yml` 均显式 `permissions: contents: read`；`preview.yml` 仅额外保留评论所需的 `pull-requests: write`。
- 预览环境只读：Worker 在 `fetch` 入口判断 `isPreviewHost(url, env)`——`*.workers.dev` 预览域或 `env.PREVIEW_READONLY === '1'` 为真（生产域 `caducous.indevs.in` 与 `localhost/127.0.0.1` 例外），非 GET/HEAD 的 `/api*`、`/admin/api*` 请求返回 `403 { error: 'preview_readonly' }` 与 `x-shuxin-preview: readonly`；`preview.yml` 上传时追加 `--var PREVIEW_READONLY:1`。前端 `ERR_TEXT` 增加“预览环境只读”提示；健康/配置读取在预览仍可用，预览测试不会污染生产 KV、限流计数或后台数据。
- E2E 关键路径补齐：`flows.spec.mjs`（加密信客户端 `enc:1` 与信封印章字段、错误密码与正确密码解锁、照片上传像素化与三类拒绝、管理链接撤回及按钮恢复、Turnstile 本地 mock 的“先验证后生成”、照片缩放/左右位置/恢复/清除/拖拽、分享选项说明与摘要、阅读加载提示与翻面按钮）、`a11y.spec.mjs`（axe WCAG 2A/AA、浅/深色对比度、390/360px 布局溢出与色块不重叠、帮助弹窗焦点锁与 Esc 归还）、`pwa.spec.mjs`（SW 预缓存含 `shuxin-v41` 与 `?v=56`、离线缓存页与未缓存页 503 降级、伪造 `updatefound/statechange` 触发更新提示条并可关闭）、`visual.spec.mjs`（`mobile-chromium` Pixel 5 与 `desktop-chromium` 1280×900 的首页/分享面板/深色隐私页 6 张基线，`maxDiffPixelRatio: 0.02`）。`playwright.config.mjs` 本地 `webServer` 自动拉起 Turnstile mock（8788）、主 Worker（8787）与带 Turnstile 配置的 Worker（8789）。
- 前端稳定态与样式修复：启动流程末尾设置 `#app[data-ready="1"]` 供 E2E 稳定等待；Service Worker 注册条件扩到 `https:` 或 `localhost`/`127.0.0.1`。减少动效块由 `transition-duration:.01ms` 改为 `transition:none!important`（避免 `transition-property:all` 让 `font-size` 变更延迟一帧，导致 `fitText` 同步读旧 `scrollHeight` 误判满字回滚）；`.pass-entry` 的 `right:-8px` 改为 `right:0`（修复 360px 分享面板横向溢出）。
- 自动备份与监控：新增 `.github/workflows/backup.yml`（每周日 UTC 03:17 备份 KV、gpg AES-256 加密、artifact 保留 30 天，缺 Secret 显式失败）与 `.github/workflows/monitor.yml`（每 30 分钟运行 `worker/monitor.mjs` 检查 `/api/health`、`/api/config`、首页与后台 `/admin/api/health` 告警项）；`worker/backup.mjs` 增加 `prefixStats` 分类统计与 restore 条目结构校验；`worker/test.mjs` 新增 KV 恢复 + DO 重置（全新 `FakeCounters`）演练用例，明确 RPO/RTO 口径（见备份手册）。
- 索引扩容阈值：`INDEX_SCALE_WARN = 40000`，`buildAdminHealth` 接收 `letterCount` 并在达到阈值时输出 `index_scale_near_limit` 告警，`health.index` 返回 `letterCount` 与 `scaleWarnAt`，后台健康页显示已扫描信件数；`adminHealth` 从快照 `total` 取值，`adminStats` 传入当前 `total`。
- 文档同步：README 修正首页 `color-scheme: light dark` 描述，补齐部署/预览只读/备份自动化/监控/扩容阈值/DO 灾备口径，并记录 Cloudflare WAF 速率规则与多环境（Account ID / KV namespace ID）绑定分离的运维建议；版本升至 `?v=52`、`shuxin-v37`、`APP_VERSION=52`，单测共 806 条断言。（后续第十五、十六轮升至 `?v=53`、`shuxin-v38`、`APP_VERSION=53`、866 条断言；第十七轮升至 `?v=55`、`shuxin-v40`、`APP_VERSION=54`、874 条断言。）

### 第十七轮：照片编辑增强、分享信息层级与阅读反馈

- **照片编辑增强**：在旋转与上下位置之外，新增左右位置与缩放滑杆（`pixelatePhoto(source, focus, focusX, zoom)`，缩放 100%–200%）、「恢复原图」（重置旋转/位置/缩放）与「清除照片」（一键回到当前主题的默认像素封面）；卡片区域支持直接拖入图片文件替换照片（`#stage` 的 dragenter/dragover/dragleave/drop，同时阻止浏览器误打开图片），拖入与选择文件共用同一套校验。解码失败时用文件头魔数（`sniffImageKind`）区分提示：文件读取失败、HEIC/HEIF 等当前浏览器不支持的格式、已知格式但文件损坏/不完整，并在选图区注明「支持的格式以浏览器能否解码为准」。
- **分享面板信息层级**：有效期与打开次数选项下方各有一行随选择实时更新的短句说明（如「对方最多只能打开一次」「链接保留 30 天后失效」）；生成链接后把有效期、打开次数、是否加密码（或长链接降级）汇总成一行摘要显示在链接下方；长链接降级与回退提示补充「精简正文或换更小的照片」建议；生成前对明文 payload 做 380KB 接近上限预警；`navigator.share` 的文案按普通信 / 照片信 / 加锁信区分，并补上缺失的 `app.title` 字典键。
- **阅读端加载与反馈**：打开分享链接直接进入（无等待动效/提示）；树长好后在卡片下方显示「翻面查看」按钮（`#flipHint`，点击等同打开信件，展开后自动隐藏；按钮位置由 `placeFlipHint()` 按悬挂卡片实际下沿写入 `--flip-top`，窗口尺寸/横竖屏变化同步重排，不会落在卡片中间被纸面挡住），底部提示改为「点一下卡片，翻面查看这封信」；「再长一次」说明上移到操作按钮上方（`order:-1`）。
- **首屏与可识别性**：字标下方新增固定价值主张短句「把不方便当面说的话，做成一张像素卡片；长成树后，把链接发给对方。」（写信/长树/阅读/选图时自动淡出）；「怎么玩」帮助按钮增加可见文字标签，不再只有问号图标；选图区补充拖入提示。
- **后端配合（超限反馈）**：创建接口的 `too_large`（413）响应新增 `reason` 字段（`request` / `payload`）；`bad_payload` 400 对照片被拒（`validatePhoto` 失败）与正文超长（`body`）带上 `reason: 'photo'` / `body`，`error` 字段保持原值兼容旧前端。前端据 `reason` 与本地照片状态分别提示「换一张更小/更简单的照片」或「精简正文」，草稿保留并可重试；`photo` 拒绝同时保留 `create.photo_rejected` 错误指标。错误码与提示映射仍集中在 `GONE` / `ERR_TEXT` 与 i18n 字典中。
- **小屏与横屏**：`≤380px` 下照片工具条上移收紧、三段滑杆压缩间距，摘要字号同步缩小；横屏（高度 ≤560px）下照片工具条移到底部居中、翻面按钮贴到卡片右侧、价值主张与拖拽说明隐藏，避免遮挡卡片与右侧工具列；深色模式补齐新控件配色。
- **版本与校验**：`?v=55`、`shuxin-v40`、`APP_VERSION=54`；`worker/test.mjs` 新增第十七轮断言（首页新结构、照片/拖拽/错误细分/分享摘要/阅读提示前端接线、i18n 新键、样式、`too_large` 与照片拒绝的 `reason`），共 875 条；`worker/check.mjs` 补充首页新结构检查；Playwright 新增照片编辑增强、分享说明与摘要、阅读加载与翻面按钮用例，并覆盖 360px 照片工具条不溢出；翻面按钮按下时保留居中位移（`.flip-hint:active` 覆盖 `.pill:active` 的纯 `scale`），并随悬挂卡片实际下沿定位，修复被 `#stage` 拦截点击的问题；视觉基线更新首页与分享面板（分享面板截图经 `stylePath: tests/e2e/visual-share.css` 隐藏背后随机树画布 `#fx/#fx2`，避免随机树形造成的像素抖动；断言 API 不支持内联 `style`，样式需走文件）；隐私说明同步本地处理范围（拖拽/缩放/清除/恢复原图与失败提示均在本机处理）。

### 第十八轮：后端 fail-closed 与前端状态兜底、性能与 SW 优化

- **后端安全与可靠性**：独立 `ADMIN_SESSION_SECRET` 成为必填项（缺失登录返回 503 `admin_unconfigured`，纯 KV 多管理员同样生效）；管理员登录失败限流改由 Durable Object `login:<ipHash>` 串行计数，无 DO 时按 IP Promise 链串行 + KV 兜底，成功清零，失败审计只写首次/阈值/首次锁定（防止撞库刷爆审计），未知/非法用户名也执行等成本 PBKDF2 防枚举；DO 异常时创建/打开/登录一律 503 失败关闭，不再退回 KV 近似多放行一次；预览环境 GET 后台接口（统计/列表/详情/导出）跳过补建、清理重试、快照/审计/冷却写入，只读导出不再因跳过审计而 500；后台写接口校验 `Origin` 与 `Sec-Fetch-Site`（跨站 403 `bad_origin`）；viewer 角色不再能读信件详情/正文与照片（需 moderator 及以上）；公开路由加顶层异常兜底（页面 500 纯文本、接口 500 JSON `internal`）并记录 `public.internal`；新增 `scheduled` 定时任务（`wrangler.toml` `crons = ["23 * * * *"]`）驱动待清理队列重试；新增只读监控令牌 `MONITOR_TOKEN` 仅放行 `GET /admin/api/health`（SHA-256 恒定时间比对，≥16 字符），监控脚本/工作流优先用令牌或专用 viewer 账号，不再回退真管理员密码；加密备份 artifact 保留 90 天，并支持配置 `BACKUP_ARCHIVE_KV_NAMESPACE_ID` 用 `backup.mjs archive/archive-get` 写入隔离 KV 归档 180 天。
- **前端可访问性与状态兜底**：写信/长树阶段隐藏控件加 `visibility:hidden`（`.dock.gone` 与 `under`），键盘 Tab 不再落到透明按钮；阅读端卡片打开后移除 `role=button`/`tabindex`；`#breakBtn` 仅在退回正面且已有正文时出现；解锁仅在密码解密失败时提示「密码不对」，解锁后渲染异常走「打不开」而非白屏；新增 `state.revoked` 撤回闭锁（清空链接、禁用复制/二维码/撤回、摘要改「已撤回 · 链接已失效」、隐藏二维码与链接元信息）；「再写一封」有内容/草稿时先确认；iOS 下信纸输入字号提到 16px 并用缩放保持视觉尺寸避免聚焦放大跳版。
- **引导与分享体验**：首页新增四步引导句（选封面→翻面写信→写好撕开→发链接），翻面按钮带文字，精简的「撕开」写完才出现；分享面板增加可见分组标题（链接有效期/对方能打开几次）与实时提示，生成后汇总有效期/打开次数/是否加密码；撤回按钮改危险色；管理链接收进独立高权重卡片并强调「撤回用，务必保存」；新增「看看树」收起面板与「分享链接」重开按钮、二维码「保存二维码」下载 SVG；分享链接禁用系统分享字面量标题问题、移动端复制按钮文案用 i18n；`Turnstile` 取配置失败不再死循环（显示「重试获取配置」并保留草稿），主题跟随深浅色；回一封延续原信主题、提示「不是站内对话」，已有草稿且收件人冲突时保留草稿并提示手动修改；短链等待显示「正在打开…」并在 3s/8s 后提示慢网文案，长树可跳过动画；对比度与粗指针触控热区、深色模式新控件补齐。
- **性能与 Service Worker**：封面绘制改为离屏画布按主题缓存 + `Uint32Array` 像素缓冲一次 `putImageData`（与旧版随机序列/形状逐像素一致，不再逐像素 `fillRect`），冷启动显著降低；树动画按帧耗时自适应降频（`lowPower` 120ms/110ms）、长成后 6 秒无交互暂停 rAF、交互/`gust()` 唤醒，`skipGrow()` 可立即长完；SW 预缓存去掉 `cache:'reload'` 避免首访重复下载约 770KB、逐项容错并写完成标记 `MARKER`、部分失败时保留上一版完整缓存、模块 import 统一带 `?v=55` 防 immutable 旧缓存；字体从 679KB 精简为 174KB（界面用字 + GB2312 常用字子集，生僻字回退系统字体，`check.mjs` 限制 ≤300KB）。
- **版本与校验**：`?v=55`、`shuxin-v40`、`APP_VERSION=55`；`worker/test.mjs` 新增第十八轮 66 条断言（会话密钥 fail-closed、只读预览无副作用/只读导出、Origin 校验、DO fail-closed、登录原子限流/审计/清零、监控令牌、scheduled 清理、顶层异常兜底、前端/样式/SW/字体/备份静态检查），共 **942 条**；Playwright 新增 `tests/e2e/round18.spec.mjs` 5 个用例（引导与隐形控件、分享面板标题/摘要/收起/重开/保存二维码、撤回闭锁与再写确认、回一封主题与草稿提示、慢网等待提示），全量 **31 条**通过；视觉基线仅更新分享面板（新增标题/提示导致高度变化），首页封面与深色隐私页保持不变。

### 第十九轮：第十八轮复查回归修复

- **前端回归修复**：`fitText()` 按计算样式的 `zoom` 反推实际字号，iOS 小屏下视觉 12→9px 对应实际 16→12px，内联字号不再盖掉防聚焦放大的 16px（非 iOS 行为不变，`scrollHeight/clientHeight` 比较与容差同步按 zoom 换算）；字体 URL（preload/`@font-face`/SW 预缓存/隐私页）与 QR vendor 脚本统一带 `?v=`，老用户能拿到子集字体，`worker/check.mjs` 新增这两处版本一致性检查；树静置停帧后 `resize()` 在 tree 模式无条件补绘一帧，旋转/缩放不再把树清空；撤回后管理链接进入终态（按钮禁用、清 `dataset.url`、隐藏管理区与手动复制框），生成新链接时恢复按钮；SW 离线兜底跨缓存查找保留的旧版缓存（精确匹配优先，旧版忽略 `?v=` 兜底，只在网络失败时触发，在线不串版本）；「再长一次」失败 `catch` 后走 `showGone('internal')` 错误页并上报 `regrow_failed`，不卡等待文案；价值主张/引导行淡出后 `visibility:hidden` 退出无障碍树（延迟切换保留淡出过渡）。
- **版本与校验**：`?v=56`、`shuxin-v41`、`APP_VERSION=56`；`worker/test.mjs` 新增第十九轮静态断言；Playwright 补撤回管理终态、引导 `visibility`、zoom 字号反推与 SW 旧缓存离线兜底用例。

### 第十五、十六轮：后台性能与多管理员、前端模块化与分享体验增强

- **后台列表/导出 N+1 优化（A3）**：索引 metadata（`admin:idx:*`）在原有筛选字段外补充完整展示字段——`v`（打开次数）、`a`（最近访问时间）、`s`（主题摘要）、`n`（内部备注）、`fa`（风险标记时间）、`ua`（更新时间）；列表与导出直接从索引组装行数据，不再逐条 `GET admin:meta:<id>`。旧索引缺少新字段时自动回退读取 `admin:meta:`，补建/更新索引时补齐；`fitIndexMeta` 按固定顺序裁剪摘要、备注与收件人/署名，保证 KV metadata 不超过 1024 字节，仍超限时拒绝写入并告警。十五轮单测统计 `admin:meta:` 读取次数，确认列表与导出不再产生 N+1 读取。
- **多管理员与角色（A4）**：新增 KV 账号 `admins:<username>`（角色 `viewer` 只读 / `moderator` 审核 / `admin` 管理员），密码使用 PBKDF2-SHA256（100,000 次迭代、独立盐）哈希保存，接口永不返回哈希；登录页新增用户名输入（单管理员环境留空即可，沿用 `ADMIN_PASSWORD_HASH` 的 env 管理员）。会话签名载荷含用户名与角色；KV 账号每次请求都会复核账号状态，删除账号或调整角色立即生效；可修改角色而不重置密码。权限边界：`viewer` 仅可读总览/健康/列表/详情/审计/照片；`moderator` 可标记风险、填写备注、标记审核；`admin` 额外可撤回、物理清理、批量操作、导出、索引补建与管理员账号管理（禁止删除自己与最后一个管理员）。所有后台审计记录写入操作人 `admin` 字段；后台页面按 `data-role` 隐藏无权操作区并显示当前身份，新增管理员账号面板。
- **前端模块化与 i18n 基础（A1/A2）**：从 `app.js` 拆出 `public/js/ui.js`（toast/弹入/交错/重播）、`public/js/telemetry.js`（客户端错误与事件计数批量上报）、`public/js/turnstile.js`（Turnstile 卡片与配置预取）、`public/js/i18n.js`（字典、`t()` 占位符替换、`applyI18n()`，默认 `zh-CN`，可注册其它语言）、`public/js/qr.js`（二维码 SVG 生成）；`app.js` 仍保留核心状态机与绘制逻辑，单测把 6 个前端模块拼合后做原有关键字断言。分享、生成链接、人机验证、网络离线/恢复与草稿提示接入 `t()`。
- **分享体验增强（D）**：分享面板新增「二维码」按钮，按需动态加载本地托管的 `qrcode-generator` 1.4.4（MIT，`public/js/vendor/qrcode.js`，仅首次点击时加载），把当前分享链接绘成 SVG 二维码展示在面板内，不请求任何第三方服务；打开信件页新增「回一封」按钮，跳到 `/?write=1&to=<署名>` 并预填收件人（署名经规范化、截断到最大长度，处理完立即清理地址栏参数）；照片新增旋转（左/右 90°）与上下裁切位置滑杆，均在浏览器本地基于最长边 1600px 的源图重算像素画，不上传原图；新增 `/sitemap.xml` 路由（仅首页与隐私页，不含短链与后台）并在 `robots.txt` 声明。
- **版本与校验**：`?v=53`、`shuxin-v38`、`APP_VERSION=53`；`worker/test.mjs` 新增第十五轮（N+1、metadata 截断、多管理员/角色/审计/会话真实性、后台页面结构）与第十六轮（sitemap、二维码/回一封/照片工具相关前端结构与 SW 预缓存）断言，共 866 条；`worker/check.mjs` 增补新模块与 `sitemap.xml` 必需文件、预缓存版本检查；Playwright 新增「分享增强：二维码、回一封预填、照片旋转与裁切位置」用例（全量 23 条通过）；隐私说明补充多管理员角色与审计操作人、二维码/回一封/照片调整均在本地处理的说明。

### 第十二轮：使用体验报告修复

- 写信表单：收信人/署名的占位提示改由 `data-empty` 显式状态控制（`syncNameEmpty` 随字数同步更新），不再依赖容易被 contenteditable 残留节点破坏的 `:empty`，输入内容后提示不叠合；左下角字数统计上移并加深色衬底、限制宽度，在小鸟脚下横枝左侧留出空隙，满字数时数字也完整显示、不被插画压住。
- 草稿离开：新增站内确认对话框，点站内链接时明确区分「保留草稿并离开」「放弃草稿」「继续写」；`beforeunload` 只在正文/姓名/照片/密码等实质内容存在时触发，空白写信页刷新或离开不再弹原生框；已确认的站内跳转不会再次触发原生确认。
- 帮助弹窗关闭：关闭前先把焦点移出弹窗并清理延时焦点计时器，延时回调先确认弹窗仍打开、元素有布局再聚焦；弹窗内 Tab 循环共用 `trapDialogTab`，减少关闭瞬间的布局查询警告。
- 顶部一言兜底：内置 6 句默认短句，启动即显示（按日期选取），外部接口成功后再替换；超时、失败或空返回都保留内置句，隐私说明同步更新口径。
- 深色模式：首页与隐私页跟随系统 `prefers-color-scheme` 切换深色配色，信纸保持浅色纸张以保证正文对比度；主题色元数据按浅/深色分别声明。
- 主题色块名称：六种内置主题与「照片」入口下方显示小字名称（`data-name` + `.swatch::after`），色块区预留标签高度，宽屏竖排/横屏四列加大行间距，窄屏 7 列不重叠。
- 桌面阅读纵向节奏：桌面阅读页信纸略下移（`top: 47%`）、底部操作区略上收（`bottom: max(72px, …)`），缩短信纸到底部按钮的空白；移动端与横屏布局不变。
- 版本与校验：`?v=50`、`shuxin-v35`、`APP_VERSION=50`；`worker/test.mjs` 新增第十二轮静态断言（共 722 条），`worker/check.mjs` 同步隐私页配色断言与本轮关键结构检查。

### 第十一轮：审查清单跟进

- 审计日志分页接通：前端新增“加载更早的审计日志”，消费接口的 `nextCursor`，按记录 ID 去重、加载中禁用按钮、游标原地打转时停止；翻页失败（游标过期）会提示重新查询且不清空已显示的记录。审计接口同时返回 `scannedPages`。
- 列表扫描上限可见：单次筛选扫满 `MAX_SCAN_PAGES`（25 段）仍未凑满一页时，接口返回 `scanCapped: true` 与仍可继续的 `nextCursor`，后台页码提示“本页未凑满，可点下一页继续扫描”，不再把稀疏筛选误当作没有更多结果。
- 最近访问改为索引汇总：打开信件不再写全局 `admin:lastAccess` / `admin:lastAccessId` 单键（避免并发互相覆盖），改为写每封 `admin:meta.lastAccessAt` 与索引 metadata 的 `a` 字段，总览 `latestAccessed` 在扫描索引时取最大值；旧全局键仅保留清理兼容。
- 索引 metadata 体积预算：`indexMeta` 字段统一控制长度，写入前经 `fitIndexMeta` 校验不超过 KV 单条 metadata 1024 字节上限（超限先裁摘要、再清空收件人/署名）；总览返回 `indexMetaMaxBytes` / `indexMetaBudget`，超过 80% 时后台告警。
- 导出体验：保留 20 秒超时，新增“取消导出”按钮（中止请求并明确提示“已取消导出”）；截断时提示“请缩小筛选范围或用日期筛选分批导出”，CSV 文件头继续记录导出时间、筛选条件、是否截断与实际条数。
- 输入与照片校验已复核：收件人/署名/正文在前后端均为 NFC + 去除零宽/双向控制/变体选择符并折叠空白；照片为 PNG（校验 CRC、IHDR/IDAT/IEND，并解压校验行过滤字节）、JPEG（分段与 EOI）、WebP（RIFF/VP8/VP8L/VP8X）结构校验并核对 120×160 声明尺寸，仍不做完整像素解码（见隐私说明）。
- 移动端分享面板：`.share` 限制最大宽度与 100vw 余量，操作按钮列改用 `minmax(0,1fr)` 防止输入框/按钮把面板撑破，窄屏（≤380px）进一步收紧内边距，管理链接输入框可完整显示。
- Service Worker：`CACHE` 升至 `shuxin-v34`、预缓存资源统一 `?v=49`；自检新增断言确保预缓存中所有脚本/样式都带当前版本号，不含未版本化资源。

### 第二十至二十四轮：漫游空间与公开信（v65–v72）

- 新增独立漫游场景 `/roam` 与公开信写信页 `/roam/write`：复用像素叶片/精灵与树动画，首页顶部提供入口；公开信经 Turnstile（配置时）、同 IP 每小时 5 棵、全站每日 100 棵、敏感词过滤后写入 `roam:`（180 天 TTL），只存 `id/to/from/body/theme/createdAt/deleteHash`，不存 IP/UA/设备信息。列表接口返回最新 60 封，前端交错合并站长寄语最多展示 36 封+12 封站长寄语。
- 种树响应一次性返回 `deleteToken`（KV 只存哈希），支持凭本机 `localStorage` 凭证自删与举报（同 IP 同信 24 小时去重）；后台 `/admin/api/roam/letters` 支持 moderator 及以上查看与删除并记 `roam_delete` 审计；公开列表不暴露举报计数。
- 前端补充漫游加载占位、草稿暂存（`sessionStorage`）、客户端遥测与精灵分帧；v72 修复清单补齐 Turnstile 长链接兜底、分享面板不透明/隐藏滚动条、照片工具面板移到 dock 外固定定位、站长寄语与细节。

### 第二十五轮：隐私透明、我种过的树、弱网提示与 i18n 清理（v73）

- **隐私说明与本地状态**：隐私页补充漫游写信页会用 `sessionStorage` 暂存收信人、署名、正文、主题和公开确认勾选；新增「漫游页本地状态」披露 `shuxin-roam-own`（最多保留最近 50 棵，删除成功后立即移除，打开「我种过的树」时清理已过期/被删记录）、`shuxin-roam-reported`（最多 100 条）与 `shuxin-roam-bubble-seen`；接口异常计数补充说明短代码计数在页面隐藏/离开前暂存在当前标签页 `sessionStorage`。`roam-write.js` 保存删除凭证时按 ID 去重并只保留最近 50 个。
- **我种过的树**：后端新增 `roamid:<id>` 索引（值指向 `roam:` key，TTL 同 180 天），种树时写入、自删与管理员删除时同步清理；`GET /api/roam/letters?ids=a,b,c` 按索引回查最多 50 封本机种下的树，`cache-control: no-store`，跳过未知/损坏记录且不返回删除哈希。漫游页顶部新增「我种过的树」入口与弹窗：按本机凭证回查列表、显示收信人/署名/日期/正文，可「去树旁」定位或「删掉这棵树」，并自动清理本机已失效凭证与提示。
- **弱网打开提示**：短链阅读 `bootShort()` 在请求发出后延迟 600ms 显示一行 `role="status" aria-live="polite"` 的「正在打开这封信…」；回包、出错、离线或返回编辑时立即收起，快网不会闪现，也不恢复 v71 已删除的等待动画/骨架屏。
- **i18n 与 README**：删除 `i18n.js` 中未接入的英文半成品字典与 `roam.js` 对 `shuxin-locale`/`setLocale` 的无效读取，只保留 `zh-CN`（保留 `t()`/`applyI18n()`/`registerLocale()` 扩展能力）；README 修正字体说明为「常用字已子集化、生僻字回退系统字体」。
- **照片工具回归修复**：翻面写信时 `#photoTools`（原固定顶部）会遮住「写好了，去撕开」按钮；`.app[data-phase="writing"] .photo-tools` 在写作阶段改到底部（此时封面缩略图底座已隐藏），编辑阶段保持原位，`flows.spec.mjs` 照片上传/分享增强恢复通过。
- **版本与校验**：`?v=73`、`shuxin-v58`、`APP_VERSION=73`；`worker/test.mjs` 新增第二十五轮断言（共 **1093 条**），`worker/check.mjs` 同步隐私页/我种过的树/弱网提示/照片工具避让检查；Playwright 新增 `tests/e2e/roam-mine.spec.mjs`，更新 `flows.spec.mjs`/`round18.spec.mjs` 弱网用例、`pwa.spec.mjs` 动态版本读取，视觉基线更新移动端分享面板与两端深色隐私页；全量 **34 条** E2E 通过。`/roam/l/:id` 分享预览按增长功能单独排期。

## 已知取舍

- 社交平台抓取不会执行 JS，所以短链的预览靠 Worker 在服务端注入 `og:title`；加密信件只能显示通用标题。
- 短链只是「猜不到」，不是隐私方案：拿到链接的人可以转发。真要限制，得加密码或阅后即焚。
- 不做邮件发送：Cloudflare 没有原生免费发信能力，需要接 Resend 之类。
- 管理密钥只在生成时返回一次，丢了就只能等过期；这是为了不在服务端保存可用的凭证。撤回后的信保留 30 天再清理，旧永久信撤回后同样补 30 天 TTL。
- 短链的 `og:image` 还是通用图：要按信件出图，得把缩略图存到 R2 或单独的 `thumb:<id>`，再让 Worker 返回图片地址；加密信仍只显示通用锁图。
- 漫游空间公开信的分享链接仍是通用页面预览：`/roam?planted=<id>` 只在浏览器里定位并展开那棵树，社交平台抓取不执行 JS，看不到具体标题/摘要。若要让每棵树分享时显示对应预览，可新增 `/roam/l/:id` 由 Worker 从 KV 读取公开信元数据后注入 `og:title` / `og:description` / `canonical` 再回跳漫游场景；这属于增长功能，单独排期（本轮未做）。
- 像素字体已按界面用字 + GB2312 常用字做子集（约 174–177KB，`check.mjs` 限制 ≤300KB），生僻字和生僻姓氏回退系统字体；还没有做按需动态子集。
- 创建限流与打开次数已迁移到 Durable Object（`COUNTERS` 绑定）做原子计数；“只看一次”跨并发/跨 isolate 严格生效。无 DO 绑定的本地或降级环境仍走 KV 读改写 + isolate 内占位，并明确标记为近似值。
- 前端 `js/app.js` 已拆出 ui/telemetry/turnstile/i18n/qr 五个模块，核心状态机、加密、绘制仍在 `app.js`；界面文案已接入 i18n 字典但只保留 `zh-CN` 一套文案（未提供语言切换入口，也不再内置未接入的英文半成品词条），新增语言需补字典与对应页面静态文案；照片已支持本地旋转 90°、上下/左右裁切位置、缩放 100%–200%、恢复原图与清除照片，仍无自由裁剪框与实时树预览。
- 后台列表与导出默认直接读取索引 metadata（已冗余备注、风险时间、更新时间等展示字段），旧索引自动回退读取 `admin:meta:<id>` 并在更新时补齐；信件量达到扩容阈值后仍应迁移到 D1 或 Durable Object 有序索引。
- 后台支持多管理员与 viewer/moderator/admin 三级角色，首管理员仍可用环境变量 `ADMIN_PASSWORD_HASH`（用户名留空登录），其余账号保存在 KV `admins:<username>`；退出登录会写 KV 注销名单，正常即时生效，但 KV 跨地域传播极端情况下可能有秒级延迟；KV 账号删除或降权会立即生效，会话最长 1 小时自然过期。更换 `ADMIN_SESSION_SECRET` 可立即让所有旧会话失效。
- 普通用户只能撤回，不能物理删除；管理员可以单封或批量物理清理（会记审计）。撤回后的记录仍按 30 天 TTL 自动清理。
- 创建/打开限流由 Durable Object 原子计数，只挡基础脚本；公开传播后在 Cloudflare 侧叠加 WAF 速率规则作为第二道防线。
- 导出最多 1000 条且一次扫描最多 50 页索引，更大量级需要分批筛选导出或迁移 D1。
- Durable Object 计数是强一致的，但后台列表/导出读的是 KV 镜像，极端情况下可能短暂滞后；页面与隐私说明均按“以原子计数为准、镜像可能延迟”的措辞披露。
