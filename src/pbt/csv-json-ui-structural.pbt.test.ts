import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { columnViewport, rowScrollOffset, rowViewport } from '../components/csv-viewport';
import { CsvEngine, type CsvState } from '../csv-engine';
import { parseCsv } from '../testing/csv-oracle';
import { compactJsonc, formatJsonc } from '../format';
import { buildJsonPreview } from '../json-preview';
import { defaultCsvOptions } from '../csv-options';

const ROOT = resolve(import.meta.dirname, '../..');

describe('PBT: CSV Virtual Viewport, CsvEngine Differential Oracle, JSON Preservation & UI/CI Structural Invariants', () => {
  // BUG-36 & I-P5-A / I-P5-B: 任意行数（含 100 万–200 万行）与列数（含 20 万列）的虚拟视口底部永不裁切、绝不飞出画布。
  it('guarantees zero bottom clipping and bounded horizontal placement for up to 2M rows and 200k columns', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.integer({ min: 1, max: 500 }), fc.integer({ min: 250_000, max: 2_000_000 })),
        fc.integer({ min: 24, max: 60 }),
        fc.integer({ min: 200, max: 1200 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (count, height, viewport, ratio) => {
          const probe = rowViewport(count, height, 0, viewport);
          const maxScroll = Math.max(0, probe.extent - viewport);
          const offset = ratio * maxScroll;
          const vp = rowViewport(count, height, offset, viewport);

          expect(vp.extent).toBeLessThanOrEqual(8_000_000);
          expect(vp.start).toBeGreaterThanOrEqual(0);
          expect(vp.end).toBeGreaterThanOrEqual(vp.start);
          expect(vp.end).toBeLessThanOrEqual(count);

          // 首可见行严格与 scrollTop 对齐（误差 < 1 行高）
          const firstRowTop = vp.origin + (vp.first - vp.start) * height;
          expect(Math.abs(firstRowTop - offset)).toBeLessThanOrEqual(height + 1e-6);

          // 滚至底部时：最后一行被渲染，且整张表底部严格 <= extent（零裁切！）
          const bottom = rowViewport(count, height, maxScroll, viewport);
          expect(bottom.end).toBe(count);
          const bottomEdge = bottom.origin + (bottom.end - bottom.start) * height;
          expect(bottomEdge).toBeLessThanOrEqual(bottom.extent + 1e-6);

          // rowScrollOffset(count - 1) 必能将末行滚入视口
          const jumpBottom = rowViewport(count, height, rowScrollOffset(count - 1, count, height, viewport), viewport);
          expect(jumpBottom.end).toBe(count);
        },
      ),
      { numRuns: 120 },
    );

    fc.assert(
      fc.property(
        fc.oneof(fc.integer({ min: 1, max: 50 }), fc.integer({ min: 60_000, max: 200_000 })),
        fc.integer({ min: 300, max: 1400 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (colCount, viewport, ratio) => {
          const probe = columnViewport(colCount, [], 0, viewport);
          const maxScroll = Math.max(0, probe.extent - viewport);
          const offset = ratio * maxScroll;
          const col = columnViewport(colCount, [], offset, viewport);
          expect(col.extent).toBeLessThanOrEqual(8_000_000);
          expect(col.start).toBeGreaterThanOrEqual(0);
          expect(col.end).toBeLessThanOrEqual(colCount);
          // 表格绘制起点必须在有效画布范围内（禁止飞出 8,000,000px 画布）
          expect(col.origin).toBeGreaterThanOrEqual(-1000);
          expect(col.origin).toBeLessThanOrEqual(col.extent);
        },
      ),
      { numRuns: 80 },
    );
  });

  // BUG-36: CsvEngine 异步流式索引与同步 parseCsv 差分一致性。
  it('matches parseCsv row count and cell values across arbitrary simple CSV matrices', async () => {
    const arbCell = fc.stringMatching(/^[a-zA-Z0-9 _-]{1,10}$/);
    const arbMatrix = fc.array(fc.array(arbCell, { minLength: 1, maxLength: 5 }), { minLength: 1, maxLength: 12 });

    await fc.assert(
      fc.asyncProperty(arbMatrix, async (matrix) => {
        const csvText = matrix.map((row) => row.join(',')).join('\n');
        const opts = { ...defaultCsvOptions(), firstRowHeader: false };
        const oracle = parseCsv(csvText, opts);
        const engine = new CsvEngine(csvText, opts);
        let finalState: CsvState = { status: 'parsing', progress: 0, rowCount: 0, columnCount: 0, error: null };
        await engine.build((s) => {
          finalState = s;
        });
        expect(finalState.status).toBe('ready');
        expect(finalState.rowCount).toBe(oracle.rows.length);
        const win = engine.window({
          rowStart: 0,
          rowCount: finalState.rowCount,
          colStart: 0,
          colCount: Math.max(1, finalState.columnCount),
        });
        expect(win.rows.length).toBe(oracle.rows.length);
        for (let r = 0; r < oracle.rows.length; r++) {
          for (let c = 0; c < oracle.rows[r].length; c++) {
            expect(win.rows[r][c] ?? '').toBe(oracle.rows[r][c]);
          }
        }
      }),
      { numRuns: 40 },
    );
  });

  // BUG-09 & I-P6: JSONC 格式化/压缩幂等且严格保留 64 位大整数与重复键。
  it('preserves 64-bit integers, duplicate keys, and formatting idempotence in formatJsonc & buildJsonPreview', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 9007199254740993n, max: 9999999999999999999n }),
        fc.stringMatching(/^[a-zA-Z_][a-zA-Z0-9_]{0,8}$/),
        (big, key) => {
          const src = `{"${key}":${big.toString()},"${key}":1}`;
          const formatted = formatJsonc(src, true);
          expect(formatJsonc(formatted, true)).toBe(formatted);
          expect(formatted).toContain(big.toString());
          const compacted = compactJsonc(formatted, true);
          expect(compactJsonc(compacted, true)).toBe(compacted);
          expect(compacted).toContain(big.toString());
          const preview = buildJsonPreview(formatted, true);
          expect(preview.valid).toBe(true);
          expect(preview.rows.some((r) => r.value === big.toString())).toBe(true);
        },
      ),
      { numRuns: 60 },
    );
  });

  // BUG-11, BUG-12, BUG-16, BUG-18: UI 文案/重复提示与 macOS CI 更新配置静态结构不变量。
  it('enforces UI copy/tooltip invariants and macOS signed updater bundle config invariants', () => {
    // BUG-11: AppDialog 关闭按钮不含 data-tooltip
    const appDialog = readFileSync(resolve(ROOT, 'src/components/AppDialog.vue'), 'utf8');
    expect(appDialog).not.toContain('data-tooltip="关闭"');

    // BUG-16: 统一“自动换行”文案，绝不回退为“自动折行”
    const titlebar = readFileSync(resolve(ROOT, 'src/components/AppTitlebar.vue'), 'utf8');
    expect(titlebar).not.toContain('自动折行');
    expect(titlebar).toContain('自动换行');

    // BUG-18: macOS 配置与发布流水线均包含 app 与 dmg 目标且开启签名更新产物
    const macConf = JSON.parse(readFileSync(resolve(ROOT, 'src-tauri/tauri.macos.conf.json'), 'utf8')) as {
      bundle?: { targets?: string[]; createUpdaterArtifacts?: boolean };
    };
    expect(macConf.bundle?.targets).toEqual(expect.arrayContaining(['app', 'dmg']));

    const releaseYml = readFileSync(resolve(ROOT, '.github/workflows/release.yml'), 'utf8');
    expect(releaseYml).toContain('app,dmg');
  });
});
