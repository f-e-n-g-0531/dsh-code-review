const reasons = new Map([
  ['filtered-resource', '资源后缀'],
  ['filtered-folder', '目录过滤'],
  ['not-selected', '未选择'],
  ['credential-path', '凭据路径'],
  ['other', '其他'],
]);

export function summarizeChangeInventory(inventory) {
  if (!Number.isSafeInteger(inventory?.total) || !Array.isArray(inventory.excluded)) return undefined;
  const counts = new Map();
  for (const entry of inventory.excluded) {
    const key = reasons.has(entry.reasonCode) ? entry.reasonCode : 'other';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return { total: inventory.total, excludedCount: inventory.excluded.length, exclusions: [...reasons.keys()]
    .filter(code => counts.has(code)).map(code => ({ code, count: counts.get(code) })) };
}

export function changeInventoryNotice(summary) {
  if (!Number.isSafeInteger(summary?.total) || !Number.isSafeInteger(summary.excludedCount) ||
      summary.excludedCount < 0 || summary.excludedCount > summary.total || !Array.isArray(summary.exclusions)) return '';
  const labels = summary.exclusions.filter(row => reasons.has(row?.code) && Number.isSafeInteger(row.count) && row.count > 0)
    .map(row => reasons.get(row.code) + ' ' + row.count);
  return 'Git 变更清单共 ' + summary.total + ' 项；其中 ' + summary.excludedCount + ' 项未纳入正文审核' +
    (labels.length ? '（' + labels.join('、') + '）' : '') + '。以下结论仅针对所选审核范围。';
}
