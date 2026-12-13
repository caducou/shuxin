# 见信如树

写一封信，把它撕开、种下，长成一棵树，再把链接寄出去。对方打开链接时，树会重新长一遍，信就挂在枝头。

- Cloudflare 版：<https://caducous.indevs.in/>（域名接入后生效）
- 旧的 GitHub Pages：<https://caducou.github.io/shuxin/>（仍可用，短链会自动退回长链接）

## 流程

挑一张像素封面 → 翻过来写信 → 撕开把信裁成纸条 → 纸条埋进土里长成一棵树 → 生成链接 → 对方打开，树从种子重新长一遍，点卡片翻信。

画面——六种像素森林封面、信纸、纸屑、树——都是 Canvas 2D 实时绘制的，没有一张外部图片。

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
  views:<id>   = 打开次数
```

静态资源直接挂在 Worker 的 assets 上（`directory = "."`，`.assetsignore` 排除源码），不经过 Pages 构建。

### 接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/api/letters` | `{ payload, enc, expires, theme }` → `{ id, url, manage, key }` |
| GET | `/api/letters/:id` | 返回 gzip 正文，元数据在 `X-Letter-Meta` 头里 |
| POST | `/api/letters/:id/revoke` | `{ key }`，把信标记为已撤回 |
| GET | `/api/letters/:id/manage?key=` | 创建时间、过期时间、打开次数、状态 |
| GET | `/s/:id` | 信件页，按内容注入 `og:title` / `og:description` |
| GET | `/m/:id` | 管理页，密钥放在 `#k=` 里 |

读取时依次检查：是否存在 → 是否撤回 → 是否过期 → 是否超过次数，然后 `views:<id> + 1`。

### 密码

密码不经过服务器：

```
密码 ──PBKDF2-SHA256(18 万次, 随机 salt)──▶ 密钥
信件 JSON ──AES-GCM(随机 IV)──▶ 密文
上传 { salt, iv, 密文 }
```

收件人输入密码后在浏览器本地解密，密码错了 AEAD 校验就会失败。Worker 只拿到密文，og 预览也只能显示「一封上了锁的信」。

### 数据与限制

- 单封信正文上限 40 万字符（约 300KB），照片会先在 PNG / JPEG 里挑更小的那个。
- 同一 IP 每小时最多创建 15 封（KV 计数器，最终一致，只挡脚本，不做严格风控）。
- 过期后 KV 记录再保留 30 天，方便给出「已过期」而不是「不存在」的提示。
- KV 是最终一致存储：刚写完立刻读偶尔会慢半拍；打开次数用独立 key 累加，是近似值。
- 不适合放超大附件、语音、多图；要这些就得上 R2，并把照片 key 放进元数据。

## 部署

### 1. 准备 token

Cloudflare Dashboard → My Profile → API Tokens → Create Token → Custom token，权限：

- Account · Workers Scripts · Edit
- Account · Workers KV Storage · Edit
- Zone · Workers Routes · Edit（绑定自定义域名时才需要）
- Zone · Zone · Read

```bash
export CLOUDFLARE_API_TOKEN=...
```

### 2. 建 KV、填 id

```bash
npx wrangler kv namespace create LETTERS
```

把返回的 `id` 填进 `wrangler.toml` 的 `[[kv_namespaces]]`。

### 3. 部署

```bash
npx wrangler deploy
```

第一次会得到 `https://shuxin.<你的子域>.workers.dev`，可以先在这个地址上验收。

### 4. 绑域名

`indevs.in` 目前解析到 `165.227.92.220`，**还没有接入 Cloudflare**，所以 `caducous.indevs.in` 现在不生效。两种做法：

1. 在 Cloudflare 添加站点 `indevs.in`，按提示把注册商的 NS 改成 Cloudflare 分配的那两个域名；
2. 等站点 Active 后，把 `wrangler.toml` 末尾的 `[[routes]]` 取消注释再 `npx wrangler deploy`；或者直接在 Dashboard 里 Workers → shuxin → Settings → Domains & Routes → Add custom domain 填 `caducous.indevs.in`。

接入后记得把 `index.html` 里的 `og:image` 换成 `https://caducous.indevs.in/og.png`。

## 本地开发

```bash
npm install
npx wrangler dev       # http://127.0.0.1:8788，KV 用本地模拟，不需要登录
```

只改前端时也可以 `python3 -m http.server 8787`，这时没有接口，分享会自动走长链接。

## 细节

- 卡片尺寸固定 300×400，布局用 CSS 变量 `--s` 按视口缩放；宽屏卡片偏左、缩略图竖排；横屏按钮移到右侧。
- 所有像素画都用 2px 网格落笔，缩略图直接从封面裁切。
- 树枝递归生成；挂到树上时卡片改用一张烘焙快照，压在枝叶之上；落枝有回弹，开信时卡片会先抬起再摆正。
- 正文行高 `1.66`，字号 12px→9px 自适应，300 字满页不裁切；真超了会截断并提示。
- 收信人或署名留空时，阅读端显示「亲爱的朋友」，也不画那根孤零零的破折号。
- 减少动效：撕纸和生长不播动画、树静态画一帧，装饰性的循环动画用 `animation:none` 停掉。
- 空闲不烧 CPU：没有树的时候不跑 `requestAnimationFrame`，切到后台直接停；树长完后树干烘焙、叶片按颜色合批、30fps 重绘。

## 已知取舍

- 社交平台抓取不会执行 JS，所以短链的预览靠 Worker 在服务端注入 `og:title`；加密信件只能显示通用标题。
- 短链只是「猜不到」，不是隐私方案：拿到链接的人可以转发。真要限制，得加密码或阅后即焚。
- 不做邮件发送：Cloudflare 没有原生免费发信能力，需要接 Resend 之类。
- 管理密钥只在生成时返回一次，丢了就只能等过期；这是为了不在服务端保存可用的凭证。
