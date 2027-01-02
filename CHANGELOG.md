# 版本历史 / CHANGELOG

项目按轮次与版次迭代；最新版本见仓库根目录 [README.md](README.md)。每条记录保留当时的变更内容、版本号（`?v=` / Service Worker 缓存名 `shuxin-vN` / `APP_VERSION`）与验证结果。

## 第四十二轮：分享设置平铺、密码入口弱化与摘要收敛（v90）

- **不再折叠「更多设置」**：生成链接前的分享面板去掉 `#optsMoreToggle` / `#optsMore` 折叠层与重复的 `#optsSummary` 摘要条，有效期与打开次数两块设置以「左标签 + 右侧分段选项」直接平铺在「生成链接」下方；选项仍随点击即时更新（读屏提示保留为 `sr-only` 的 `aria-live`）。手机端分段选项与核心按钮保持 44px 触控高度。
- **密码入口收成角落淡字**：`#passToggle` 不再占一整行，也不在任何标签（选项标题、风险提示、摘要）里出现「密码」字样；它只是设置区右下角一行 10px、低对比度（约 28% 不透明度）的小字，点开才展开密码输入区，已设密码时显示「已加密码」。生成后的摘要不再对普通链接写「无需密码」，只有真的加了密码才提示「已加密码，需输入密码打开」（移除 `share.summary.unlocked` 文案键）。
- **管理入口与撤回平铺**：生成链接后去掉 `#linkMoreToggle` / `#linkMore` 折叠层，保存状态、管理入口（复制管理链接、导出文本、打开我的信件盒）与线条描边的「撤回」按钮直接显示在再写/返回之前；管理提示 `#manageHint` 默认收起，只有本机信件盒保存失败时才展开。`#manageBox` 增加 `role="group" aria-label="保存管理入口"`。
- **测试与文档**：`worker/test.mjs` 新增第四十二轮断言（平铺结构、折叠与摘要条已移除、密码入口低调、管理入口与撤回位置、摘要不再提密码、样式清理与 E2E 覆盖，共 **1426** 条）；`tests/e2e/share-layers.spec.mjs` 改写为平铺结构断言（含密码入口字号/对比度检查、密码区展开后直接生成、生成后管理入口直接可见、360px 无溢出与 44px 触控）；`flows` / `round18` / `letter-box` 等用例改为不再先展开「更多设置」；重新生成分享面板视觉基线；README/OPERATIONS 同步。
- **版本与校验**：`?v=90`、`shuxin-v75`、`APP_VERSION=90`；`npm run lint`、`npm run check`、`node worker/test.mjs` 与 Playwright 全量（54 passed）通过。

## 第四十一轮：漫游信息流（手机默认）、主题/热门筛选与打开计数（v89）

- **手机端默认信息流**：`/roam` 在窄屏（≤899px）默认展示可滚动的「路边的信」信息流，3D 场景改为可切换的「场景模式」；顶栏新增视图切换按钮（信息流/场景模式），桌面默认仍为场景；`?scene=1`、`?view=feed` 可强制指定，带 `planted` 的分享链接仍在场景里找树。切到信息流时暂停场景 rAF 渲染，切回时恢复尺寸与动画。
- **卡片与无限滚动**：每张卡片显示主题标签、日期、收件人、正文四行摘录、署名与打开次数（>0 时），自己种的带「我种的」标记；滚到底部前 400px 自动翻下一页（`?cursor=&limit=20`），也可点「再往前翻」；加载失败显示原因与重试按钮（翻页失败保留已加载内容、只重试该页），空态按「全部/主题/只看我种的」给出对应文案；删除自己的树时同步从列表移除。
- **筛选与热门**：主题筛选（全部 + 六种主题）走服务端 `theme=`；「热门」走服务端 `sort=hot`（最近 120 封窗口内按打开次数排序，同次数按时间，一次最多 60 封、不再翻页）；「只看我种的」用本机凭证按 `ids=` 回查。公开接口新增 `withViews=1` 附带 `views`。
- **打开计数**：新增 `POST /api/roam/letters/:id/view`，确认树还在后写入 `roamviews:<id>`（TTL 与记录剩余寿命对齐，上限 999999），同 IP 同信件每小时只计一次（isolate 内存去重，前端同一标签页也只上报一次）；打开信件弹窗时上报并即时更新卡片上的「读过 N 次」。
- **测试与文档**：`worker/test.mjs` 新增第四十一轮断言（信息流结构/主题筛选节点、默认视图与切换、请求参数、无限滚动与错误态、计数上报、服务端 sort/theme/withViews/去重、样式与深色、E2E 覆盖，共 1414 条）；新增 E2E `tests/e2e/roam-feed.spec.mjs`（卡片与翻页、筛选/热门/只看我种的/空态、失败重试、360px 无溢出与 44px 触控、场景切换与地址栏记忆、真实接口的主题/热门/计数）；`roam-browse`、`roam-mine` 改为 `?scene=1` 保持原有场景流程；README/OPERATIONS 同步。
- **版本与校验**：`?v=89`、`shuxin-v74`、`APP_VERSION=89`；`npm run lint`、`npm run check`、`node worker/test.mjs` 与 Playwright 全量（54 passed）通过。

## 第四十轮：分享卡片（v88）

- **竖版分享卡片**：生成链接后第一层新增「分享卡片」按钮，点开在本地 Canvas 画出一张 1080×1440（3:4）图片：纸色与配色取自当前封面主题，包含主题封面（或已在本机像素化的照片）、站名与日期、主标题、称呼与署名、分隔线、白底链接二维码、扫码提示与短链；卡片不读取也不写入信件正文，带密码的信标题改为「给你留了一封带密码的信」且不写称呼与署名，避免在转发时泄露。二维码用整数模块尺寸绘制，不因缩放发虚。
- **预览与动作**：卡片预览 `#shareCard` 与二维码互斥展开；提供「保存图片」（PNG，文件名 `shuxin-card-<id>.png`），浏览器支持 `navigator.canShare({files})` 时再显示「分享图片」，直接调系统分享面板发送图片文件；长链接降级（内容写在地址里）时不显示卡片入口。返回修改、重写或撤回时收起卡片、禁用入口并擦掉画布上的旧二维码与称呼。
- **测试与文档**：`worker/test.mjs` 新增第四十轮断言（卡片模块与 3:4 尺寸、整数模块二维码、首页结构与第一层位置、触控样式、与二维码互斥、保存/系统分享图片、离开发布面板清空画布、带密码无障碍描述、预缓存与 E2E 覆盖，共 1394 条）；新增 E2E `tests/e2e/share-card.spec.mjs`（生成预览与二维码像素、互斥展开、390px 不溢出、保存 PNG 文件头与文件名、系统分享图片文件、带密码不泄露称呼、长链接降级不提供）；README/OPERATIONS 同步。
- **版本与校验**：`?v=88`、`shuxin-v73`、`APP_VERSION=88`；`npm run lint`、`npm run check`、`node worker/test.mjs` 与 Playwright 全量通过。

## 第三十九轮：分享面板两层结构、手机底部抽屉与系统分享（v87）

- **两层信息结构**：生成链接前第一层只保留风险提示、设置摘要（如「30 天后失效 · 不限打开次数 · 不加密码」，随选择实时更新）与「生成链接」，再写一封/返回修改作为次级按钮；「更多设置（有效期 · 次数 · 密码）」默认折叠，`aria-expanded` 同步。生成链接后第一层只保留链接、摘要、复制链接、系统分享、二维码与保存状态；「更多设置（撤回 · 管理入口）」默认折叠，内含独立的「保存管理入口」卡片（复制管理链接、导出管理入口文本、打开我的信件盒）与撤回按钮；再写一封/返回修改仍在第一层。
- **系统分享独立**：支持 `navigator.share` 的设备在第一层显示「系统分享」按钮，直接调系统分享面板（标题/文案/链接），成功后提示并可「再分享一次」；复制按钮固定只复制链接，不再按设备在复制/分享之间切换（移除 `copyLabel` 与 `share.share_btn` 文案键）。
- **手机底部抽屉**：≤640px 时分享面板改为贴底满宽的底部抽屉（顶部 22px 圆角、不透明底色并适配深色模式、底部安全区与键盘高度 `--kb-inset`）；抽屉内卡片去掉了重复的白色底与圆角，内容更紧凑。
- **修复点击落空**：展开密码区后点击面板其他位置时，原先在 `pointerdown` 就收起密码区，底部抽屉高度/滚动位置在 mousedown 与 mouseup 之间变化会让这次点击（如「生成链接」）落空；改为 `click` 阶段收起后点击稳定。
- **触控与可访问性**：折叠按钮、选项 chip、密码入口与保存管理入口按钮触控高度统一到 40–44px；移除与 `#saveStatus` 重复的 `#manageSaved` 节点（状态只保留一处 `role=status`）；更多设置里的管理卡片保留 warn 语义色与深色适配。
- **测试与文档**：`worker/test.mjs` 新增第三十九轮断言（分层顺序、折叠默认态、抽屉与触控样式、互动接入、E2E 覆盖，共 1381 条）；新增 E2E `tests/e2e/share-layers.spec.mjs`（分层与摘要联动、展开密码后直接生成、系统分享 stub、复制链接剪贴板、390px 贴底满宽与 360px 无溢出/触控尺寸）；`flows/round18/letter-box` 用例改为先展开对应层再操作；`visual.spec.mjs` 改截 `#sharePanel` 并重生成分享面板桌面/手机视觉基线；README/OPERATIONS 同步。
- **版本与校验**：`?v=87`、`shuxin-v72`、`APP_VERSION=87`；`npm run lint`、`npm run check`、`node worker/test.mjs` 与 Playwright 全量通过。

## 第三十八轮：纯净阅读模式与阅读偏好（v86）

- **纯净阅读模式**：首页新增全屏阅读层 `#readerDialog`（`<dialog>` 原生模态，Esc/回到信纸关闭）：翻开信后底部操作区新增「阅读模式」入口，阅读层用 `textContent` 渲染当前信件的收件人、正文与署名，长正文改用系统中文衬线/黑体（宋体/黑体可切换，`--font-reading` / `--font-reading-sans`），不再受像素字体 9px 与纸面滚动限制；底部固定操作区提供回一封（预填收件人与主题）、写一封（`/?write=1`）、再长一次与回到信纸，高度 44px 并避开顶部/底部安全区；桌面端阅读栏限制 760px 宽并居中，正文两端对齐、保留换行；关闭后焦点回到「阅读模式」按钮。
- **阅读偏好**：字号（17/20/23px）、行距（1.65/1.95/2.3）、纸色（浅色/护眼/深色）与正文字体（宋体/黑体）可调，`aria-pressed` 同步选中态；偏好只存本机 `localStorage`（`shuxin-reader-prefs-v1`），不含任何信件内容；`prefers-color-scheme` 仍作用于站点其余部分，阅读纸色由用户自己选。
- **长文引导**：长信翻开时提示「可在纸面滑动，也可以点下方「阅读模式」看大字」；阅读层按钮触控区域统一不小于 44px，360px 窄屏工具区自动换行且无横向溢出。
- **测试与文档**：`worker/test.mjs` 新增第三十八轮静态与接入断言（阅读层结构、四组选项、字体栈与 44px 样式、入口与关闭回焦、隐私披露与禁词、E2E 覆盖，共 1365 条）；新增 E2E `tests/e2e/reader.spec.mjs`（长信打开、全屏与无溢出、默认/调整后样式与本地偏好、44px 触控、Esc 回焦、偏好记忆、再长一次、360px 窄屏、需要口令的信解锁后阅读）；隐私页新增「阅读偏好」披露；`playwright.config.mjs` 本地测试实例同步放开建信限流（`RATE_LIMIT:200`，生产默认 15/小时不变），避免整轮 E2E 新增用例后触发 429；重新生成深色隐私页视觉基线；README/OPERATIONS 同步。
- **版本与校验**：`?v=86`、`shuxin-v71`、`APP_VERSION=86`；`npm run lint`、`npm run check`、`node worker/test.mjs` 与 Playwright 全量通过。

## 第三十七轮：修复隐私页披露措辞与视觉基线（v85）

- **部署门禁修复**：v84 在部署工作流的 Playwright E2E 阶段失败——隐私页新增「本机信件盒」披露里的「上锁的信」触发隐私页禁词断言（`/密码|密文|上锁/`），且新增表格行改变了深色隐私页截图高度导致视觉基线过期。本轮把措辞改为「需要口令打开的信」，并重新生成 `privacy-dark` 移动端/桌面端视觉基线；功能、API 与本机存储口径与 v84 完全一致。
- **版本与校验**：`?v=85`、`shuxin-v70`、`APP_VERSION=85`；`npm run lint`、`npm run check`、`node worker/test.mjs`（1351 条断言）与 Playwright 全量（38 passed）通过后部署上线。

## 第三十六轮：本机「我的信件盒」与保存管理入口（v84）

- **我的信件盒（IndexedDB）**：新增 `public/js/box.js`，用 IndexedDB（`shuxin-box`，最多 500 条）在本机保存最近生成短链的编号、封面主题、收件人/署名（加密信不保存姓名）、创建/过期时间、打开次数设置与管理链接（含撤回凭证）；记录字段白名单化、不保存正文/照片/密码、不上传服务器，管理链接只接受当前站点或 canonical 站点主机名（兼容本地 dev 返回正式域名的情况）。首页右上角新增「信件盒」入口与弹窗：可一键复制管理链接、一键撤回、删除记录、清理已撤回/已过期记录、清空，以及 JSON 备份导出/导入（合并同 id 记录并保留较新保存时间与撤回标记），并明确提示正文仍在服务端有效期保存、清理浏览器数据会丢失管理入口。
- **保存管理入口步骤**：分享面板的管理区改为独立「保存管理入口」卡片：生成链接后自动入盒并显示入盒结果（失败时提示手动复制/导出），提供「复制管理链接」「导出管理入口文本（.txt）」「打开我的信件盒」；在分享面板撤回时同步本机记录。
- **设计 Token 起步**：`style.css` 新增语义变量层（`--surface`、`--surface-2`、`--line`、`--text-2`、`--text-3`、`--danger`、`--ok`、`--warn`、`--warn-bg`、`--radius-s/m/l`、`--space-1..5`、`--shadow-panel`、`--font-reading`），含深色覆盖，新组件（信件盒、管理入口）统一引用，旧样式后续逐步迁移。
- **测试与文案**：`worker/test.mjs` 直接导入 `box.js` 纯函数新增第三十六轮断言（管理链接主机名校验、记录白名单与截断、状态推导、备份不含正文、导入校验与合并、前端接入与 SW 预缓存，共 1351 条）；新增 E2E `tests/e2e/letter-box.spec.mjs`（自动入盒、导出管理入口文本、从分享面板打开信件盒、刷新保留、备份导出/清空/导入、盒内撤回后链接失效、清理失效记录、360px 无横向溢出）；隐私页新增「本机信件盒」披露；README/OPERATIONS 同步。
- **版本与校验**：`?v=84`、`shuxin-v69`、`APP_VERSION=84`；Playwright 38 passed。

## 第三十五轮：后台漫游公开信游标分页与服务端筛选（v83）

- **后台漫游列表分页**：`GET /admin/api/roam/letters` 改为游标分页（默认每页 20 封、`limit` 上限 50，按 KV 键顺序最新在前，返回 `nextCursor`），不再受旧版“只拉最新 200 封”的上限限制；后台“漫游公开信”页复用上一页/下一页翻更早的信，删光当前页最后一条自动退回上一页；列表继续带举报数、不返回 `_key/deleteHash`，本页内举报多的在前。旧的不分页 `listRoamLetters` 已移除，后台复用 `listRoamLettersPage`。
- **服务端筛选**：关键词 `q`（ID/收件人/署名/正文）、收件人 `to`、署名 `from`、主题 `theme` 改由服务端按最新顺序扫描匹配（`listRoamLettersPage` 新增 `filter/reports/maxScan` 选项），单次最多扫描 200 封；未扫完时返回 `scanCapped: true` 与 `nextCursor`，后台可继续点“下一页”接着找，不再因为分页只能筛当前页。非法游标返回 400 `bad_cursor`，后台响应统一 `no-store`；后台提示与错误文案同步更新。
- **测试**：`worker/test.mjs` 新增第三十五轮断言（45 封下的默认 20 封/第二页 25 封、举报数、内部字段不泄露、非法游标、q/to/from+theme 跨页筛选、300 封下的扫描上限与游标续扫、筛选翻页不重不漏、后台前端静态断言，共 1315 条）；`worker/check.mjs` 同步。
- **版本与校验**：`?v=83`、`shuxin-v68`、`APP_VERSION=83`；Playwright 全量通过。

## 第三十四轮：漫游「路边的信」浏览面板与列表游标分页（v82）

- **列表游标分页**：`GET /api/roam/letters` 默认仍返回最新 60 封并新增 `nextCursor`；带 `?cursor=<nextCursor>` 时按 KV 键顺序继续返回更早的信（`limit` 1～20，默认 20，响应 `no-store`），非法或异常游标返回 400 `bad_cursor`（不会悄悄回到第一页）。新增 `listRoamLettersPage` 处理分页与坏记录跳过；`?ids=` 与「我种过的树」保持原样。
- **漫游页「路边的信」面板**：左上角新增入口，弹窗内列出已加载的公开信（写给谁、署名、日期、摘要），支持在已加载范围里按收件人/署名/正文搜索、点「读整封」直接读信（不在场景里的旧信也能读）、场景内有的信可「去树旁」，并可点「加载更早的信」按游标继续翻页，到尽头时明确提示。首页提示仍写明路上只展示最近 60 封；搜索是前端过滤已加载内容，不新增服务端全文索引。
- **信件弹窗重构**：读信状态改为记录当前信件对象，不再假设它一定在场景序列里；删除信件后同步更新浏览面板列表。
- **测试**：`worker/test.mjs` 新增第三十四轮断言（85 封造数下的 60/20/5 三页游标、limit 上限、非法游标、缓存头与前端面板静态检查，共 1278 条）；新增 E2E `tests/e2e/roam-browse.spec.mjs`（65 封造数，验证首屏 60 封、加载更早的信、搜索、读整封与空态）；`playwright.config.mjs` 为本地测试实例放开漫游发帖限流；`worker/check.mjs` 同步。
- **版本与校验**：`?v=82`、`shuxin-v67`、`APP_VERSION=82`；Playwright 全量通过。

## 第三十三轮：修复旧树分享链接、漫游读取并发化（v81）

- **分享链接不再受“最新 60 封”限制**：`/roam/l/:id` 分享页回跳改为 `/roam?planted=<id>&from=share`；漫游页在 `planted` 对应的树不在拉取到的最新列表里（信已超出 60 封，或刚种下时列表边缘缓存还没刷新）时，用 `GET /api/roam/letters?ids=<id>` 单独回查并放到最前面，自动走到那棵树前并区分「分享给你的那棵树」与「你的树种好了」两种提示；服务端明确答复树已过期/被删时提示「这棵树已经不在这条路上了」，网络失败则不误报。列表接口仍只返回最新 60 封，保持不变。
- **漫游 KV 读取并发化**：公开列表读取（每批 8 条、保持顺序）、`?ids=` 索引回查（最多 8 个 id 并行）与缺索引时的回退扫描都改为有限并发，避免逐条串行等待 KV；行为与结果顺序不变。
- **版本与校验**：`?v=81`、`shuxin-v66`、`APP_VERSION=81`；`worker/test.mjs` 新增第三十三轮断言（窗口外旧信按 id 回查与分享页、缺索引窗口外 pending、前端兜底与文案、并发读取实现，共 1260 条），`worker/check.mjs` 同步；Playwright 全量通过。

## 第三十二轮：DO 多记录闹钟合并、部署前置 E2E 与版本标签（v80）

- **DO 闹钟按最早到期统一调度**：同一个 `Counters` 对象只有一个 alarm，create / views / report 三类状态可能同时存在。此前各写入路径各自 `setAlarm`，后写入的较晚到期时间会覆盖更早的闹钟；读取时虽有懒过期判断、不会算错计数，但较早到期的记录要等更晚的闹钟才删除。新增 `scheduleCounterAlarm(storage)` 收集三类记录的到期时间，只设置最早的一个；`alarm()` 一次清理全部到期记录后，也按剩余记录里最早的到期时间重设下一个闹钟。补充同一对象三类记录共存的闹钟测试。
- **部署前置补 E2E**：`.github/workflows/deploy.yml` 在部署前新增 Playwright 安装与 `npx playwright test`，不再只依赖并行触发的 CI 结果。
- **版本标签补齐与 CI 触发范围**：回补 `v53`～`v79` 的 annotated tag（指向各版本最终线上提交）；`ci.yml` 的 push 触发限定为分支（`branches: ['**']`），推送版本 tag 不会为每个 tag 各触发一次 CI。
- **版本与校验**：`?v=80`、`shuxin-v65`、`APP_VERSION=80`；`worker/test.mjs` 第三十轮补充多记录闹钟断言（共 1250 条），`worker/check.mjs` 同步；Playwright 全量通过。

## 第三十一轮：读取路径补齐打开次数保留期（v79）

- **修复 `/value` 读取路径重建无过期视图记录**：`currentViews` 读取打开次数时没有把信件到期时间传给计数 DO，`/value` 在记录不存在或计数变化时写回 `views` 不带 `expiresAt`、也不设闹钟；管理页、后台详情等读取路径会为信件重新创建没有到期时间的记录，绕过 v78 的“到期后 30 天清理”。现在 `currentViews` 接受 `expiresAt` 并传给 `/value`（`meta.e + 30 天`），写入时带过期时间并设置到期闹钟；DO 中已到期的视图记录在读取时顺手删除，超过保留期的读取只返回计数、不再落盘。
- **版本与校验**：`?v=79`、`shuxin-v64`、`APP_VERSION=79`；`worker/test.mjs` 第三十轮补充断言（`/value` 路径重建记录带过期时间与闹钟，共 1244 条），`worker/check.mjs` 同步；Playwright 全量通过。

## 第三十轮：日配额闹钟修复、DO 状态保留期、回查索引校验（v78）

- **修复全站日配额失效**：v76 把日配额 DO 的 `hour` 固定为 `0` 后，`/create/reserve` 仍按 `(hour + 1) * 3600` 设闹钟，把闹钟时间算到 1970 年并立即触发，`alarm()` 随即删掉计数记录，导致线上 `ROAM_GLOBAL_DAILY_LIMIT` 实际失效。现在支持显式 `resetAt`（次日 UTC 0 点），计数记录携带重置时间并按它设闹钟与判断过期；`retry-after` 也统一按次日 UTC 0 点计算。
- **DO 状态保留期清理**：举报 DO 状态写入 180 天 `expiresAt`（`/report` 传入 `retention: ROAM_TTL`），到期由闹钟清掉计数与同 IP 去重哈希；打开次数 DO 在 `/open` 记录到期时间（信件过期后再保留 30 天）并由闹钟清理，`/value` 计算结果为 0 时不再落盘空记录，避免预览/读取为每封信创建零值 DO 状态；`/purge` 与既有清理逻辑不变。
- **回查索引校验**：`GET /api/roam/letters?ids=` 命中 `roamid:<id>` 时要求键尾与记录 `id` 都与请求一致，写坏的索引不再可能把别的公开信当成目标，而是回退扫描并修复索引。
- **部署门禁**：`deploy.yml` 在部署前补跑版本门禁（`worker/version-gate.mjs`），与 CI 一致，避免未经前端版本号提升的提交绕过门禁直接部署。
- **版本与校验**：`?v=78`、`shuxin-v63`、`APP_VERSION=78`；`worker/test.mjs` 让 `FakeCounters` 支持闹钟模拟并新增第三十轮断言（日配额闹钟不立即触发/计数不被清、过期闹钟清理、举报与打开次数保留期、`/value` 零值不落盘、回查索引 id 校验与修复，共 1241 条），`worker/check.mjs` 同步；Playwright 全量通过。

## 第二十九轮：cron 并发修复与悬空索引清理、E2E 独立临时状态目录（v77）

- **cron 定时修复加固**：`repairRecentRoamIndexes` 对最近一页漫游信与 `roamid:` 索引的 KV 读取改为 16 并发分批；补建缺失/写坏索引后，再扫一页 `roamid:` 索引，确认主记录已不存在（过期/被删）或索引值非法时删除悬空索引，读取异常时跳过、不会因 KV 抖动误删有效索引；日志事件 `roam_index_repair` 新增 `cleaned`，只在有修复或清理时输出。
- **E2E 状态隔离**：`playwright.config.mjs` 每次运行用 `mkdtemp` 在系统临时目录创建独立的 `shuxin-e2e-*` 持久化目录（主 Worker 与 Turnstile Worker 各用子目录），新增 `tests/e2e/global-teardown.mjs` 结束后自动清理，并顺手清掉 24 小时前异常退出留下的残留目录；不再需要手动删 `.wrangler/state` / `.wrangler/e2e-turnstile`。
- **生产运维核对**：用 Cloudflare 凭据对生产 KV 执行 `npm run backfill:roam -- --dry-run` 与正式回填，当前 2 条漫游主记录均有对应 `roamid:` 索引（2 条写入、0 失败）；最近 24 小时 Worker 每小时 `:23` 定时调用均成功，错误指标中无 `roam.report_purge_failed`。
- **版本与校验**：`?v=77`、`shuxin-v62`、`APP_VERSION=77`；`worker/test.mjs` 新增第二十九轮断言（悬空索引清理、非法索引值清理、KV 抖动不误删、E2E 临时目录配置，共 1221 条），`worker/check.mjs` 同步；Playwright 全量通过。

## 第二十八轮：长正文滚动不回滚、举报 DO 清理与名额释放、索引定时补建（v76）

- **长正文/300 emoji 不再被纸面布局回滚**：`fitText` 在缩到 9px 仍溢出时不再让 `syncLetter` 把值恢复为上一合法状态，而是给编辑态与阅读态都加 `is-scroll` 允许纸面内上下滑动，并提示「内容较长，可以在纸面上下滑动查看」；合法正文（≤300 码点）一律保留，只有超限、草稿校验失败或服务端拒绝才恢复。补 360px 视口下 300 个 emoji 与 300 个中文的 E2E 保留断言（修复 v75 本地 Playwright 因字体度量差异导致的 emoji 用例失败）。
- **漫游删除清理举报 DO**：`deleteOwnRoamLetter` 与 `adminDeleteRoamLetter` 删除 KV 记录、`roamrep:` 与 `roamid:` 后，best-effort 调用 `roam-rep:<id>` 的 `/purge` 清掉 atomic 举报计数与 24 小时去重状态；失败不阻断删除，记 `roam.report_purge_failed` 诊断指标。
- **举报失败释放 IP 限频名额**：`reportRoamLetter` 的 `roam-rep:` `/report` 调用失败时，对齐创建路径释放刚占用的 `roam-report-ip:<ip>` 小时名额，避免 DO 短暂故障后用户被误判为举报超限。
- **漫游索引定时增量修复**：每小时 cron 新增 `repairRecentRoamIndexes`，扫描最近一页（200 条）漫游信并补建缺失/写坏的 `roamid:<id>` 索引（TTL 与主记录剩余寿命对齐，幂等），增量缺口一小时内自愈；更早历史仍可用 `npm run backfill:roam` 全量回填。
- **语义与文档**：`roam-global:<dayKey>` 日配额 reserve/release 的 `hour` 固定传 `0`（对象名已按 UTC 日期隔离），移除易误读的 `dayHour`；README 不再写死单测断言数量（改为以实跑输出为准）。
- **版本与校验**：`?v=76`、`shuxin-v61`、`APP_VERSION=76`；`worker/test.mjs` 新增第二十八轮断言（共 1214 条），`worker/check.mjs` 同步；Playwright 35 条全部通过。

## 第二十七轮：漫游索引优先与 pending 语义、历史索引回填、文档拆分（v75）

- **漫游按 id 查找统一为索引优先**：新增 `findRoamLetter`，删除、举报、`/roam/l/:id` 分享页与后台删除都先查 `roamid:<id>`（O(1)）；索引缺失时回退扫描最近 3 页（600 键）并惰性补建；索引指向已失效记录时清理悬空索引并返回 404。索引缺失且超出扫描窗口、或 KV 读失败时返回 `503 { error: "pending" }` + `retry-after`（不再误判 404），只有确认主记录不存在（404）或删除成功（200）才清本机凭证。
- **前端删除凭证保护**：`deleteMineLetter` 收到 503 时保留本机凭证并提示「索引或服务还在同步，稍后再试」；读信弹窗删除同样只在成功后清凭证。
- **历史索引回填**：新增 `worker/backfill-roam-index.mjs` 与 `npm run backfill:roam`（幂等、支持 `--dry-run`），用 Cloudflare REST API 分页列 `roam:` 键、批量读记录并按剩余寿命写 `roamid:<id>`，补齐后删除/分享/举报不受扫描窗口限制。
- **漫游列表口径**：`/roam` 页面提示与读屏列表标题写明「只展示最近 60 封，不提供翻页与搜索」；API 文档注明 `page`/`limit`/`q` 等参数会被忽略。
- **文档结构与协作口径**：部署/凭证/发版注意/健康检查/备份恢复/监控拆到 `docs/OPERATIONS.md`，README 只留摘要与入口；新增 `SECURITY.md` 与「贡献与安全」小节（个人项目、暂不接受 Pull Request，欢迎 Issue）；目录结构补 `docs/`、`backfill-roam-index.mjs`；已知取舍补 300 码点与字体度量说明、漫游长期迁移建议。
- **旧 GitHub Pages 地址修复**：Pages 构建源从 legacy `main` 根目录改为 GitHub Actions（`build_type=workflow`），新增 `.github/workflows/pages.yml` 与 `.github/pages/index.html`，只发布 `index.html`/`404.html` 跳转页（`noindex` + canonical + `meta refresh`/JS 保留 query 与 hash 跳转 `https://caducous.indevs.in/`），旧地址不再 404，也不再公开仓库文件。
- **版本与校验**：`?v=75`、`shuxin-v60`、`APP_VERSION=75`；`worker/test.mjs` 新增第二十七轮断言（窗口外索引删除、窗口外 pending 503、KV 抖动后重试、悬空索引清理、回填脚本与文案断言，共 1202 条），`worker/check.mjs` 同步文档/脚本检查；Playwright 全量通过。

## 第二十六轮：漫游凭证一致性、原子计数、单树分享与文档规范（v74）

- **漫游删除凭证一致性**：`GET /api/roam/letters?ids=` 优先走 `roamid:<id>` 索引；历史记录缺索引或写入失败时回退扫描最近 `roam:` 记录（最多 3 页 × 200 键），命中后按剩余 TTL 惰性补建 `roamid:`。响应新增 `missing`（确认扫完窗口仍未命中）与 `pending`（索引延迟或超出扫描窗口），前端只有 `missing` 才清理本地凭证；网络错误、超时、服务异常或存在 `pending` 时保留凭证并提示稍后重试。举报公开信时同样惰性补建缺失索引。
- **漫游限流/日配额/举报计数迁入 Durable Object**：种树每 IP 每小时限额（`roam-create:<ip>`）与全站每日上限（`roam-global:<day>`）通过 `Counters` `/create/reserve` 原子占位，第二个占位失败时释放第一个；单封举报计数与同 IP 24 小时去重通过新增 `/report` 端点原子处理（`/purge` 同步清理）；举报 IP 限频也走原子计数。KV 保留 7200s / 36h 的计数镜像与旧环境近似回退；配置了 DO 但调用失败时拒绝写入（503），避免多放行。隐私页同步说明 DO 原子统计与未配置时的近似回退。
- **隐私页字段与保留期补全**：公开信行补充不可逆删除凭证哈希、`roamid:<id>` 索引（180 天）、举报计数 `roamrep:<id>`（180 天）与 `roamrepip:…`（24 小时）、限频桶 `rl:roam:*`（2 小时）与全站日配额桶（36 小时）；「漫游页本地状态」说明仅清理服务端确认失效的记录；管理员范围补充漫游计数说明。
- **单棵漫游树分享页**：新增 `GET /roam/l/:id`，从 KV 元数据在服务端注入 `title` / `description` / `og:*` / `twitter:*` / `canonical` 并用 `meta refresh` 回跳 `/roam?planted=<id>`，无记录返回 404；读信弹窗新增「复制这棵树的链接」按钮，种树响应带 `shareUrl`。
- **缓存与安全头**：`/roam`、`/roam/write`、`/privacy` 改为 `public, max-age=300, s-maxage=3600, stale-while-revalidate=86400`；`/roam/l/:id` 同款边缘缓存（404 `no-store`）；`_headers` 补 `/roam.css`（1 年 immutable）、`/icon-*.png`（30 天）、`/sitemap.xml`（1 小时）；`/api/*` 与后台/405 响应补 `X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy`。
- **i18n 白名单**：删除 11 个确认未使用的中文键（`common.*`、`share.share_text`、`gen.fail.*`、`toast.copied/copy_failed`），新增 `worker/i18n-allowlist.mjs` 登记静态 HTML 镜像键与动态前缀，单测扫描字典与 `t()` 引用，未登记未使用键会失败。
- **许可证**：新增根目录 `LICENSE`（保留所有权利 / All Rights Reserved，中英双语），`package.json` 增加 `"license": "UNLICENSED"` 并保留 `private: true`；README「已知取舍」说明公开源码不等于允许复用。
- **代码与文档修正**：`fitText` 去掉 4px 容差，300 码点（含 emoji）保留在纸面内；`readLetter` 注释更正为限次信 GET 交付时原子消费；README 按「快速体验 → 本地开发 → 环境变量 → 目录结构 → 部署发布 → 功能架构 → 隐私与后台 → 已知取舍 → 版本历史」重排，历史轮次迁入本文件；修正旧 GitHub Pages 地址（已 404 下线）、本地端口（Worker 8787 / Turnstile mock 8788 / Turnstile Worker 8789）、`GET /api/letters/:id` 计数口径与 E2E 条数不写死的约定。
- **版本与校验**：`?v=74`、`shuxin-v59`、`APP_VERSION=74`；`worker/test.mjs` 新增第二十六轮断言（共 1171 条），`worker/check.mjs` 同步关键检查；Playwright 全量通过并更新两端深色隐私页视觉基线。

## 第十轮：审查清单修复

- 第一梯队：管理员密钥缺失时直接拒绝会话验签，移除 `'unconfigured'` 默认密钥；限次信在服务端交付时原子消费，`/opened` 不再累加；IP/UA 统一用途分离 HMAC；全部接口换 `readJsonCapped`；物理清理失败返回 207 `partial` + `admin:purgeq:<id>` 待清理队列、DO 支持 `/purge` 与 alarm 清理；导出扫满 50 页未完成时也标 `truncated`。
- 第二梯队：首屏不再等字体（1 秒竞速，字体到后重绘，art/tree 加 modulepreload）；分享密码框与解锁面板按 visualViewport 避让软键盘；旋转/缩放后用 `setSceneBase` 重排树；SW 预缓存瘦身、逐项容错、带 `?v=` 严格匹配；管理链接复制失败时展示可选中输入框并在返回修改/再写一封时清理隐藏 DOM；选图放宽到 `image/*` 由浏览器解码；正文与名字按 Unicode 码点计数（含服务端）；草稿超配额时降级只存文字并提示；manifest 不锁竖屏；粗指针设备触控目标 ≥ 40px。
- 第三梯队：`public/` 静态资源白名单；版本门禁；健康检查与发布冒烟；预览/部署/回滚 workflow；Playwright 核心流程；KV 备份/恢复脚本与本手册。增长向（专属 OG 图、二维码、回一封、漏斗、sitemap）尚未纳入本轮。

## 第十三轮：代码追溯、运行健康与体验/可观测性跟进

- 仓库同步与发版追溯：v48–v50 的 Worker、前端、`wrangler.toml`、测试与工作流已推送回 GitHub `main`，打版本 tag；部署从 `main` 的提交出包，线上版本（`/api/health`、`?v=`、`shuxin-vN`）与仓库一一对应。
- 运行健康视图：后台新增 `#healthCard`“运行健康”面板与只读接口 `GET /admin/api/health`（需管理员会话）。实时探测 KV 与 Durable Object `/ping`（不读写存储），结合最近一次总览快照汇总 DO 未绑定/不可达、Turnstile 未启用或半配置（未启用会作为提醒并把健康标为“需关注”）、索引 metadata 超过 80%/超过 1024 字节（附最大记录 ID）、索引扫描截断、清理队列积压、接口错误/客户端错误突增（阈值：接口 25/单项 10，客户端 50/单项 20）；总览接口同时返回 `health`、`turnstile`、`clientErrors`、`indexMetaMaxId` 并写入 `admin:health:snapshot` 供轻量健康接口使用。
- 全局最近访问与扫描：确认打开只写每封 `admin:meta.lastAccessAt` 与索引 metadata `a`，不再写全局 `admin:lastAccess*`；列表/导出/总览的 `scannedPages`、`scanCapped`、`truncated` 继续在后台和健康检查中显式提示（规模再大时迁移 DO 有序索引或独立索引表）。
- metadata 预算策略落地：`fitIndexMeta`（导出供测试）明确“先按比例截断摘要 `s` → 清空收件人/署名 → 丢弃摘要 → 固定字段仍超限则抛 `index_meta_overflow` 拒绝写入”，后台告警与健康视图都会带出体积最大记录 ID。
- 照片校验加固：PNG 继续逐块 CRC + 解压校验；JPEG 增加精度/分量/段长度/EOI 尾部约束；WebP 严格校验 RIFF 长度、chunk 顺序/填充/未知块/动图拒绝、VP8 关键帧与首分区边界、VP8L 签名/版本/尺寸、VP8X 保留位与画布尺寸一致性，画布与内存预算限制在 120×160 像素内（Worker 仍不做完整熵解码，隐私说明已同步口径）。
- 访问分类指标：读取/上报/撤回/管理接口补充 `view.invalid_id|revoked|expired|limit`、`open.invalid_id|revoked|expired|limit`、`revoke.forbidden|invalid_id`、`manage.forbidden|invalid_id` 等指标；加密信密码只在浏览器参与解密，输错通过客户端 `unlock_failed` 聚合上报。
- 长链接与分享提示：生成链接前在分享面板常驻提示“链接就是钥匙：拿到链接的人就能打开；可设有效期、只看一次，发出后也能撤回”；退回长链接时提前与结果处提示长度、聊天软件截断、聊天记录/浏览器历史/剪贴板残留以及不支持次数限制，服务端日志不记录完整链接。
- 前端体验与可观测性：外部一言成功结果按日期缓存进 `sessionStorage`（`shuxin-quote-v1`），弱网先用缓存/内置句；`tree.js` 改为首次交互或空闲时动态加载（移除首页 modulepreload，封面只依赖 `art.js`）；SW 增加离线导航说明页与静态资源 503 降级、检测到新版本显示“刷新更新/稍后”提示条，离线/恢复有轻提示；客户端错误按短代码聚合批量上报，`/api/config` 返回 `counters`/`version` 供前端识别计数降级与版本。
- 版本与校验：`?v=51`、`shuxin-v36`、`APP_VERSION=51`；`worker/test.mjs` 新增第十三轮回归（共 782 条断言），覆盖 metadata 截断/拒绝、WebP 畸形样本、遥测校验与限流、无效访问分类指标、健康接口各告警分支；`worker/check.mjs`、Playwright 用例与隐私说明同步更新。（第十四轮基线为 `?v=52`、`shuxin-v37`、`APP_VERSION=52`、806 条断言；第十六轮已升至 `?v=53`、`shuxin-v38`、`APP_VERSION=53`、866 条断言。）

## 第十四轮：仓库工程与 CI、预览只读、备份自动化与灾备演练

- 依赖锁定与静态门禁：`@playwright/test` 1.64.1、`@axe-core/playwright` 4.14.1、`eslint` 9.39.2 精确写入 `devDependencies` 与 `package-lock.json`；CI 改为 `npm ci` + `npx playwright install --with-deps chromium` 后 `npx playwright test`，删除原先的 `npm install --no-save @playwright/test@1.49.1`。新增 `eslint.config.mjs`（flat config，基于 `@eslint/js` recommended 与自定的正确性规则：未使用变量、禁止空 catch、重复键/声明、`require-atomic-updates`、危险字符串定时器、`innerHTML +=`、自定义 `local/valid-event-name` 校验 `addEventListener/removeEventListener` 的事件名白名单），覆盖 Worker、`public/js`、Service Worker、E2E 与配置文件，`npm run lint` 0 error 并接入 CI 与 deploy 前检查。
- Workflow 最小权限：`ci.yml`、`deploy.yml`、`rollback.yml`、`backup.yml`、`monitor.yml` 均显式 `permissions: contents: read`；`preview.yml` 仅额外保留评论所需的 `pull-requests: write`。
- 预览环境只读：Worker 在 `fetch` 入口判断 `isPreviewHost(url, env)`——`*.workers.dev` 预览域或 `env.PREVIEW_READONLY === '1'` 为真（生产域 `caducous.indevs.in` 与 `localhost/127.0.0.1` 例外），非 GET/HEAD 的 `/api*`、`/admin/api*` 请求返回 `403 { error: 'preview_readonly' }` 与 `x-shuxin-preview: readonly`；`preview.yml` 上传时追加 `--var PREVIEW_READONLY:1`。前端 `ERR_TEXT` 增加“预览环境只读”提示；健康/配置读取在预览仍可用，预览测试不会污染生产 KV、限流计数或后台数据。
- E2E 关键路径补齐：`flows.spec.mjs`（加密信客户端 `enc:1` 与信封印章字段、错误密码与正确密码解锁、照片上传像素化与三类拒绝、管理链接撤回及按钮恢复、Turnstile 本地 mock 的“先验证后生成”、照片缩放/左右位置/恢复/清除/拖拽、分享选项说明与摘要、阅读加载提示与翻面按钮）、`a11y.spec.mjs`（axe WCAG 2A/AA、浅/深色对比度、390/360px 布局溢出与色块不重叠、帮助弹窗焦点锁与 Esc 归还）、`pwa.spec.mjs`（SW 预缓存含 `shuxin-v41` 与 `?v=56`、离线缓存页与未缓存页 503 降级、伪造 `updatefound/statechange` 触发更新提示条并可关闭）、`visual.spec.mjs`（`mobile-chromium` Pixel 5 与 `desktop-chromium` 1280×900 的首页/分享面板/深色隐私页 6 张基线，`maxDiffPixelRatio: 0.02`）。`playwright.config.mjs` 本地 `webServer` 自动拉起 Turnstile mock（8788）、主 Worker（8787）与带 Turnstile 配置的 Worker（8789）。
- 前端稳定态与样式修复：启动流程末尾设置 `#app[data-ready="1"]` 供 E2E 稳定等待；Service Worker 注册条件扩到 `https:` 或 `localhost`/`127.0.0.1`。减少动效块由 `transition-duration:.01ms` 改为 `transition:none!important`（避免 `transition-property:all` 让 `font-size` 变更延迟一帧，导致 `fitText` 同步读旧 `scrollHeight` 误判满字回滚）；`.pass-entry` 的 `right:-8px` 改为 `right:0`（修复 360px 分享面板横向溢出）。
- 自动备份与监控：新增 `.github/workflows/backup.yml`（每周日 UTC 03:17 备份 KV、gpg AES-256 加密、artifact 保留 30 天，缺 Secret 显式失败）与 `.github/workflows/monitor.yml`（每 30 分钟运行 `worker/monitor.mjs` 检查 `/api/health`、`/api/config`、首页与后台 `/admin/api/health` 告警项）；`worker/backup.mjs` 增加 `prefixStats` 分类统计与 restore 条目结构校验；`worker/test.mjs` 新增 KV 恢复 + DO 重置（全新 `FakeCounters`）演练用例，明确 RPO/RTO 口径（见备份手册）。
- 索引扩容阈值：`INDEX_SCALE_WARN = 40000`，`buildAdminHealth` 接收 `letterCount` 并在达到阈值时输出 `index_scale_near_limit` 告警，`health.index` 返回 `letterCount` 与 `scaleWarnAt`，后台健康页显示已扫描信件数；`adminHealth` 从快照 `total` 取值，`adminStats` 传入当前 `total`。
- 文档同步：README 修正首页 `color-scheme: light dark` 描述，补齐部署/预览只读/备份自动化/监控/扩容阈值/DO 灾备口径，并记录 Cloudflare WAF 速率规则与多环境（Account ID / KV namespace ID）绑定分离的运维建议；版本升至 `?v=52`、`shuxin-v37`、`APP_VERSION=52`，单测共 806 条断言。（后续第十五、十六轮升至 `?v=53`、`shuxin-v38`、`APP_VERSION=53`、866 条断言；第十七轮升至 `?v=55`、`shuxin-v40`、`APP_VERSION=54`、874 条断言。）

## 第十七轮：照片编辑增强、分享信息层级与阅读反馈

- **照片编辑增强**：在旋转与上下位置之外，新增左右位置与缩放滑杆（`pixelatePhoto(source, focus, focusX, zoom)`，缩放 100%–200%）、「恢复原图」（重置旋转/位置/缩放）与「清除照片」（一键回到当前主题的默认像素封面）；卡片区域支持直接拖入图片文件替换照片（`#stage` 的 dragenter/dragover/dragleave/drop，同时阻止浏览器误打开图片），拖入与选择文件共用同一套校验。解码失败时用文件头魔数（`sniffImageKind`）区分提示：文件读取失败、HEIC/HEIF 等当前浏览器不支持的格式、已知格式但文件损坏/不完整，并在选图区注明「支持的格式以浏览器能否解码为准」。
- **分享面板信息层级**：有效期与打开次数选项下方各有一行随选择实时更新的短句说明（如「对方最多只能打开一次」「链接保留 30 天后失效」）；生成链接后把有效期、打开次数、是否加密码（或长链接降级）汇总成一行摘要显示在链接下方；长链接降级与回退提示补充「精简正文或换更小的照片」建议；生成前对明文 payload 做 380KB 接近上限预警；`navigator.share` 的文案按普通信 / 照片信 / 加锁信区分，并补上缺失的 `app.title` 字典键。
- **阅读端加载与反馈**：打开分享链接直接进入（无等待动效/提示）；树长好后在卡片下方显示「翻面查看」按钮（`#flipHint`，点击等同打开信件，展开后自动隐藏；按钮位置由 `placeFlipHint()` 按悬挂卡片实际下沿写入 `--flip-top`，窗口尺寸/横竖屏变化同步重排，不会落在卡片中间被纸面挡住），底部提示改为「点一下卡片，翻面查看这封信」；「再长一次」说明上移到操作按钮上方（`order:-1`）。
- **首屏与可识别性**：字标下方新增固定价值主张短句「把不方便当面说的话，做成一张像素卡片；长成树后，把链接发给对方。」（写信/长树/阅读/选图时自动淡出）；「怎么玩」帮助按钮增加可见文字标签，不再只有问号图标；选图区补充拖入提示。
- **后端配合（超限反馈）**：创建接口的 `too_large`（413）响应新增 `reason` 字段（`request` / `payload`）；`bad_payload` 400 对照片被拒（`validatePhoto` 失败）与正文超长（`body`）带上 `reason: 'photo'` / `body`，`error` 字段保持原值兼容旧前端。前端据 `reason` 与本地照片状态分别提示「换一张更小/更简单的照片」或「精简正文」，草稿保留并可重试；`photo` 拒绝同时保留 `create.photo_rejected` 错误指标。错误码与提示映射仍集中在 `GONE` / `ERR_TEXT` 与 i18n 字典中。
- **小屏与横屏**：`≤380px` 下照片工具条上移收紧、三段滑杆压缩间距，摘要字号同步缩小；横屏（高度 ≤560px）下照片工具条移到底部居中、翻面按钮贴到卡片右侧、价值主张与拖拽说明隐藏，避免遮挡卡片与右侧工具列；深色模式补齐新控件配色。
- **版本与校验**：`?v=55`、`shuxin-v40`、`APP_VERSION=54`；`worker/test.mjs` 新增第十七轮断言（首页新结构、照片/拖拽/错误细分/分享摘要/阅读提示前端接线、i18n 新键、样式、`too_large` 与照片拒绝的 `reason`），共 875 条；`worker/check.mjs` 补充首页新结构检查；Playwright 新增照片编辑增强、分享说明与摘要、阅读加载与翻面按钮用例，并覆盖 360px 照片工具条不溢出；翻面按钮按下时保留居中位移（`.flip-hint:active` 覆盖 `.pill:active` 的纯 `scale`），并随悬挂卡片实际下沿定位，修复被 `#stage` 拦截点击的问题；视觉基线更新首页与分享面板（分享面板截图经 `stylePath: tests/e2e/visual-share.css` 隐藏背后随机树画布 `#fx/#fx2`，避免随机树形造成的像素抖动；断言 API 不支持内联 `style`，样式需走文件）；隐私说明同步本地处理范围（拖拽/缩放/清除/恢复原图与失败提示均在本机处理）。

## 第十八轮：后端 fail-closed 与前端状态兜底、性能与 SW 优化

- **后端安全与可靠性**：独立 `ADMIN_SESSION_SECRET` 成为必填项（缺失登录返回 503 `admin_unconfigured`，纯 KV 多管理员同样生效）；管理员登录失败限流改由 Durable Object `login:<ipHash>` 串行计数，无 DO 时按 IP Promise 链串行 + KV 兜底，成功清零，失败审计只写首次/阈值/首次锁定（防止撞库刷爆审计），未知/非法用户名也执行等成本 PBKDF2 防枚举；DO 异常时创建/打开/登录一律 503 失败关闭，不再退回 KV 近似多放行一次；预览环境 GET 后台接口（统计/列表/详情/导出）跳过补建、清理重试、快照/审计/冷却写入，只读导出不再因跳过审计而 500；后台写接口校验 `Origin` 与 `Sec-Fetch-Site`（跨站 403 `bad_origin`）；viewer 角色不再能读信件详情/正文与照片（需 moderator 及以上）；公开路由加顶层异常兜底（页面 500 纯文本、接口 500 JSON `internal`）并记录 `public.internal`；新增 `scheduled` 定时任务（`wrangler.toml` `crons = ["23 * * * *"]`）驱动待清理队列重试；新增只读监控令牌 `MONITOR_TOKEN` 仅放行 `GET /admin/api/health`（SHA-256 恒定时间比对，≥16 字符），监控脚本/工作流优先用令牌或专用 viewer 账号，不再回退真管理员密码；加密备份 artifact 保留 90 天，并支持配置 `BACKUP_ARCHIVE_KV_NAMESPACE_ID` 用 `backup.mjs archive/archive-get` 写入隔离 KV 归档 180 天。
- **前端可访问性与状态兜底**：写信/长树阶段隐藏控件加 `visibility:hidden`（`.dock.gone` 与 `under`），键盘 Tab 不再落到透明按钮；阅读端卡片打开后移除 `role=button`/`tabindex`；`#breakBtn` 仅在退回正面且已有正文时出现；解锁仅在密码解密失败时提示「密码不对」，解锁后渲染异常走「打不开」而非白屏；新增 `state.revoked` 撤回闭锁（清空链接、禁用复制/二维码/撤回、摘要改「已撤回 · 链接已失效」、隐藏二维码与链接元信息）；「再写一封」有内容/草稿时先确认；iOS 下信纸输入字号提到 16px 并用缩放保持视觉尺寸避免聚焦放大跳版。
- **引导与分享体验**：首页新增四步引导句（选封面→翻面写信→写好撕开→发链接），翻面按钮带文字，精简的「撕开」写完才出现；分享面板增加可见分组标题（链接有效期/对方能打开几次）与实时提示，生成后汇总有效期/打开次数/是否加密码；撤回按钮改危险色；管理链接收进独立高权重卡片并强调「撤回用，务必保存」；新增「看看树」收起面板与「分享链接」重开按钮、二维码「保存二维码」下载 SVG；分享链接禁用系统分享字面量标题问题、移动端复制按钮文案用 i18n；`Turnstile` 取配置失败不再死循环（显示「重试获取配置」并保留草稿），主题跟随深浅色；回一封延续原信主题、提示「不是站内对话」，已有草稿且收件人冲突时保留草稿并提示手动修改；短链等待显示「正在打开…」并在 3s/8s 后提示慢网文案，长树可跳过动画；对比度与粗指针触控热区、深色模式新控件补齐。
- **性能与 Service Worker**：封面绘制改为离屏画布按主题缓存 + `Uint32Array` 像素缓冲一次 `putImageData`（与旧版随机序列/形状逐像素一致，不再逐像素 `fillRect`），冷启动显著降低；树动画按帧耗时自适应降频（`lowPower` 120ms/110ms）、长成后 6 秒无交互暂停 rAF、交互/`gust()` 唤醒，`skipGrow()` 可立即长完；SW 预缓存去掉 `cache:'reload'` 避免首访重复下载约 770KB、逐项容错并写完成标记 `MARKER`、部分失败时保留上一版完整缓存、模块 import 统一带 `?v=55` 防 immutable 旧缓存；字体从 679KB 精简为 174KB（界面用字 + GB2312 常用字子集，生僻字回退系统字体，`check.mjs` 限制 ≤300KB）。
- **版本与校验**：`?v=55`、`shuxin-v40`、`APP_VERSION=55`；`worker/test.mjs` 新增第十八轮 66 条断言（会话密钥 fail-closed、只读预览无副作用/只读导出、Origin 校验、DO fail-closed、登录原子限流/审计/清零、监控令牌、scheduled 清理、顶层异常兜底、前端/样式/SW/字体/备份静态检查），共 **942 条**；Playwright 新增 `tests/e2e/round18.spec.mjs` 5 个用例（引导与隐形控件、分享面板标题/摘要/收起/重开/保存二维码、撤回闭锁与再写确认、回一封主题与草稿提示、慢网等待提示），全量 **31 条**通过；视觉基线仅更新分享面板（新增标题/提示导致高度变化），首页封面与深色隐私页保持不变。

## 第十九轮：第十八轮复查回归修复

- **前端回归修复**：`fitText()` 按计算样式的 `zoom` 反推实际字号，iOS 小屏下视觉 12→9px 对应实际 16→12px，内联字号不再盖掉防聚焦放大的 16px（非 iOS 行为不变，`scrollHeight/clientHeight` 比较与容差同步按 zoom 换算）；字体 URL（preload/`@font-face`/SW 预缓存/隐私页）与 QR vendor 脚本统一带 `?v=`，老用户能拿到子集字体，`worker/check.mjs` 新增这两处版本一致性检查；树静置停帧后 `resize()` 在 tree 模式无条件补绘一帧，旋转/缩放不再把树清空；撤回后管理链接进入终态（按钮禁用、清 `dataset.url`、隐藏管理区与手动复制框），生成新链接时恢复按钮；SW 离线兜底跨缓存查找保留的旧版缓存（精确匹配优先，旧版忽略 `?v=` 兜底，只在网络失败时触发，在线不串版本）；「再长一次」失败 `catch` 后走 `showGone('internal')` 错误页并上报 `regrow_failed`，不卡等待文案；价值主张/引导行淡出后 `visibility:hidden` 退出无障碍树（延迟切换保留淡出过渡）。
- **版本与校验**：`?v=56`、`shuxin-v41`、`APP_VERSION=56`；`worker/test.mjs` 新增第十九轮静态断言；Playwright 补撤回管理终态、引导 `visibility`、zoom 字号反推与 SW 旧缓存离线兜底用例。

## 第十五、十六轮：后台性能与多管理员、前端模块化与分享体验增强

- **后台列表/导出 N+1 优化（A3）**：索引 metadata（`admin:idx:*`）在原有筛选字段外补充完整展示字段——`v`（打开次数）、`a`（最近访问时间）、`s`（主题摘要）、`n`（内部备注）、`fa`（风险标记时间）、`ua`（更新时间）；列表与导出直接从索引组装行数据，不再逐条 `GET admin:meta:<id>`。旧索引缺少新字段时自动回退读取 `admin:meta:`，补建/更新索引时补齐；`fitIndexMeta` 按固定顺序裁剪摘要、备注与收件人/署名，保证 KV metadata 不超过 1024 字节，仍超限时拒绝写入并告警。十五轮单测统计 `admin:meta:` 读取次数，确认列表与导出不再产生 N+1 读取。
- **多管理员与角色（A4）**：新增 KV 账号 `admins:<username>`（角色 `viewer` 只读 / `moderator` 审核 / `admin` 管理员），密码使用 PBKDF2-SHA256（100,000 次迭代、独立盐）哈希保存，接口永不返回哈希；登录页新增用户名输入（单管理员环境留空即可，沿用 `ADMIN_PASSWORD_HASH` 的 env 管理员）。会话签名载荷含用户名与角色；KV 账号每次请求都会复核账号状态，删除账号或调整角色立即生效；可修改角色而不重置密码。权限边界：`viewer` 仅可读总览/健康/列表/详情/审计/照片；`moderator` 可标记风险、填写备注、标记审核；`admin` 额外可撤回、物理清理、批量操作、导出、索引补建与管理员账号管理（禁止删除自己与最后一个管理员）。所有后台审计记录写入操作人 `admin` 字段；后台页面按 `data-role` 隐藏无权操作区并显示当前身份，新增管理员账号面板。
- **前端模块化与 i18n 基础（A1/A2）**：从 `app.js` 拆出 `public/js/ui.js`（toast/弹入/交错/重播）、`public/js/telemetry.js`（客户端错误与事件计数批量上报）、`public/js/turnstile.js`（Turnstile 卡片与配置预取）、`public/js/i18n.js`（字典、`t()` 占位符替换、`applyI18n()`，默认 `zh-CN`，可注册其它语言）、`public/js/qr.js`（二维码 SVG 生成）；`app.js` 仍保留核心状态机与绘制逻辑，单测把 6 个前端模块拼合后做原有关键字断言。分享、生成链接、人机验证、网络离线/恢复与草稿提示接入 `t()`。
- **分享体验增强（D）**：分享面板新增「二维码」按钮，按需动态加载本地托管的 `qrcode-generator` 1.4.4（MIT，`public/js/vendor/qrcode.js`，仅首次点击时加载），把当前分享链接绘成 SVG 二维码展示在面板内，不请求任何第三方服务；打开信件页新增「回一封」按钮，跳到 `/?write=1&to=<署名>` 并预填收件人（署名经规范化、截断到最大长度，处理完立即清理地址栏参数）；照片新增旋转（左/右 90°）与上下裁切位置滑杆，均在浏览器本地基于最长边 1600px 的源图重算像素画，不上传原图；新增 `/sitemap.xml` 路由（仅首页与隐私页，不含短链与后台）并在 `robots.txt` 声明。
- **版本与校验**：`?v=53`、`shuxin-v38`、`APP_VERSION=53`；`worker/test.mjs` 新增第十五轮（N+1、metadata 截断、多管理员/角色/审计/会话真实性、后台页面结构）与第十六轮（sitemap、二维码/回一封/照片工具相关前端结构与 SW 预缓存）断言，共 866 条；`worker/check.mjs` 增补新模块与 `sitemap.xml` 必需文件、预缓存版本检查；Playwright 新增「分享增强：二维码、回一封预填、照片旋转与裁切位置」用例（全量 23 条通过）；隐私说明补充多管理员角色与审计操作人、二维码/回一封/照片调整均在本地处理的说明。

## 第十二轮：使用体验报告修复

- 写信表单：收信人/署名的占位提示改由 `data-empty` 显式状态控制（`syncNameEmpty` 随字数同步更新），不再依赖容易被 contenteditable 残留节点破坏的 `:empty`，输入内容后提示不叠合；左下角字数统计上移并加深色衬底、限制宽度，在小鸟脚下横枝左侧留出空隙，满字数时数字也完整显示、不被插画压住。
- 草稿离开：新增站内确认对话框，点站内链接时明确区分「保留草稿并离开」「放弃草稿」「继续写」；`beforeunload` 只在正文/姓名/照片/密码等实质内容存在时触发，空白写信页刷新或离开不再弹原生框；已确认的站内跳转不会再次触发原生确认。
- 帮助弹窗关闭：关闭前先把焦点移出弹窗并清理延时焦点计时器，延时回调先确认弹窗仍打开、元素有布局再聚焦；弹窗内 Tab 循环共用 `trapDialogTab`，减少关闭瞬间的布局查询警告。
- 顶部一言兜底：内置 6 句默认短句，启动即显示（按日期选取），外部接口成功后再替换；超时、失败或空返回都保留内置句，隐私说明同步更新口径。
- 深色模式：首页与隐私页跟随系统 `prefers-color-scheme` 切换深色配色，信纸保持浅色纸张以保证正文对比度；主题色元数据按浅/深色分别声明。
- 主题色块名称：六种内置主题与「照片」入口下方显示小字名称（`data-name` + `.swatch::after`），色块区预留标签高度，宽屏竖排/横屏四列加大行间距，窄屏 7 列不重叠。
- 桌面阅读纵向节奏：桌面阅读页信纸略下移（`top: 47%`）、底部操作区略上收（`bottom: max(72px, …)`），缩短信纸到底部按钮的空白；移动端与横屏布局不变。
- 版本与校验：`?v=50`、`shuxin-v35`、`APP_VERSION=50`；`worker/test.mjs` 新增第十二轮静态断言（共 722 条），`worker/check.mjs` 同步隐私页配色断言与本轮关键结构检查。

## 第十一轮：审查清单跟进

- 审计日志分页接通：前端新增“加载更早的审计日志”，消费接口的 `nextCursor`，按记录 ID 去重、加载中禁用按钮、游标原地打转时停止；翻页失败（游标过期）会提示重新查询且不清空已显示的记录。审计接口同时返回 `scannedPages`。
- 列表扫描上限可见：单次筛选扫满 `MAX_SCAN_PAGES`（25 段）仍未凑满一页时，接口返回 `scanCapped: true` 与仍可继续的 `nextCursor`，后台页码提示“本页未凑满，可点下一页继续扫描”，不再把稀疏筛选误当作没有更多结果。
- 最近访问改为索引汇总：打开信件不再写全局 `admin:lastAccess` / `admin:lastAccessId` 单键（避免并发互相覆盖），改为写每封 `admin:meta.lastAccessAt` 与索引 metadata 的 `a` 字段，总览 `latestAccessed` 在扫描索引时取最大值；旧全局键仅保留清理兼容。
- 索引 metadata 体积预算：`indexMeta` 字段统一控制长度，写入前经 `fitIndexMeta` 校验不超过 KV 单条 metadata 1024 字节上限（超限先裁摘要、再清空收件人/署名）；总览返回 `indexMetaMaxBytes` / `indexMetaBudget`，超过 80% 时后台告警。
- 导出体验：保留 20 秒超时，新增“取消导出”按钮（中止请求并明确提示“已取消导出”）；截断时提示“请缩小筛选范围或用日期筛选分批导出”，CSV 文件头继续记录导出时间、筛选条件、是否截断与实际条数。
- 输入与照片校验已复核：收件人/署名/正文在前后端均为 NFC + 去除零宽/双向控制/变体选择符并折叠空白；照片为 PNG（校验 CRC、IHDR/IDAT/IEND，并解压校验行过滤字节）、JPEG（分段与 EOI）、WebP（RIFF/VP8/VP8L/VP8X）结构校验并核对 120×160 声明尺寸，仍不做完整像素解码（见隐私说明）。
- 移动端分享面板：`.share` 限制最大宽度与 100vw 余量，操作按钮列改用 `minmax(0,1fr)` 防止输入框/按钮把面板撑破，窄屏（≤380px）进一步收紧内边距，管理链接输入框可完整显示。
- Service Worker：`CACHE` 升至 `shuxin-v34`、预缓存资源统一 `?v=49`；自检新增断言确保预缓存中所有脚本/样式都带当前版本号，不含未版本化资源。

## 第二十至二十四轮：漫游空间与公开信（v65–v72）

- 新增独立漫游场景 `/roam` 与公开信写信页 `/roam/write`：复用像素叶片/精灵与树动画，首页顶部提供入口；公开信经 Turnstile（配置时）、同 IP 每小时 5 棵、全站每日 100 棵、敏感词过滤后写入 `roam:`（180 天 TTL），只存 `id/to/from/body/theme/createdAt/deleteHash`，不存 IP/UA/设备信息。列表接口返回最新 60 封，前端交错合并站长寄语最多展示 36 封+12 封站长寄语。
- 种树响应一次性返回 `deleteToken`（KV 只存哈希），支持凭本机 `localStorage` 凭证自删与举报（同 IP 同信 24 小时去重）；后台 `/admin/api/roam/letters` 支持 moderator 及以上查看与删除并记 `roam_delete` 审计；公开列表不暴露举报计数。
- 前端补充漫游加载占位、草稿暂存（`sessionStorage`）、客户端遥测与精灵分帧；v72 修复清单补齐 Turnstile 长链接兜底、分享面板不透明/隐藏滚动条、照片工具面板移到 dock 外固定定位、站长寄语与细节。

## 第二十五轮：隐私透明、我种过的树、弱网提示与 i18n 清理（v73）

- **隐私说明与本地状态**：隐私页补充漫游写信页会用 `sessionStorage` 暂存收信人、署名、正文、主题和公开确认勾选；新增「漫游页本地状态」披露 `shuxin-roam-own`（最多保留最近 50 棵，删除成功后立即移除，打开「我种过的树」时清理已过期/被删记录）、`shuxin-roam-reported`（最多 100 条）与 `shuxin-roam-bubble-seen`；接口异常计数补充说明短代码计数在页面隐藏/离开前暂存在当前标签页 `sessionStorage`。`roam-write.js` 保存删除凭证时按 ID 去重并只保留最近 50 个。
- **我种过的树**：后端新增 `roamid:<id>` 索引（值指向 `roam:` key，TTL 同 180 天），种树时写入、自删与管理员删除时同步清理；`GET /api/roam/letters?ids=a,b,c` 按索引回查最多 50 封本机种下的树，`cache-control: no-store`，跳过未知/损坏记录且不返回删除哈希。漫游页顶部新增「我种过的树」入口与弹窗：按本机凭证回查列表、显示收信人/署名/日期/正文，可「去树旁」定位或「删掉这棵树」，并自动清理本机已失效凭证与提示。
- **弱网打开提示**：短链阅读 `bootShort()` 在请求发出后延迟 600ms 显示一行 `role="status" aria-live="polite"` 的「正在打开这封信…」；回包、出错、离线或返回编辑时立即收起，快网不会闪现，也不恢复 v71 已删除的等待动画/骨架屏。
- **i18n 与 README**：删除 `i18n.js` 中未接入的英文半成品字典与 `roam.js` 对 `shuxin-locale`/`setLocale` 的无效读取，只保留 `zh-CN`（保留 `t()`/`applyI18n()`/`registerLocale()` 扩展能力）；README 修正字体说明为「常用字已子集化、生僻字回退系统字体」。
- **照片工具回归修复**：翻面写信时 `#photoTools`（原固定顶部）会遮住「写好了，去撕开」按钮；`.app[data-phase="writing"] .photo-tools` 在写作阶段改到底部（此时封面缩略图底座已隐藏），编辑阶段保持原位，`flows.spec.mjs` 照片上传/分享增强恢复通过。
- **版本与校验**：`?v=73`、`shuxin-v58`、`APP_VERSION=73`；`worker/test.mjs` 新增第二十五轮断言（共 **1093 条**），`worker/check.mjs` 同步隐私页/我种过的树/弱网提示/照片工具避让检查；Playwright 新增 `tests/e2e/roam-mine.spec.mjs`，更新 `flows.spec.mjs`/`round18.spec.mjs` 弱网用例、`pwa.spec.mjs` 动态版本读取，视觉基线更新移动端分享面板与两端深色隐私页；全量 **34 条** E2E 通过。`/roam/l/:id` 分享预览按增长功能单独排期。

