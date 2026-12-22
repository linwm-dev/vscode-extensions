/** 日常开发把变更写在这个小节里，发版时自动换成版本号。 */
export const unreleasedHeading = '未发布';

const headingPattern = /^##[ \t]+(?:\[([^\]\r\n]+)\]|([^\s]+))[^\r\n]*/gm;

/** 按出现顺序列出所有二级标题及其正文。同时接受 `## 1.0.0` 和 `## [1.0.0]`。 */
export const parseChangelog = (changelog) => {
  const headings = [...changelog.matchAll(headingPattern)];
  return headings.map((heading, index) => ({
    title: heading[1] ?? heading[2],
    start: heading.index,
    end: heading.index + heading[0].length,
    notes: changelog
      .slice(heading.index + heading[0].length, headings[index + 1]?.index)
      .trim()
      .replaceAll('\r\n', '\n'),
  }));
};

export const releaseNotes = (changelog, version) =>
  parseChangelog(changelog).find((section) => section.title === version)?.notes ?? '';

/** 把「未发布」小节改名为指定版本，其余内容不动。 */
export const promoteUnreleased = (changelog, version) => {
  const sections = parseChangelog(changelog);
  if (sections.some((section) => section.title === version)) {
    throw new Error(`CHANGELOG.md 中已经有 ${version} 小节。`);
  }
  const unreleased = sections.find((section) => section.title === unreleasedHeading);
  if (!unreleased?.notes) {
    throw new Error(`CHANGELOG.md 的「## ${unreleasedHeading}」小节不存在或没有内容。`);
  }
  return changelog.slice(0, unreleased.start) + `## ${version}` + changelog.slice(unreleased.end);
};
