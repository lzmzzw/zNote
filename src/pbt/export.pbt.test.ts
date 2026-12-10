import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { exportMarkdown, parseExport, stripInvalidXmlChars } from '../export';

function wordPart(bytes: Uint8Array, name: string): string {
  const zip = Buffer.from(bytes);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let offset = zip.readUInt32LE(end + 16);
  for (let count = zip.readUInt16LE(end + 10); count > 0; count--) {
    const length = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    if (zip.subarray(offset + 46, offset + 46 + nameLength).toString() === name) {
      const local = zip.readUInt32LE(offset + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + length);
      return (zip.readUInt16LE(offset + 10) === 8 ? inflateRawSync(data) : data).toString();
    }
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  throw new Error(`Missing DOCX part: ${name}`);
}

describe('PBT: DOCX Export XML 1.0 Safety, Footnotes, Math & Link Sanitization', () => {
  // BUG-24, BUG-35, I-P7-A: 任意字符串经 stripInvalidXmlChars 后绝不含 XML 1.0 非法控制字符，且 parseExport 对任意输入永不崩溃。
  it('strips all XML 1.0 illegal control chars and never throws in parseExport on arbitrary strings', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 160 }), (s) => {
        const cleaned = stripInvalidXmlChars(s);
        // eslint-disable-next-line no-control-regex
        expect(cleaned).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/);
        expect(() => parseExport(s)).not.toThrow();
      }),
      { numRuns: 100 },
    );
  });

  // I-P7-A & I-P7-B 定向反例回归 + PBT：真实生成 DOCX ZIP 剥离控制字符、保留脚注与数学公式、安全过滤 .rels。
  it('exports valid XML-safe DOCX preserving footnotes, math, and task lists across random control-char payloads', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('\u0000', '\u0007', '\u000b', '\u000c', '\u001b'),
        fc.stringMatching(/^[a-zA-Z0-9\u4e00-\u9fff]{1,16}$/),
        async (ctrl, body) => {
          const md = `# Heading\n\nText ${ctrl}${body}[^1] and $a*b*c$\n\n- [x] Done\n- [ ] Todo\n\n[^1]: footnote-${body}\n\n[bad](javascript:alert(1))`;
          const bytes = await exportMarkdown(md, 'docx');
          const xml = wordPart(bytes, 'word/document.xml');
          // eslint-disable-next-line no-control-regex
          expect(xml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
          expect(xml).toContain(`footnote-${body}`);
          expect(xml).toContain('a*b*c');
          expect(xml).toContain('☑ ');
          const rels = wordPart(bytes, 'word/_rels/document.xml.rels');
          expect(rels).not.toContain('javascript:');
        },
      ),
      { numRuns: 12 },
    );
  });
});
