import { KeyMapping, LocaleEntry } from './types';

/**
 * 用 key 映射表把语言文件的译文转换到代码使用的 key 上。
 *
 * 语言文件和映射表会分别变化，各自保存最近一次的解析结果，任一方更新后重新连接即可，不需要重读另一方。
 */
export class KeyMapSource {
  private mappings: readonly KeyMapping[] = [];
  /** 语言文件 uri → 该文件的条目（key 是语言文件中的原始 key） */
  private readonly translations = new Map<string, readonly LocaleEntry[]>();

  getMappings(): readonly KeyMapping[] {
    return this.mappings;
  }

  setMappings(mappings: readonly KeyMapping[]): void {
    this.mappings = mappings;
  }

  setTranslations(uri: string, entries: readonly LocaleEntry[]): void {
    this.translations.set(uri, entries);
  }

  removeTranslations(uri: string): void {
    this.translations.delete(uri);
  }

  clear(): void {
    this.mappings = [];
    this.translations.clear();
  }

  /**
   * 连接结果：key 是代码中的 key，译文来自语言文件，位置指向映射表，
   * 因为开发者要改的是映射关系，语言文件通常由工具下载，不手工编辑。
   */
  join(): LocaleEntry[] {
    const bySourceKey = new Map<string, Map<string, LocaleEntry>>();
    for (const entries of this.translations.values()) {
      for (const entry of entries) {
        let perLocale = bySourceKey.get(entry.key);
        if (!perLocale) {
          perLocale = new Map();
          bySourceKey.set(entry.key, perLocale);
        }
        // 同语种重复时后者覆盖，与 I18nIndex 一致
        perLocale.set(entry.locale, entry);
      }
    }
    return this.mappings.flatMap(({ key, sourceKey, uri, range }) =>
      [...(bySourceKey.get(sourceKey)?.values() ?? [])].map(({ locale, value }) => ({
        key,
        locale,
        value,
        uri,
        range,
      })),
    );
  }
}
