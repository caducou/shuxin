/* 轻量静态质量门禁：覆盖 Worker、public/js 与测试脚本。
   重点是正确性规则（未定义/未使用变量、空 catch、重复键、常量条件、危险写法），
   不引入排版类规则，避免大范围改写既有代码风格。 */
import js from '@eslint/js';

const sharedGlobals = {
  console: 'readonly', fetch: 'readonly', Request: 'readonly', Response: 'readonly', Headers: 'readonly',
  URL: 'readonly', URLSearchParams: 'readonly', FormData: 'readonly', Blob: 'readonly', File: 'readonly',
  TextEncoder: 'readonly', TextDecoder: 'readonly', AbortController: 'readonly', crypto: 'readonly',
  setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
  atob: 'readonly', btoa: 'readonly', structuredClone: 'readonly', queueMicrotask: 'readonly',
  performance: 'readonly', CompressionStream: 'readonly', DecompressionStream: 'readonly',
  ReadableStream: 'readonly', WritableStream: 'readonly', TransformStream: 'readonly',
};

const browserGlobals = {
  ...sharedGlobals,
  window: 'readonly', document: 'readonly', navigator: 'readonly', location: 'readonly', history: 'readonly',
  sessionStorage: 'readonly', localStorage: 'readonly', caches: 'readonly', matchMedia: 'readonly',
  getComputedStyle: 'readonly', requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly',
  requestIdleCallback: 'readonly', cancelIdleCallback: 'readonly', Image: 'readonly', Audio: 'readonly',
  FileReader: 'readonly', CustomEvent: 'readonly', Event: 'readonly', EventTarget: 'readonly', DOMMatrix: 'readonly',
  OffscreenCanvas: 'readonly', createImageBitmap: 'readonly', ResizeObserver: 'readonly',
  IntersectionObserver: 'readonly', MutationObserver: 'readonly', CSS: 'readonly', CSSStyleSheet: 'readonly',
  devicePixelRatio: 'readonly', innerWidth: 'readonly', innerHeight: 'readonly', screen: 'readonly',
  confirm: 'readonly', alert: 'readonly', prompt: 'readonly',
};

const nodeGlobals = {
  ...sharedGlobals,
  process: 'readonly', Buffer: 'readonly', __dirname: 'readonly', __filename: 'readonly',
  global: 'readonly', module: 'readonly', require: 'readonly', exports: 'readonly',
};

const correctness = {
  'no-unused-vars': ['error', {
    args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_',
    caughtErrors: 'all', caughtErrorsIgnorePattern: '^_', ignoreRestSiblings: true,
  }],
  // 空块必须写注释说明是有意忽略；空 catch 也不例外
  'no-empty': ['error', { allowEmptyCatch: false }],
  'no-constant-condition': ['error', { checkLoops: false }],
  'no-dupe-keys': 'error',
  'no-dupe-args': 'error',
  'no-dupe-class-members': 'error',
  'no-duplicate-case': 'error',
  'no-unreachable': 'error',
  'no-fallthrough': 'error',
  'no-self-assign': 'error',
  'no-self-compare': 'error',
  'no-unsafe-negation': 'error',
  'no-unsafe-optional-chaining': 'error',
  'use-isnan': 'error',
  'valid-typeof': 'error',
  'no-redeclare': 'error',
  'no-cond-assign': ['error', 'except-parens'],
  'no-unsafe-finally': 'error',
  'no-throw-literal': 'error',
  'require-atomic-updates': 'error',
  // 禁止字符串定时器、eval/Function 与 innerHTML 拼接赋值，降低错误事件名与 DOM 注入/竞态风险
  'no-eval': 'error',
  'no-implied-eval': 'error',
  'no-new-func': 'error',
  'no-restricted-syntax': ['error',
    { selector: "CallExpression[callee.name='setTimeout'][arguments.0.type='Literal']", message: 'setTimeout 不接受字符串参数' },
    { selector: "CallExpression[callee.name='setInterval'][arguments.0.type='Literal']", message: 'setInterval 不接受字符串参数' },
    { selector: "AssignmentExpression[left.property.name='innerHTML'][operator='+=']", message: 'innerHTML 拼接容易引入 XSS/覆盖竞态，改用 DOM API 或 textContent' },
  ],
};

/* 事件名校验：addEventListener/removeEventListener 的字面量事件名必须在常见 DOM/SW 事件集合内，
   捕获拼写错误（例如 'clicked'、'keyDown'）。 */
const ALLOWED_EVENTS = new Set([
  'abort', 'animationend', 'animationiteration', 'animationstart', 'appinstalled', 'beforeinstallprompt',
  'beforeinput', 'beforeunload', 'blur', 'canplay', 'canplaythrough', 'change', 'click', 'close', 'compositionend',
  'compositionstart', 'compositionupdate', 'contextmenu', 'copy', 'cut', 'dblclick', 'drag', 'dragend', 'dragenter',
  'dragleave', 'dragover', 'dragstart', 'drop', 'durationchange', 'emptied', 'ended', 'error', 'focus', 'focusin',
  'focusout', 'formdata', 'fullscreenchange', 'gotpointercapture', 'hashchange', 'input', 'invalid', 'keydown',
  'keypress', 'keyup', 'load', 'loadeddata', 'loadedmetadata', 'loadstart', 'lostpointercapture', 'message',
  'messageerror', 'mousedown', 'mouseenter', 'mouseleave', 'mousemove', 'mouseout', 'mouseover', 'mouseup',
  'offline', 'online', 'pagehide', 'pageshow', 'paste', 'pause', 'play', 'playing', 'pointercancel', 'pointerdown',
  'pointerenter', 'pointerleave', 'pointermove', 'pointerout', 'pointerover', 'pointerup', 'popstate', 'progress',
  'ratechange', 'rejectionhandled', 'reset', 'resize', 'scroll', 'scrollend', 'search', 'seeked', 'seeking',
  'select', 'selectionchange', 'slotchange', 'stalled', 'storage', 'submit', 'suspend', 'timeupdate', 'toggle',
  'touchcancel', 'touchend', 'touchmove', 'touchstart', 'transitioncancel', 'transitionend', 'transitionrun',
  'transitionstart', 'unhandledrejection', 'unload', 'visibilitychange', 'volumechange', 'waiting', 'wheel',
  'activate', 'fetch', 'install', 'statechange', 'updatefound', 'controllerchange', 'sync', 'push', 'notificationclick',
]);

const localPlugin = {
  rules: {
    'valid-event-name': {
      meta: {
        type: 'problem',
        docs: { description: '检查 addEventListener 的字面量事件名拼写' },
        schema: [],
        messages: { bad: "未知事件名 '{{name}}'，请检查拼写或使用标准 DOM / Service Worker 事件" },
      },
      create(context) {
        return {
          CallExpression(node) {
            const callee = node.callee;
            if (!callee || callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') return;
            if (callee.property.name !== 'addEventListener' && callee.property.name !== 'removeEventListener') return;
            const arg = node.arguments[0];
            if (!arg || arg.type !== 'Literal' || typeof arg.value !== 'string') return;
            if (!ALLOWED_EVENTS.has(arg.value)) {
              context.report({ node: arg, messageId: 'bad', data: { name: arg.value } });
            }
          },
        };
      },
    },
  },
};

export default [
  { ignores: ['node_modules/**', '.wrangler/**', 'tests/e2e/**/*-snapshots/**', 'public/private/**', 'public/js/vendor/**'] },
  js.configs.recommended,
  {
    files: ['worker/**/*.js', 'worker/**/*.mjs'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...nodeGlobals } },
    plugins: { local: localPlugin },
    rules: correctness,
  },
  {
    files: ['worker/index.js', 'public/js/app.js'],
    // 清洗零宽/控制字符的正则是有意匹配 Unicode 格式字符与控制字符
    rules: { 'no-control-regex': 'off', 'no-misleading-character-class': 'off' },
  },
  {
    files: ['public/js/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...browserGlobals } },
    plugins: { local: localPlugin },
    rules: correctness,
  },
  {
    // 传统脚本（IIFE）与 Service Worker 不是 ES Module
    files: ['public/js/boot.js', 'public/js/boot-legacy.js', 'public/js/manage.js', 'public/sw.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'script', globals: { ...browserGlobals, self: 'readonly' } },
    plugins: { local: localPlugin },
    rules: correctness,
  },
  {
    files: ['tests/e2e/**/*.mjs', 'playwright.config.mjs', 'eslint.config.mjs'],
    // E2E 用例里既有 Node 调用，也有 page.evaluate 内联的浏览器上下文代码
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...nodeGlobals, ...browserGlobals } },
    plugins: { local: localPlugin },
    rules: correctness,
  },
];
