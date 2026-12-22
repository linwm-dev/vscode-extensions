const endpoint = 'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery';
const filterByExtensionName = 7;
const includeVersions = 1;

/** 返回市场当前公开的最新版本，扩展不存在时返回 undefined。 */
export const publishedVersion = async (id) => {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Accept: 'application/json;api-version=3.0-preview.1',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      filters: [{ criteria: [{ filterType: filterByExtensionName, value: id }] }],
      flags: includeVersions,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`市场查询返回 ${response.status}`);
  const { results } = await response.json();
  return results[0]?.extensions[0]?.versions[0]?.version;
};
