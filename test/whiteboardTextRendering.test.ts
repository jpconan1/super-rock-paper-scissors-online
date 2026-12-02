import { expect, test } from 'vitest';
import { drawText } from '../src/whiteboard/whiteboard';
import { createEmptyWhiteboard, type WhiteboardSnapshot } from '../src/whiteboard/protocol';

function canvas(height: number) {
  const painted: Array<{ text: string; y: number }> = [];
  const context = {
    clearRect() {}, save() {}, restore() {},
    measureText(text: string) { return { width: text.length * 10 }; },
    fillText(text: string, _x: number, y: number) { painted.push({ text, y }); },
  };
  return { painted, element: { width: 760, height, getContext: () => context } as unknown as HTMLCanvasElement };
}

test('renders stored messages that predate the separator field', () => {
  const board: WhiteboardSnapshot = {
    ...createEmptyWhiteboard(), top: 41_520, nextY: 57_248,
    operations: [
      { kind: 'text', id: 'old', sequence: 1, displayName: '', text: 'Old message', color: 'black', system: true, rowY: 41_528, rowSpan: 1 },
      { kind: 'text', id: 'new', sequence: 2, displayName: '', text: 'New message', color: 'black', system: true, rowY: 57_188, rowSpan: 1 },
    ],
  };
  const surface = canvas(15_728);
  drawText(surface.element, board);
  expect(surface.painted).toEqual([
    { text: 'Old message', y: 8 },
    { text: 'New message', y: 15_668 },
  ]);
});
