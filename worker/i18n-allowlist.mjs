/* 见信如树 — i18n 键白名单
   worker/test.mjs 会扫描 public/js/i18n.js 的键与代码中的 t('...') 字面量：
   没有直接被字面量引用的键必须在这里登记原因，避免误删动态拼接或静态页镜像文案。
   新增未使用键而没有登记时，单测会失败。 */
export const I18N_DYNAMIC_PREFIXES = [
  'share.hint.exp.',   // t('share.hint.exp.' + state.expires)
  'share.summary.exp.', // t('share.summary.exp.' + state.expires)
];

export const I18N_ALLOWLIST = [
  // 静态 HTML 里直接写死中文，同时保留字典镜像，便于以后接入 data-i18n/切换语言
  'share.close_aria',
  'read.note',
  'roam.title',
  'roam.plant',
  'roam.hint',
  'roam.retry',
  'roam.report',
  'roam.reported',
  'roam.delete_own',
  'roam.continue',
];
