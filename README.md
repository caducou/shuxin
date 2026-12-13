# 见信如树

写一封信，把它撕开、种下，长成一棵树，再把链接寄出去。对方打开链接时，树会重新长一遍，信就挂在枝头。

- Cloudflare 版：<https://caducous.indevs.in/>（Worker + KV，短链、密码、有效期、撤回都在这里）
- 旧的 GitHub Pages：<https://caducou.github.io/shuxin/>（仍可用；没有接口，分享会自动退回长链接）

## 流程

挑一张像素封面 → 翻过来写信 → 撕开把信裁成纸条 → 纸条埋进土里长成一棵树 → 生成链接 → 对方打开，树从种子重新长一遍，点卡片翻信。

画面——六种像素森林封面、信纸、纸屑、树——都是 Canvas 2D 实时绘制的，没有一张外部图片。

上传自己的照片时，照片先被抖成 120×160 的像素画；长出来的树，叶子就是这张像素画切出来的小方块：先按树冠的实际范围把照片铺进去（cover 裁切，不拉宽脸），再把颜色中位切分成 20 支，每一片叶子取自己所在位置的那个像素。所以树冠远看仍然是那张照片——夕阳的橙、人像的肤色与发色，都会长在树上。

## 两种分享方式

| | 长链接 `#l=` | 短链 `/s/xxxx` |
| --- | --- | --- |
| 生成 | 纯前端，把信压进 URL hash | POST 到 Worker，存进 KV |
| 长度 | 几千字符，容易被聊天软件截断 | 8 位随机 ID，几十字符 |
| 有效期 | 无 | 1 天 / 7 天 / 30 天 / 永久 |
| 密码 | 不支持 | 支持，浏览器端 AES-GCM 加密 |
| 撤回 | 不支持 | 支持，管理链接或当场撤回 |
| 依赖 | 无 | 需要 Cloudflare Worker + KV |

前端会先试短链；接口不通（比如还挂在 GitHub Pages、或者断网）就自动退回长链接，旧链接永远能打开。

## 架构

```
浏览器
  │  静态页面（index.html / js / css / fonts）
  ▼
Cloudflare Worker  ── /s/:id  → 注入 og:title 后返回首页
  │                ── /m/:id  → 管理页（查看次数 / 撤回）
  │                ── /api/*  → 创建、读取、撤回
  ▼
Cloudflare KV
  letter:<id>  = gzip(信件 JSON)   metadata: 时间、过期、主题、owner hash
  meta:<id>    = 很小的一份摘要，/s 页注入 og 用
  views:<id>   = 打开次数（近似，前端上报）
```

静态资源直接挂在 Worker 的 assets 上（`directory = "."`，`.assetsignore` 排除源码），不经过 Pages 构建。

### 接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/api/letters` | `{ payload, enc, expires, theme, maxViews? }` → `{ id, url, manage, key }` |
| GET | `/api/letters/:id` | 返回 gzip 正文，元数据在 `X-Letter-Meta` 头里；**不计数** |
| POST | `/api/letters/:id/opened` | 前端把信真正展示出来后上报一次，返回 `{ views, maxViews }` |
| POST | `/api/letters/:id/revoke` | `{ key }`，把信标记为已撤回 |
| POST | `/api/letters/:id/manage` | `{ key }` → 创建时间、过期时间、打开次数、状态；密钥不放 URL |
| GET | `/s/:id` | 信件页，按内容注入 `og:title` / `og:description`（读 `meta:<id>`，不拉正文） |
| GET | `/m/:id` | 管理页，密钥放在 `#k=` 里，随后用 POST 换数据 |

创建时会校验：`expires` 必须在白名单里（`1d/7d/30d/never`），`payload` 必须是可解析的 JSON——普通信要有非空 `m`，加密信要有完整的 `s/i/d` 信封，主题在六种之内，照片必须是 `data:image/(png|jpeg|webp);base64,`；长度按 UTF-8 字节算，上限 40 万字节。

读取时依次检查：是否存在 → 是否撤回 → 是否过期 → 是否超过次数。计数不放在 GET 里，而是等前端把信展示出来再 `POST /opened`——聊天软件的预览抓取、刷新、加密信输错密码都不会消耗「只看一次」。

### 密码

密码不经过服务器：

```
密码 ──PBKDF2-SHA256(18 万次, 随机 salt)──▶ 密钥
信件 JSON ──AES-GCM(随机 IV)──▶ 密文
上传 { salt, iv, 密文 }
```

收件人输入密码后在浏览器本地解密，密码错了 AEAD 校验就会失败。Worker 只拿到密文，og 预览也只能显示「一封上了锁的信」。

### 数据与限制

- 单封信上限 40 万 UTF-8 字节（约 400KB，中文一个字算 3 字节），照片会先在 PNG / JPEG 里挑更小的那个。
- 同一 IP 每小时最多创建 15 封（KV 计数器，最终一致，只挡脚本，不做严格风控）。
- 过期后 KV 记录再保留 30 天，方便给出「已过期」而不是「不存在」的提示。
- KV 是最终一致存储：刚写完立刻读偶尔会慢半拍（所以 `/s` 的预览元数据单独放 `meta:<id>`，读单 key 比 `list()` 稳）。
- 打开次数用独立 key 读改写，不是原子操作：并发下可能多记或少记一次，只作近似值；要严格「只看一次」得换 Durable Object。管理页也标了「近似值」。
- 不适合放超大附件、语音、多图；要这些就得上 R2，并把照片 key 放进元数据。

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

## 本地开发

```bash
npm install
npx wrangler dev       # http://127.0.0.1:8788，KV 用本地模拟，不需要登录
npm test               # Worker 单测：有效期、payload、次数、撤回、OG、限流
```

单测不依赖 wrangler / miniflare：`worker/test.mjs` 里用一个内存 KV 直接调 Worker 的 `fetch`，改接口时先跑一遍。

只改前端时也可以 `python3 -m http.server 8787`，这时没有接口，分享会自动走长链接。

## 细节

- 卡片尺寸固定 300×400，布局用 CSS 变量 `--s` 按视口缩放；宽屏卡片偏左、缩略图竖排；横屏按钮移到右侧。
- 所有像素画都用 2px 网格落笔，缩略图直接从封面裁切。
- 树枝递归生成；挂到树上时卡片改用一张烘焙快照，压在枝叶之上；落枝有回弹，开信时卡片会先抬起再摆正。
- 正文行高 `1.66`，字号 12px→9px 自适应，300 字满页不裁切；写信时真超了会截断并提示，阅读端不删字——缩到 9px 还放不下就变成可滚动。
- 收信人或署名留空时，阅读端显示「亲爱的朋友」，也不画那根孤零零的破折号。
- 减少动效：撕纸和生长不播动画、树静态画一帧，装饰性的循环动画用 `animation:none` 停掉。
- 空闲不烧 CPU：没有树的时候不跑 `requestAnimationFrame`，切到后台直接停；树长完后树干烘焙、叶片按颜色合批、30fps 重绘。

## 发版注意

- `_headers` 给 `/js/*`、`/style.css`、`/fonts/*` 设了 `immutable` 长缓存，靠 URL 上的 `?v=` 换版本。**改前端必须同步改版本号**：`index.html` 里的 `style.css?v=` / `app.js?v=`，以及 `js/app.js` 里 import 的 `art.js?v=` / `tree.js?v=`。
- 页面兜底：脚本 6 秒没起来会自动重载一次（每个会话一次），再失败就显示「没加载出来」和重试按钮，不会留一张白纸。

## 已知取舍

- 社交平台抓取不会执行 JS，所以短链的预览靠 Worker 在服务端注入 `og:title`；加密信件只能显示通用标题。
- 短链只是「猜不到」，不是隐私方案：拿到链接的人可以转发。真要限制，得加密码或阅后即焚。
- 不做邮件发送：Cloudflare 没有原生免费发信能力，需要接 Resend 之类。
- 管理密钥只在生成时返回一次，丢了就只能等过期；这是为了不在服务端保存可用的凭证。撤回后的信（包括永久信）保留 30 天再清理。
- 短链的 `og:image` 还是通用图：要按信件出图，得把缩略图存到 R2 或单独的 `thumb:<id>`，再让 Worker 返回图片地址；加密信仍只显示通用锁图。
- 像素字体没有子集化：正文是用户自己写的，生僻字和生僻姓氏都可能出现，切字集会掉字；要做得先定一份足够大的字表加按需回退。
