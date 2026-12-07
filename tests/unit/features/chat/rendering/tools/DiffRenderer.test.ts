
import type { DiffLine } from '@/core/types/diff';
import { splitIntoHunks } from '@/features/chat/rendering/tools/DiffRenderer';

describe('DiffRenderer', () => {
  describe('splitIntoHunks', () => {
    it('splits separated insert/delete hunks with linear line visits', () => {
      let visits = 0;
      const lines: DiffLine[] = Array.from({ length: 1000 }, (_, index) => ({
        text: `${index}`,
        get type() {
          visits++;
          return index % 40 === 10 ? 'insert' : index % 40 === 30 ? 'delete' : 'equal';
        },
      }));
      const hunks = splitIntoHunks(lines);
      expect(hunks).toHaveLength(50);
      expect(hunks.map(hunk => hunk.lines.map(line => line.text)))
        .toEqual(Array.from({ length: 50 }, (_, index) => (
          Array.from({ length: 7 }, (_, offset) => `${7 + 20 * index + offset}`)
        )));
      expect(visits).toBeLessThanOrEqual(5 * lines.length);
    });

    it('should return empty array for no changes', () => {
      const diffLines: DiffLine[] = [
        { type: 'equal', text: 'line1'},
        { type: 'equal', text: 'line2'},
      ];
      const hunks = splitIntoHunks(diffLines);
      expect(hunks).toEqual([]);
    });

    it('should return empty array for empty diff', () => {
      const hunks = splitIntoHunks([]);
      expect(hunks).toEqual([]);
    });

    it('should create single hunk for adjacent changes', () => {
      const diffLines: DiffLine[] = [
        { type: 'equal', text: 'line1'},
        { type: 'delete', text: 'old'},
        { type: 'insert', text: 'new'},
        { type: 'equal', text: 'line2'},
      ];
      const hunks = splitIntoHunks(diffLines, 3);

      expect(hunks).toHaveLength(1);
      expect(hunks[0].lines).toHaveLength(4);
    });

    it('should include context lines around changes', () => {
      const lines: DiffLine[] = [];
      // 10 equal lines, then 1 change, then 10 equal lines
      for (let i = 1; i <= 10; i++) {
        lines.push({ type: 'equal', text: `line${i}`});
      }
      lines.push({ type: 'insert', text: 'inserted'});
      for (let i = 11; i <= 20; i++) {
        lines.push({ type: 'equal', text: `line${i}`});
      }

      const hunks = splitIntoHunks(lines, 3);

      expect(hunks).toHaveLength(1);
      // Should include 3 context lines before, 1 change, 3 context lines after = 7 lines
      expect(hunks[0].lines.length).toBe(7);
    });

    it('should create multiple hunks for distant changes', () => {
      const lines: DiffLine[] = [];
      // 10 equal lines
      for (let i = 1; i <= 10; i++) {
        lines.push({ type: 'equal', text: `line${i}`});
      }
      // 1 change
      lines.push({ type: 'insert', text: 'change1'});
      // 20 equal lines (more than 2*context, so hunks will be separate)
      for (let i = 11; i <= 30; i++) {
        lines.push({ type: 'equal', text: `line${i}`});
      }
      // Another change
      lines.push({ type: 'insert', text: 'change2'});
      // 10 more equal lines
      for (let i = 31; i <= 40; i++) {
        lines.push({ type: 'equal', text: `line${i}`});
      }

      const hunks = splitIntoHunks(lines, 3);

      expect(hunks).toHaveLength(2);
    });

    it('should merge overlapping context regions into single hunk', () => {
      const lines: DiffLine[] = [];
      // 3 equal lines
      for (let i = 1; i <= 3; i++) {
        lines.push({ type: 'equal', text: `line${i}`});
      }
      // Change 1
      lines.push({ type: 'insert', text: 'change1'});
      // 4 equal lines (less than 2*3=6, so contexts overlap)
      for (let i = 4; i <= 7; i++) {
        lines.push({ type: 'equal', text: `line${i}`});
      }
      // Change 2
      lines.push({ type: 'insert', text: 'change2'});
      // 3 equal lines
      for (let i = 8; i <= 10; i++) {
        lines.push({ type: 'equal', text: `line${i}`});
      }

      const hunks = splitIntoHunks(lines, 3);

      // Should merge into single hunk since context regions overlap
      expect(hunks).toHaveLength(1);
    });
  });


});
