/** 示例：t('common.confirm')，confirm: 'in_comment' */
export const MESSAGE_KEYS = {
  faq: {
    confirm: 'faq_confirm_text', // 与 common.confirm 同名，跳转位置不能混淆
  },
  common: {
    confirm: 'button_confirm_text', // 确认
    onlyChinese: 'only_chinese',
    untranslated: 'not_in_any_locale',
    commentOnly: 'waiting_for_translation', // 等待翻译
  },
} as const satisfies Record<string, Record<string, string>>;
