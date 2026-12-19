/* 见信如树 — 通用 UI 小工具（toast / 动效重播 / 交错序号）
   从 app.js 拆出，保持行为不变。 */

const toastEl = document.getElementById('toast');

export function toast(msg, bad = false, ms = 2400) {
  clearTimeout(toast._t);
  clearTimeout(toast._out);
  toastEl.classList.toggle('bad', bad);
  toastEl.classList.remove('out');
  toastEl.hidden = false;
  toastEl.textContent = msg;
  toast._t = setTimeout(() => {
    toastEl.classList.add('out');
    toast._out = setTimeout(() => {
      toastEl.hidden = true;
      toastEl.classList.remove('out');
    }, 220);
  }, ms);
}

export function pop(el) {
  el.classList.remove('did');
  void el.offsetWidth;
  el.classList.add('did');
  setTimeout(() => el.classList.remove('did'), 520);
}

/* 分组交错：序号写到 --i，CSS 用 --stagger-step 算延迟；面板每次打开重播一次 */
export function setStagger(sel, root = document) {
  root.querySelectorAll(sel).forEach((el, i) => el.style.setProperty('--i', String(i)));
}

export function replay(el) {
  if (!el) return;
  el.classList.remove('enter');
  void el.offsetWidth;
  el.classList.add('enter');
}
