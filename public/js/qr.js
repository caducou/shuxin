/* 见信如树 — 分享二维码（纯本地生成，不向第三方发送链接）
   按需加载 MIT 许可的 qrcode-generator（public/js/vendor/qrcode.js，经典脚本全局 qrcode），
   自己拼 SVG：带 4 模块静区、可随主题色继承 currentColor。 */
const VENDOR_SRC = './js/vendor/qrcode.js?v=90';
let loader = null;

function loadQrLib() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  if (loader) return loader;
  loader = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = VENDOR_SRC;
    s.async = true;
    s.onload = () => {
      if (window.qrcode) resolve(window.qrcode);
      else { loader = null; reject(new Error('qr_lib_missing')); }
    };
    s.onerror = () => { loader = null; reject(new Error('qr_lib_load_failed')); };
    document.head.appendChild(s);
    setTimeout(() => {
      if (!window.qrcode) { loader = null; reject(new Error('qr_lib_timeout')); }
    }, 8000);
  });
  return loader;
}

/* 分享卡片用：返回二维码模块矩阵（不拼 SVG，由 Canvas 按整数模块尺寸绘制） */
export async function makeQrMatrix(text) {
  const lib = await loadQrLib();
  const qr = lib(0, 'M');
  qr.addData(String(text));
  qr.make();
  return { count: qr.getModuleCount(), isDark: (r, c) => qr.isDark(r, c) };
}

export async function makeQrSvg(text) {
  const lib = await loadQrLib();
  const qr = lib(0, 'M');
  qr.addData(String(text));
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 4;
  const total = count + quiet * 2;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 ' + total + ' ' + total);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', '分享二维码');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.classList.add('qr-svg');
  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('width', String(total));
  bg.setAttribute('height', String(total));
  bg.setAttribute('fill', '#fff');
  svg.appendChild(bg);
  let d = '';
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) d += 'M' + (c + quiet) + ' ' + (r + quiet) + 'h1v1h-1z';
    }
  }
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#1f2226');
  svg.appendChild(path);
  return svg;
}
