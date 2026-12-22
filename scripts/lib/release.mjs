const versionPart = '(?:0|[1-9][0-9]*)';
const versionSource = [versionPart, versionPart, versionPart].join('\\.');
const versionPattern = new RegExp(`^${versionSource}$`);
const tagPattern = new RegExp(`^([a-z0-9]+(?:-[a-z0-9]+)*)-v(${versionSource})$`);
const bumps = ['major', 'minor', 'patch'];

export const formatTag = (name, version) => `${name}-v${version}`;

export const parseTag = (tag) => {
  const match = tagPattern.exec(tag ?? '');
  if (!match) throw new Error('请使用 <扩展名>-v<版本> 标签，例如 symbolgo-v1.0.2。');
  return { name: match[1], version: match[2] };
};

const compareVersions = (left, right) => {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
};

/** `bump` 可以是 major、minor、patch，也可以直接给出更高的版本号。 */
export const nextVersion = (current, bump) => {
  const level = bumps.indexOf(bump);
  if (level >= 0) {
    return current
      .split('.')
      .map((part, index) => (index < level ? part : index === level ? Number(part) + 1 : 0))
      .join('.');
  }
  if (!versionPattern.test(bump)) {
    throw new Error(`版本参数应为 major、minor、patch 或 x.y.z，收到：${bump}`);
  }
  if (compareVersions(bump, current) <= 0) {
    throw new Error(`新版本 ${bump} 必须高于当前版本 ${current}。`);
  }
  return bump;
};

/** 按 Conventional Commits 推断升级幅度，只作为交互时的默认值。 */
export const suggestBump = (messages) => {
  const headers = messages.map((message) => message.split('\n', 1)[0]);
  const breaking =
    headers.some((header) => /^\w+(?:\([^)]*\))?!:/.test(header)) ||
    messages.some((message) => /^BREAKING[ -]CHANGE:/m.test(message));
  if (breaking) return 'major';
  return headers.some((header) => /^feat(?:\([^)]*\))?:/.test(header)) ? 'minor' : 'patch';
};

/** 只替换版本号本身，保留清单原有的排版和换行。 */
export const replaceVersion = (manifestText, current, next) => {
  const pattern = new RegExp(`^(  "version": ")${current.replaceAll('.', '\\.')}(")`, 'm');
  if (!pattern.test(manifestText)) throw new Error('没有在 package.json 中找到当前版本号。');
  return manifestText.replace(pattern, `$1${next}$2`);
};
