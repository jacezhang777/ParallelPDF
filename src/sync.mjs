export const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));

// Coordinates are fractions of document page count, independent of zoom and pixel height.
export function mapPosition(position, anchors = [], reverse = false) {
  const x = reverse ? 'right' : 'left';
  const y = reverse ? 'left' : 'right';
  const points = [{ [x]: 0, [y]: 0 }, ...anchors, { [x]: 1, [y]: 1 }];
  const p = clamp(position);
  for (let i = 1; i < points.length; i++) {
    if (p <= points[i][x]) {
      const a = points[i - 1], b = points[i];
      const span = b[x] - a[x];
      return clamp(span > 0 ? a[y] + (p - a[x]) / span * (b[y] - a[y]) : b[y]);
    }
  }
  return 1;
}

export function addAnchor(anchors, left, right) {
  if (![left, right].every(value => Number.isFinite(value) && value > 0.00001 && value < 0.99999)) {
    throw new Error('请先将两侧滚动到正文对应位置，再添加校准点。');
  }
  const next = [...anchors.filter(a => Math.abs(a.left - left) > 0.00001), { left, right }].sort((a, b) => a.left - b.left);
  if (next.some((a, i) => i > 0 && a.right <= next[i - 1].right + 0.00001)) {
    throw new Error('校准点的前后顺序冲突，请删除冲突点后重试。');
  }
  return next;
}

export function validAnchors(value) {
  if (!Array.isArray(value)) return [];
  let result = [];
  try { for (const point of value.slice(0, 200)) result = addAnchor(result, point.left, point.right); }
  catch { return []; }
  return result;
}
