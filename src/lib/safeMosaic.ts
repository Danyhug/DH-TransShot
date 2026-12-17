// 安全马赛克纯逻辑与 Canvas 合成模块。
//
// 所有色块颜色仅由预设色板和与原图无关的随机种子决定，不采样原图任何像素；
// 笔刷触及的网格单元按原图物理像素向外取整整格覆盖、完全不透明，并在最后一步合成，
// 确保后续标注或重复打码不会带回任何原始内容。

export interface MosaicPoint {
  x: number;
  y: number;
}

export interface MosaicStroke {
  points: MosaicPoint[];
  strokeWidth: number;
}

export interface SafeMosaicGrid {
  width: number;
  height: number;
  cellSize: number;
  columns: number;
  rows: number;
  seed: number;
}

export interface MosaicCellRect {
  column: number;
  row: number;
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
}

export type RgbColor = readonly [number, number, number];

// 预设中性灰度 + 柔和冷暖灰阶色板（纯不透明），保留马赛克网格观感，与原图像素完全无关。
export const SAFE_MOSAIC_PALETTE: readonly string[] = [
  "#3f444c",
  "#525862",
  "#686f7a",
  "#7e8692",
  "#959da8",
  "#adb4be",
  "#c4cad2",
  "#d8dde3",
];

export const SAFE_MOSAIC_PALETTE_RGB: readonly RgbColor[] = [
  [0x3f, 0x44, 0x4c],
  [0x52, 0x58, 0x62],
  [0x68, 0x6f, 0x7a],
  [0x7e, 0x86, 0x92],
  [0x95, 0x9d, 0xa8],
  [0xad, 0xb4, 0xbe],
  [0xc4, 0xca, 0xd2],
  [0xd8, 0xdd, 0xe3],
];

const MIN_MOSAIC_CELL_SIZE = 6;
const MOSAIC_CELL_RATIO_DIVISOR = 40;

export function computeSafeMosaicCellSize(imageWidth: number, imageHeight: number): number {
  if (
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0
  ) {
    throw new Error(`Invalid image dimensions for safe mosaic: ${imageWidth}x${imageHeight}`);
  }
  return Math.max(
    MIN_MOSAIC_CELL_SIZE,
    Math.round(Math.min(imageWidth, imageHeight) / MOSAIC_CELL_RATIO_DIVISOR),
  );
}

// 生成与原图内容完全无关的 32 位随机种子。
export function createSafeMosaicSeed(): number {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.getRandomValues === "function") {
    const buffer = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buffer);
    return buffer[0] >>> 0;
  }
  return (Math.floor(Math.random() * 0x100000000) ^ Date.now()) >>> 0;
}

export function createSafeMosaicGrid(
  imageWidth: number,
  imageHeight: number,
  seed: number = createSafeMosaicSeed(),
  cellSize?: number,
): SafeMosaicGrid {
  if (
    !Number.isInteger(imageWidth) ||
    !Number.isInteger(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0
  ) {
    throw new Error(`Safe mosaic requires positive integer dimensions, got ${imageWidth}x${imageHeight}`);
  }
  const resolvedCellSize = cellSize ?? computeSafeMosaicCellSize(imageWidth, imageHeight);
  if (!Number.isInteger(resolvedCellSize) || resolvedCellSize <= 0) {
    throw new Error(`Safe mosaic requires positive integer cellSize, got ${resolvedCellSize}`);
  }
  const normalizedSeed = seed >>> 0;
  const columns = Math.ceil(imageWidth / resolvedCellSize);
  const rows = Math.ceil(imageHeight / resolvedCellSize);
  return {
    width: imageWidth,
    height: imageHeight,
    cellSize: resolvedCellSize,
    columns,
    rows,
    seed: normalizedSeed,
  };
}

// Murmur3/fmix32 风格的确定性坐标哈希：只依赖 (seed, column, row)，
// 同一次编辑中无论绘制多少次、撤销重做多少次，每个格子的颜色都保持稳定，且与原图无关。
export function pickSafeMosaicPaletteIndex(seed: number, column: number, row: number): number {
  let hash = (seed >>> 0) ^ 0x9e3779b9;
  hash = Math.imul(hash ^ Math.imul(column | 0, 0x85ebca6b), 0xc2b2ae35);
  hash = Math.imul(hash ^ Math.imul(row | 0, 0x27d4eb2f), 0x165667b1);
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return (hash >>> 0) % SAFE_MOSAIC_PALETTE.length;
}

export function pickSafeMosaicColor(seed: number, column: number, row: number): string {
  return SAFE_MOSAIC_PALETTE[pickSafeMosaicPaletteIndex(seed, column, row)];
}

// 计算点 (pointX, pointY) 到线段 (segmentStartX, segmentStartY)-(segmentEndX, segmentEndY) 的距离平方。
function distanceSquaredPointToSegment(
  pointX: number,
  pointY: number,
  segmentStartX: number,
  segmentStartY: number,
  segmentEndX: number,
  segmentEndY: number,
): number {
  const deltaX = segmentEndX - segmentStartX;
  const deltaY = segmentEndY - segmentStartY;
  const lengthSquared = deltaX * deltaX + deltaY * deltaY;
  if (lengthSquared === 0) {
    const offsetX = pointX - segmentStartX;
    const offsetY = pointY - segmentStartY;
    return offsetX * offsetX + offsetY * offsetY;
  }
  let projectionRatio =
    ((pointX - segmentStartX) * deltaX + (pointY - segmentStartY) * deltaY) / lengthSquared;
  if (projectionRatio < 0) projectionRatio = 0;
  else if (projectionRatio > 1) projectionRatio = 1;
  const closestX = segmentStartX + projectionRatio * deltaX;
  const closestY = segmentStartY + projectionRatio * deltaY;
  const offsetX = pointX - closestX;
  const offsetY = pointY - closestY;
  return offsetX * offsetX + offsetY * offsetY;
}

// 判断点是否落入闭矩形内。
function isPointInsideRect(
  pointX: number,
  pointY: number,
  rectMinX: number,
  rectMinY: number,
  rectMaxX: number,
  rectMaxY: number,
): boolean {
  return (
    pointX >= rectMinX &&
    pointX <= rectMaxX &&
    pointY >= rectMinY &&
    pointY <= rectMaxY
  );
}

// 判断线段是否与轴对齐矩形相交（Liang-Barsky 裁剪算法）。
function segmentIntersectsRect(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  rectMinX: number,
  rectMinY: number,
  rectMaxX: number,
  rectMaxY: number,
): boolean {
  if (
    isPointInsideRect(startX, startY, rectMinX, rectMinY, rectMaxX, rectMaxY) ||
    isPointInsideRect(endX, endY, rectMinX, rectMinY, rectMaxX, rectMaxY)
  ) {
    return true;
  }

  const deltaX = endX - startX;
  const deltaY = endY - startY;
  let enterRatio = 0;
  let exitRatio = 1;

  const clipEdge = (direction: number, distance: number): boolean => {
    if (direction === 0) {
      return distance >= 0;
    }
    const ratio = distance / direction;
    if (direction < 0) {
      if (ratio > exitRatio) return false;
      if (ratio > enterRatio) enterRatio = ratio;
    } else {
      if (ratio < enterRatio) return false;
      if (ratio < exitRatio) exitRatio = ratio;
    }
    return true;
  };

  return (
    clipEdge(-deltaX, startX - rectMinX) &&
    clipEdge(deltaX, rectMaxX - startX) &&
    clipEdge(-deltaY, startY - rectMinY) &&
    clipEdge(deltaY, rectMaxY - startY) &&
    enterRatio <= exitRatio
  );
}

// 计算线段到轴对齐矩形的最短距离平方（若相交则为 0）。
function distanceSquaredSegmentToRect(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  rectMinX: number,
  rectMinY: number,
  rectMaxX: number,
  rectMaxY: number,
): number {
  if (segmentIntersectsRect(startX, startY, endX, endY, rectMinX, rectMinY, rectMaxX, rectMaxY)) {
    return 0;
  }

  // 两端点到矩形的距离平方
  const clampPointToRectDistSq = (px: number, py: number): number => {
    const clampedX = px < rectMinX ? rectMinX : px > rectMaxX ? rectMaxX : px;
    const clampedY = py < rectMinY ? rectMinY : py > rectMaxY ? rectMaxY : py;
    const dx = px - clampedX;
    const dy = py - clampedY;
    return dx * dx + dy * dy;
  };

  let minDistSq = Math.min(
    clampPointToRectDistSq(startX, startY),
    clampPointToRectDistSq(endX, endY),
  );

  // 矩形四个角到线段的距离平方
  const corners: readonly [number, number][] = [
    [rectMinX, rectMinY],
    [rectMaxX, rectMinY],
    [rectMinX, rectMaxY],
    [rectMaxX, rectMaxY],
  ];
  for (const [cornerX, cornerY] of corners) {
    const distSq = distanceSquaredPointToSegment(cornerX, cornerY, startX, startY, endX, endY);
    if (distSq < minDistSq) {
      minDistSq = distSq;
    }
  }

  return minDistSq;
}

// 判断圆形笔刷（或胶囊线段笔刷）是否触及网格单元 [cellX, cellX + cellW] x [cellY, cellY + cellH]。
// 采用向外取整后的整数物理像素外包框进行精确相交判断，保证任意擦边触及都会整格覆盖，
// 避免高 DPI / 小数缩放下边缘漏出半透明或残余笔画。
function markCoveredCellsForCapsule(
  grid: SafeMosaicGrid,
  coveredMask: Uint8Array,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  radius: number,
): void {
  // 向外扩半个像素容差，避免小数坐标贴边时因浮点舍入漏掉边缘像素所属的格子。
  const effectiveRadius = radius + 0.5;
  const radiusSquared = effectiveRadius * effectiveRadius;

  const paddedMinPixelX = Math.floor(Math.min(startX, endX) - effectiveRadius);
  const paddedMinPixelY = Math.floor(Math.min(startY, endY) - effectiveRadius);
  const paddedMaxPixelX = Math.ceil(Math.max(startX, endX) + effectiveRadius);
  const paddedMaxPixelY = Math.ceil(Math.max(startY, endY) + effectiveRadius);

  const minCol = Math.max(0, Math.floor(paddedMinPixelX / grid.cellSize));
  const maxCol = Math.min(grid.columns - 1, Math.floor(Math.max(0, paddedMaxPixelX - 1) / grid.cellSize));
  const minRow = Math.max(0, Math.floor(paddedMinPixelY / grid.cellSize));
  const maxRow = Math.min(grid.rows - 1, Math.floor(Math.max(0, paddedMaxPixelY - 1) / grid.cellSize));

  for (let row = minRow; row <= maxRow; row++) {
    const cellMinY = row * grid.cellSize;
    const cellMaxY = Math.min(grid.height, cellMinY + grid.cellSize);
    for (let col = minCol; col <= maxCol; col++) {
      const cellIndex = row * grid.columns + col;
      if (coveredMask[cellIndex] === 1) continue;

      const cellMinX = col * grid.cellSize;
      const cellMaxX = Math.min(grid.width, cellMinX + grid.cellSize);
      const distSq = distanceSquaredSegmentToRect(
        startX,
        startY,
        endX,
        endY,
        cellMinX,
        cellMinY,
        cellMaxX,
        cellMaxY,
      );
      if (distSq <= radiusSquared) {
        coveredMask[cellIndex] = 1;
      }
    }
  }
}

// 收集所有马赛克笔刷触及到的整格单元。
export function collectCoveredMosaicCells(
  grid: SafeMosaicGrid,
  strokes: readonly MosaicStroke[],
): MosaicCellRect[] {
  if (strokes.length === 0) return [];

  const coveredMask = new Uint8Array(grid.columns * grid.rows);

  for (const stroke of strokes) {
    if (!Number.isFinite(stroke.strokeWidth) || stroke.strokeWidth <= 0) {
      throw new Error(`Invalid mosaic strokeWidth: ${stroke.strokeWidth}`);
    }
    if (stroke.points.length === 0) continue;

    const radius = stroke.strokeWidth / 2;
    for (const point of stroke.points) {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        throw new Error(`Invalid mosaic stroke point: (${point.x}, ${point.y})`);
      }
    }

    if (stroke.points.length === 1) {
      const singlePoint = stroke.points[0];
      markCoveredCellsForCapsule(
        grid,
        coveredMask,
        singlePoint.x,
        singlePoint.y,
        singlePoint.x,
        singlePoint.y,
        radius,
      );
      continue;
    }

    for (let pointIndex = 1; pointIndex < stroke.points.length; pointIndex++) {
      const previousPoint = stroke.points[pointIndex - 1];
      const currentPoint = stroke.points[pointIndex];
      markCoveredCellsForCapsule(
        grid,
        coveredMask,
        previousPoint.x,
        previousPoint.y,
        currentPoint.x,
        currentPoint.y,
        radius,
      );
    }
  }

  const coveredCells: MosaicCellRect[] = [];
  for (let row = 0; row < grid.rows; row++) {
    const cellY = row * grid.cellSize;
    const cellHeight = Math.min(grid.height - cellY, grid.cellSize);
    for (let col = 0; col < grid.columns; col++) {
      if (coveredMask[row * grid.columns + col] !== 1) continue;
      const cellX = col * grid.cellSize;
      const cellWidth = Math.min(grid.width - cellX, grid.cellSize);
      coveredCells.push({
        column: col,
        row,
        x: cellX,
        y: cellY,
        width: cellWidth,
        height: cellHeight,
        color: pickSafeMosaicColor(grid.seed, col, row),
      });
    }
  }

  return coveredCells;
}

// 将安全马赛克格子直接以完全不透明整数矩形合成到目标 Canvas 上。
// 调用方应在所有其他标注绘制完成后最后调用本函数；若状态不合法则抛错阻止导出。
export function applySafeMosaicToCanvas(
  ctx: CanvasRenderingContext2D,
  grid: SafeMosaicGrid,
  strokes: readonly MosaicStroke[],
): number {
  if (ctx.canvas.width !== grid.width || ctx.canvas.height !== grid.height) {
    throw new Error(
      `Safe mosaic canvas dimension mismatch: canvas=${ctx.canvas.width}x${ctx.canvas.height}, grid=${grid.width}x${grid.height}`,
    );
  }

  const coveredCells = collectCoveredMosaicCells(grid, strokes);
  if (coveredCells.length === 0) return 0;

  ctx.save();
  try {
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = false;

    for (const cell of coveredCells) {
      ctx.fillStyle = cell.color;
      ctx.fillRect(cell.x, cell.y, cell.width, cell.height);
    }
  } finally {
    ctx.restore();
  }

  return coveredCells.length;
}
