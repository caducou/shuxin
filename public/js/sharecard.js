/* 见信如树 — 分享卡片：把封面、称呼与这封信的二维码排成一张竖版图片
   - 全部在浏览器本地用 Canvas 画，不上传任何内容，也不把正文、照片原图或密码写进图片
   - 卡片固定 1080×1440（3:4），颜色取自当前封面主题，始终用浅色纸面（图片会被转发到各种聊天背景上）
   - 二维码按整数模块尺寸绘制，避免非整数缩放造成的发虚与扫不出来 */
import { paintCover, byId } from './art.js?v=90';

export const SHARE_CARD_W = 1080;
export const SHARE_CARD_H = 1440;

const FONT = '"Fusion Pixel","Noto Serif SC","Songti SC","PingFang SC","Microsoft YaHei",serif';

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function setLetterSpacing(ctx, px) {
  try { ctx.letterSpacing = px + 'px'; } catch { /* 旧浏览器不支持字距属性，按默认字距绘制 */ }
}

/* 姓名等短文本：去掉控制字符、压缩空白；名字过长时按字数截断，避免撑出版面 */
function cleanLabel(text, maxChars = 20) {
  let raw = '';
  for (const ch of String(text || '')) {
    const cp = ch.codePointAt(0);
    raw += (cp !== undefined && (cp < 32 || cp === 127)) ? ' ' : ch;
  }
  const s = raw.replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length > maxChars ? chars.slice(0, maxChars - 1).join('') + '…' : s;
}

function fontOf(size, weight) {
  return (weight ? weight + ' ' : '') + size + 'px ' + FONT;
}

/* 居中绘制一行字：超宽时逐级缩小字号，最小到 minSize 为止 */
function drawCentered(ctx, text, x, y, maxW, startSize, color, opts = {}) {
  const { letter = 0, minSize = 18, weight = '', alpha = 1 } = opts;
  let size = startSize;
  setLetterSpacing(ctx, letter);
  for (;;) {
    ctx.font = fontOf(size, weight);
    if (ctx.measureText(text).width <= maxW || size <= minSize) break;
    size -= 2;
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.globalAlpha = 1;
  setLetterSpacing(ctx, 0);
}

function paintArtSource(theme, photoCanvas) {
  if (photoCanvas) return photoCanvas;
  const c = document.createElement('canvas');
  c.width = 120;
  c.height = 160;
  paintCover(c, theme);
  return c;
}

function drawQrMatrix(ctx, matrix, boxX, boxY, boxSize) {
  const quiet = 4;
  const total = matrix.count + quiet * 2;
  const mod = Math.max(1, Math.floor(boxSize / total));
  const size = mod * total;
  const x0 = Math.round(boxX + (boxSize - size) / 2);
  const y0 = Math.round(boxY + (boxSize - size) / 2);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(x0, y0, size, size);
  ctx.fillStyle = '#1f2226';
  for (let r = 0; r < matrix.count; r++) {
    for (let c = 0; c < matrix.count; c++) {
      if (!matrix.isDark(r, c)) continue;
      ctx.fillRect(x0 + (c + quiet) * mod, y0 + (r + quiet) * mod, mod, mod);
    }
  }
}

export function renderShareCard(canvas, opts) {
  const W = SHARE_CARD_W;
  const H = SHARE_CARD_H;
  const theme = byId(opts && opts.themeId);
  const paper = theme.paper;
  const locked = !!(opts && opts.locked);
  const to = locked ? '' : cleanLabel(opts && opts.to);
  const from = locked ? '' : cleanLabel(opts && opts.from);
  const url = String((opts && opts.url) || '');
  const date = opts && opts.date instanceof Date ? opts.date : new Date();
  const matrix = opts && opts.matrix;

  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.imageSmoothingEnabled = true;

  // 纸面底色 + 上下柔光
  ctx.fillStyle = paper.bg;
  ctx.fillRect(0, 0, W, H);
  const wash = ctx.createLinearGradient(0, 0, 0, H);
  wash.addColorStop(0, 'rgba(255,255,255,.52)');
  wash.addColorStop(.42, 'rgba(255,255,255,0)');
  wash.addColorStop(1, 'rgba(64,52,30,.06)');
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, W, H);

  // 双层细边框：外深内白，像一张压过边的信笺
  ctx.strokeStyle = paper.pale;
  ctx.lineWidth = 4;
  roundRect(ctx, 36, 28, W - 72, H - 56, 28);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,.6)';
  ctx.lineWidth = 2;
  roundRect(ctx, 50, 40, W - 100, H - 80, 20);
  ctx.stroke();

  // 页眉：站名 + 日期
  drawCentered(ctx, '见信如树', W / 2, 96, 760, 34, paper.mid, { letter: 12 });
  const pad2 = n => String(n).padStart(2, '0');
  const dateText = date.getFullYear() + '.' + pad2(date.getMonth() + 1) + '.' + pad2(date.getDate());
  ctx.font = fontOf(26);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'alphabetic';
  ctx.globalAlpha = .72;
  ctx.fillStyle = paper.mid;
  ctx.fillText(dateText, W - 78, 92);
  ctx.globalAlpha = 1;

  // 封面：白卡底 + 像素画（照片已在本机像素化，这里只负责等比放大）
  const artW = 360, artH = 480;
  const ax = (W - artW) / 2, ay = 136;
  ctx.save();
  ctx.shadowColor = 'rgba(40,32,18,.22)';
  ctx.shadowBlur = 36;
  ctx.shadowOffsetY = 14;
  ctx.fillStyle = '#fff';
  roundRect(ctx, ax - 18, ay - 18, artW + 36, artH + 36, 10);
  ctx.fill();
  ctx.restore();
  const src = paintArtSource(theme, opts && opts.photoCanvas);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(src, 0, 0, src.width, src.height, ax, ay, artW, artH);
  ctx.imageSmoothingEnabled = true;
  ctx.strokeStyle = 'rgba(40,32,18,.1)';
  ctx.lineWidth = 2;
  roundRect(ctx, ax - 18, ay - 18, artW + 36, artH + 36, 10);
  ctx.stroke();

  // 主标题 / 称呼 / 署名
  drawCentered(ctx, locked ? '给你留了一封带密码的信' : '给你留了一封信',
    W / 2, 712, 900, locked ? 52 : 62, paper.ink, { letter: 2 });
  const sub = locked ? '打开后输入密码才能看' : (to ? '致 ' + to : '一封写给你的信');
  drawCentered(ctx, sub, W / 2, 770, 880, 34, paper.mid, { letter: 2 });
  if (!locked && from) {
    drawCentered(ctx, '—— ' + from, W / 2, 816, 880, 28, paper.mid, { letter: 1, alpha: .86 });
  }

  // 分隔线 + 中点菱形
  ctx.strokeStyle = paper.lite;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(W / 2 - 110, 852);
  ctx.lineTo(W / 2 - 20, 852);
  ctx.moveTo(W / 2 + 20, 852);
  ctx.lineTo(W / 2 + 110, 852);
  ctx.stroke();
  ctx.fillStyle = paper.mid;
  ctx.beginPath();
  ctx.moveTo(W / 2, 844);
  ctx.lineTo(W / 2 + 8, 852);
  ctx.lineTo(W / 2, 860);
  ctx.lineTo(W / 2 - 8, 852);
  ctx.closePath();
  ctx.fill();

  // 二维码：白底板 + 整数模块
  const qx = 330, qy = 876, qs = 420;
  ctx.save();
  ctx.shadowColor = 'rgba(40,32,18,.16)';
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 10;
  ctx.fillStyle = '#fff';
  roundRect(ctx, qx, qy, qs, qs, 22);
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = 'rgba(40,32,18,.08)';
  ctx.lineWidth = 2;
  roundRect(ctx, qx, qy, qs, qs, 22);
  ctx.stroke();
  if (matrix && matrix.count > 0) drawQrMatrix(ctx, matrix, W / 2 - 180, qy + 30, 360);

  // 提示与短链
  drawCentered(ctx, locked ? '扫码打开，输入密码才能看' : '扫码打开这封信',
    W / 2, 1342, 880, 28, paper.mid, { letter: 2 });
  const pretty = url.replace(/^https?:\/\//i, '');
  if (pretty) drawCentered(ctx, pretty, W / 2, 1382, 940, 22, paper.mid, { letter: 0, minSize: 14, alpha: .62 });

  return canvas;
}
