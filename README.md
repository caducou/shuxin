# 见信如树 · Folio 仿作

在线预览：<https://xjxjxxjxxxj.github.io/shuxin/>

对 [folio.theliang.com](https://folio.theliang.com/) 的一整套交互流程的本地复刻：挑一张像素封面 → 翻过来写信 → Break 把信撕成纸条 → 纸条埋进土里长成一棵树 → Share 生成链接 → 对方打开链接，树从种子重新长一遍，信挂在枝头，点开可读。

全部为纯前端实现，无构建步骤、无后端、无第三方依赖（除自带字体）。所有画面——六种像素森林封面、信纸、纸屑、树——都是 Canvas 2D 实时绘制的，没有使用原站的图片素材。

## 运行

ES Module 需要经由 HTTP 打开，直接双击 `index.html`（file://）会被浏览器拦下：

```bash
cd shuxin
python3 -m http.server 8787
# 打开 http://localhost:8787/
```

手机上看效果，可以用同一局域网访问 `http://<电脑IP>:8787/`。

## 流程与实现

| 环节 | 交互 | 实现位置 |
| --- | --- | --- |
| 挑封面 | 底部六张缩略图：绿叶 / 粉樱 / 银杏 / 枫红 / 雪林 / 海浪，也可上传照片（自动像素化 + 有序抖动） | `art.js` `paintCover` `paintSnow` `paintWave` `pixelatePhoto` |
| 翻面写信 | 点卡片或圆形按钮，CSS 3D `rotateY` 翻到背面；写给谁、正文、署名都可编辑，正文超长自动缩字号 | `style.css` `.card` `.face`，`app.js` `toWriting` `fitText` |
| Done | 翻回正面，卡片回到中间 | `app.js` `toFront` |
| Break | 卡片截成 13 条纸带飞落成一堆，纸堆发光，随后树从土里长出来，卡片缩小挂回枝头 | `tree.js` `shred` `grow` `drawTree` |
| Share | 把信编码进 URL hash（`#l=` + base64url JSON），复制/系统分享；每人 5 封，记在 localStorage | `app.js` `makeLink` `commit` |
| 阅读端 | 带 hash 打开时隐藏编辑界面，树重新生长，卡片挂上枝头；点卡片翻到信，出现 Regrow / Write | `app.js` `bootReader` `growReader` `openLetter` |

## 目录

```
shuxin/
├── index.html        页面骨架
├── style.css         布局、卡片 3D 翻转、毛玻璃按钮、宽屏适配
├── js/
│   ├── art.js        六种封面的程序化像素画、信纸、抖动、照片像素化
│   ├── tree.js       撕碎 / 生长动画与树的绘制（双层 canvas 做前后景叶子）
│   └── app.js        状态机与交互
└── fonts/            Fusion Pixel 像素字体（SIL OFL）
```

## 一些细节

- 卡片尺寸固定 300×400，布局用 CSS 变量 `--s` 按视口缩放，移动端和桌面端同一套代码；宽屏时卡片偏左、封面缩略图竖排成一列。
- 所有像素画都用 2px 网格落笔，缩略图直接从封面裁切，保证和正文画面一致。
- 树的枝条是递归生成的曲线段，叶子分两层画：大部分在卡片后面，约 1/6 画在前景 canvas 上，让信像被叶子包住。
- 链接里的内容全部在 hash 中，不经过服务器；照片以 dataURL 一并塞进链接，所以链接可能比较长。
- 这是学习模仿之作，不是原站，也没有原站的 Turnstile、配额后端等设施。
