/* 见信如树 — 前端文案字典与轻量 i18n
   默认 zh-CN；所有动态文案通过 t(key, vars) 取词，便于统一维护与后续增加语言。
   - 只负责展示层文案；Worker 返回的英文错误码（rate_limited 等）保持不变，由前端映射。
   - 词典键使用点分命名：模块.语义；占位符用 {name}。 */

export const DEFAULT_LOCALE = 'zh-CN';

const DICT = {
  'zh-CN': {
    /* 通用 */
    'app.title': '见信如树',
    'common.ok': '好的',
    'common.retry': '重试',
    'common.cancel': '取消',
    'common.copied': '已复制',
    'common.copy': '复制链接',

    /* 网络状态 */
    'net.offline': '网络断开了；已打开的页面还能看，生成链接和打开信件会失败',
    'net.online': '网络恢复了',

    /* 人机验证 */
    'verify.title': '确认一下，是你本人在寄信',
    'verify.passed': '验证通过',
    'verify.loading': '正在加载验证…',
    'verify.error': '人机验证出了点问题，请点「重试」再试一次。',
    'verify.expired': '验证已过期，请点「重试」重新验证。',
    'verify.timeout': '验证超时了，请点「重试」重新验证。',
    'verify.boot_failed': '验证组件没能启动，请点「重试」再试一次。',
    'verify.load_failed': '验证组件没加载出来，检查网络后再点「重试」。',

    /* 分享选项说明与生成后摘要 */
    'share.hint.exp.1d': '链接保留 1 天，到期自动失效',
    'share.hint.exp.7d': '链接保留 7 天，到期自动失效',
    'share.hint.exp.30d': '链接保留 30 天后失效',
    'share.hint.views.0': '对方打开次数不限',
    'share.hint.views.1': '对方最多只能打开一次',
    'share.hint.views.n': '对方最多只能打开 {n} 次',
    'share.summary.exp.1d': '1 天后失效',
    'share.summary.exp.7d': '7 天后失效',
    'share.summary.exp.30d': '30 天后失效',
    'share.summary.views.0': '不限打开次数',
    'share.summary.views.1': '最多打开 1 次',
    'share.summary.views.n': '最多打开 {n} 次',
    'share.summary.fallback_views': '不支持限制打开次数',
    'share.summary.locked': '已加密码，需输入密码打开',
    'share.summary.unlocked': '无需密码',
    'share.summary.fallback': '长链接（内容写在链接里）',
    'share.length.near': '内容接近上限（约 {kb} KB / 400 KB）：建议换一张更小的照片或精简正文',
    'share.share_text_plain': '给你写了一封信，长在树上。',
    'share.share_text_photo': '给你写了一封带照片的信，长在树上，打开看看。',
    'share.share_text_locked': '给你写了一封上了锁的信，长在树上；打开后输入密码才能看。',
    'share.share_btn': '分享链接',
    'share.revoked_note': '已撤回，这个链接现在打不开了',
    'share.summary.revoked': '已撤回 · 链接已失效',
    'share.close_aria': '收起分享面板，看看树',
    'again.confirm': '再写一封会清空当前内容和草稿，确定吗？',
    'reply.note': '这是回一封：会新写一封信并生成新链接，不是站内对话，原信不会改变。',
    'reply.draft_kept': '已恢复未写完的草稿；收信人保留为「{name}」，要回复「{to}」请手动改一下。',
    'read.wait_slow': '网络有点慢，还在加载…',
    'read.wait_very_slow': '还在等回应，最多再等几秒…',

    /* 分享与生成链接 */
    'share.note.locked': '链接好了，密码记得另外发给他',
    'share.note.once': '链接好了；这封信只能被打开一次',
    'share.note.max': '链接好了；这封信最多能被打开 {n} 次',
    'share.note.ready': '链接好了，发给朋友吧',
    'share.note.fallback_once': '没能生成短链，先用长链接分享；这次没法限制打开次数',
    'share.note.fallback': '没能生成短链，先用长链接分享（内容都写在链接里）',
    'share.toast.fallback': '没能生成短链，已退回长链接；链接较长，发出后请确认完整',
    'share.linkmeta.fallback': '长链接共 {n} 个字符，容易被聊天软件截断，会留在聊天记录、浏览器历史和剪贴板里；这次的有效期、打开次数限制和撤回都不生效，可精简正文或换更小的照片缩短链接',
    'share.linkmeta.long': '链接共 {n} 个字符，较长，若被截断会导致打不开或有效期/撤回失效，请确认复制完整；也可精简正文或换更小的照片',
    'share.share_text': '给你写了一封信，长在树上。',
    'share.shared': '已经分享出去了',
    'share.shared_again': '再分享一次',
    'share.shared_note': '已经分享出去了。对方打开时，树会重新长一遍。',
    'share.share_cancel': '取消了分享。链接就在上面，也可以自己复制。',
    'share.copied_toast': '链接已复制，发给朋友吧',
    'share.copied': '已复制',
    'share.copied_long': '链接已复制。长链接较长，发出后请确认对方能完整打开。',
    'share.copied_note': '链接已复制。对方打开时，树会重新长一遍。',
    'share.copy_failed': '没复制成功，手动全选上面的链接吧',

    /* 生成链接状态与失败提示 */
    'gen.busy_encrypt': '正在加密…',
    'gen.busy_create': '正在生成…',
    'gen.retry': '重试生成',
    'gen.reverify': '重新验证',
    'gen.retry_config': '重试获取配置',
    'gen.fail.turnstile_config': '没取到人机验证配置，可能网络抖了一下；草稿还在，点「重试获取配置」再试。',
    'gen.fail.turnstile': '人机验证没通过或已经过期；草稿还在，点「重新验证」再生成。',
    'gen.fail.turnstile_unavailable': '人机验证服务暂时连不上；草稿还在，稍后点「重试生成」。',
    'gen.fail.no_crypto': '当前浏览器不支持本地加密，草稿还在；换新版浏览器后再点「重试生成」。',
    'gen.fail.rate_wait': '今天写得有点多，约 {wait} 秒后再试；草稿还在。',
    'gen.fail.rate': '今天写得有点多，过一会儿再试；草稿还在。',
    'gen.fail.too_large': '这封信太大了，换一张小一点的照片或精简正文后再生成；草稿还在。',
    'gen.fail.too_large_photo': '照片太大，换一张更小/更简单的照片后再生成；草稿还在。',
    'gen.fail.too_large_body': '内容太大，精简几句正文或换一张更小的照片后再生成；草稿还在。',
    'gen.fail.photo_rejected': '照片太大或格式不被接受，换一张更小/更简单的照片后再生成；草稿还在。',
    'gen.fail.bad_request': '这封信的参数有点问题；草稿还在，返回修改检查后再试。',
    'gen.fail.bad_request_code': '这封信的参数有点问题（{reason}）；草稿还在，返回修改检查后再试。',
    'gen.fail.server': '服务暂时不可用；草稿还在，稍后点「重试生成」。',
    'gen.fail.network': '网络没接通；草稿还在，检查网络后点「重试生成」。',
    'gen.fail.enc_rate_wait': '今天写得有点多，约 {wait} 秒后再试；草稿还在，点「重试生成」即可。',
    'gen.fail.enc_rate': '今天写得有点多，过一会儿再试；草稿还在，点「重试生成」即可。',
    'gen.fail.enc_too_large': '这封信太大了，换一张小一点的照片或精简正文后再生成；草稿还在。',
    'gen.fail.enc_photo_rejected': '照片太大或格式不被接受，换一张更小/更简单的照片后再生成；草稿还在。',
    'gen.fail.enc_bad_request': '这封信的参数有点问题；草稿还在，返回修改检查后再试。',
    'gen.fail.enc_bad_request_code': '这封信的参数有点问题（{reason}）；草稿还在，返回修改检查后再试。',
    'gen.fail.enc_server': '服务暂时不可用；草稿还在，稍后点「重试生成」。',
    'gen.fail.enc_network': '网络没接通；草稿还在，检查网络后点「重试生成」。',

    /* 照片编辑与读取反馈 */
    'photo.not_image': '请选择一张图片照片，换一张试试',
    'photo.too_big_file': '照片太大了（超过 12MB），先压缩一下或换一张小一点的',
    'photo.too_big_dims': '照片尺寸太大了（{w}×{h}），先缩小或裁切一下再试',
    'photo.no_dims': '这张照片读不到尺寸，可能已损坏，换一张试试',
    'photo.read_failed': '照片文件读取失败，请重新选择一次',
    'photo.decode_heic': '这张 HEIC/HEIF 照片当前浏览器解不开，换一张 JPG / PNG，或先转成 JPG 再试（以浏览器可解码为准）',
    'photo.decode_unsupported': '这张照片浏览器打不开（可能是当前浏览器不支持的格式），换一张 JPG / PNG 再试（以浏览器可解码为准）',
    'photo.decode_corrupt': '这张照片浏览器打不开，文件可能已损坏或下载不完整，换一张试试',
    'photo.done': '照片已经变成像素画了',
    'photo.clear': '已清除照片，回到默认封面',
    'photo.reset': '已恢复原图',

    /* 阅读端 */
    'read.loading': '树正在长出来，稍等一下…',
    'read.flip_hint': '点一下卡片，翻面查看这封信',
    'read.note': '“再长一次”不会重复计入打开次数；刷新页面后才会计数（打开次数为近似值）',

    /* 草稿 */
    'draft.photo_dropped': '照片太大，草稿只保存了文字；刷新后需要重新选照片',

    /* 其它 */
    'toast.copied': '已复制',
    'toast.copy_failed': '复制失败，请手动复制',

    /* 漫游空间（默认中文；英文词条见下方 en，显式切语言时生效） */
    'roam.title': '信的漫游空间',
    'roam.plant': '种下自己的树',
    'roam.hint': 'WASD / 方向键行走 · 拖拽转头 · 点一棵树，读它挂着的信',
    'roam.loading': '正在加载路上的信…',
    'roam.note.station': '路边挂的是站长的话',
    'roam.note.mixed': '路边有站长的话，也有路人种下的公开信',
    'roam.note.failed': '路人公开信没加载出来，路边先挂站长的话',
    'roam.retry': '公开信没加载出来，点这里重试',
    'roam.report': '举报这封信',
    'roam.reported': '已举报，站长会看',
    'roam.delete_own': '删掉我种的这棵树',
    'roam.prev': '上一封',
    'roam.next': '下一封',
    'roam.continue': '继续漫游',
    'roam.planted_hint': '你的树种好了，就在前面',
  },
  en: {
    'roam.title': 'The Roaming Letters',
    'roam.plant': 'Plant your own tree',
    'roam.hint': 'WASD / arrow keys to walk · drag to look · tap a tree to read its letter',
    'roam.loading': 'Loading letters along the road…',
    'roam.note.station': 'Letters from the site keeper hang by the road',
    'roam.note.mixed': 'Letters from the keeper and from passers-by hang by the road',
    'roam.note.failed': 'Public letters failed to load; showing the keeper’s letters for now',
    'roam.retry': 'Public letters failed to load — tap to retry',
    'roam.report': 'Report this letter',
    'roam.reported': 'Reported — the keeper will review it',
    'roam.delete_own': 'Remove the tree I planted',
    'roam.prev': 'Previous',
    'roam.next': 'Next',
    'roam.continue': 'Keep roaming',
    'roam.planted_hint': 'Your tree is planted, just ahead',
  },
};

let currentLocale = DEFAULT_LOCALE;
const extraLocales = {};

export function registerLocale(locale, messages) {
  if (typeof locale !== 'string' || !locale || !messages || typeof messages !== 'object') return;
  extraLocales[locale] = { ...(extraLocales[locale] || {}), ...messages };
}

export function availableLocales() {
  return [...Object.keys(DICT), ...Object.keys(extraLocales).filter(k => !DICT[k])];
}

export function setLocale(locale) {
  if (typeof locale !== 'string') return currentLocale;
  if (!DICT[locale] && !extraLocales[locale]) return currentLocale;
  currentLocale = locale;
  try { document.documentElement.lang = locale; } catch { /* ignore */ }
  return currentLocale;
}

export function getLocale() {
  return currentLocale;
}

export function t(key, vars) {
  const table = extraLocales[currentLocale] || DICT[currentLocale] || DICT[DEFAULT_LOCALE];
  let text = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : '';
  if (!text && DICT[DEFAULT_LOCALE] && Object.prototype.hasOwnProperty.call(DICT[DEFAULT_LOCALE], key)) {
    text = DICT[DEFAULT_LOCALE][key];
  }
  if (!text) text = key;
  if (vars && typeof vars === 'object') {
    text = text.replace(/\{(\w+)\}/g, (m, name) => (Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : m));
  }
  return text;
}

/* 把 data-i18n / data-i18n-placeholder / data-i18n-aria-label 应用到 DOM；
   静态 HTML 默认已是中文，此方法用于运行期切换语言或按属性统一取词。 */
export function applyI18n(root) {
  const scope = root || document;
  scope.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
  });
  scope.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key) el.setAttribute('placeholder', t(key));
  });
  scope.querySelectorAll('[data-i18n-aria-label]').forEach(el => {
    const key = el.getAttribute('data-i18n-aria-label');
    if (key) el.setAttribute('aria-label', t(key));
  });
}
