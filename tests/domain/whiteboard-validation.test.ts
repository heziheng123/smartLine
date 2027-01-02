import assert from 'node:assert/strict';
import test from 'node:test';
import { explainBoardInvalid, explainImageInvalid, imageIsValid, imageKeyIsValid, parseBoard } from '../../src/whiteboard/model.ts';

const key = 'a'.repeat(64);

function board(overrides: Record<string, unknown> = {}) {
  return {
    id: 'board-12345678',
    title: '白板 1',
    updatedAt: 1_700_000_000_000,
    elements: [{ id: 'el-1', type: 'rectangle' }],
    settings: { viewBackgroundColor: '#ffffff' },
    files: { 'el-1': key },
    ...overrides,
  };
}

const element = { id: 'el-1', type: 'rectangle' };

test('a well-formed cloud board passes validation and normalises management', () => {
  const input = board({ management: { pinned: true, trashedAt: 123, template: undefined, unknown: 'drop' } });
  assert.equal(explainBoardInvalid(input, imageKeyIsValid), null);
  const parsed = parseBoard(input, imageKeyIsValid);
  assert.deepEqual(parsed?.management, { pinned: true, trashedAt: 123 });
});

test('board validation explains each rule that rejects a document', () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [board({ id: 'bad id!' }), /白板 id 不合法/],
    [board({ title: 'x'.repeat(121) }), /标题超过 120 字（当前 121 字）/],
    [board({ updatedAt: Number.NaN }), /updatedAt 无效/],
    [board({ elements: 'none' }), /elements\/settings\/files/],
    [board({ elements: [element, element] }), /元素 id 重复：el-1/],
    [board({ elements: [{ id: 'bad id', type: 'rectangle' }] }), /第 1 个元素 id 不合法/],
    [board({ elements: [{ id: 'el-1' }] }), /缺少 type/],
    [board({ elements: [{ id: 'el-1', type: 'image', fileId: 'bad id' }] }), /fileId 不合法/],
    [board({ files: { 'bad key': key } }), /文件键不合法/],
    [board({ files: { 'el-1': 'not-a-hash' } }), /文件 el-1 内容不合法/],
    [board({ management: { pinned: false } }), /management 字段不合法/],
    [board({ management: { trashedAt: 0 } }), /management 字段不合法/],
    [board({ management: { conflictAt: Number.NaN } }), /management 字段不合法/],
  ];
  for (const [input, expected] of cases) {
    const reason = explainBoardInvalid(input, imageKeyIsValid);
    assert.match(reason ?? '', expected, JSON.stringify(input).slice(0, 80));
    assert.equal(parseBoard(input, imageKeyIsValid), null);
  }
});

test('image validation names the rejected field', () => {
  const base = { id: 'file-1', mimeType: 'image/png', created: 1, dataURL: 'data:image/png;base64,AAAA' };
  assert.equal(explainImageInvalid(base), null);
  assert.equal(imageIsValid(base), true);
  assert.match(explainImageInvalid({ ...base, mimeType: 'image/heic', dataURL: 'data:image/heic;base64,AAAA' }) ?? '', /不支持的图片类型：image\/heic/);
  assert.match(explainImageInvalid({ ...base, dataURL: 'data:image/jpeg;base64,AAAA' }) ?? '', /前缀与类型 image\/png 不一致/);
  assert.match(explainImageInvalid({ ...base, dataURL: 'data:image/png;base64,AA AA' }) ?? '', /不是合法 base64/);
  assert.match(explainImageInvalid({ ...base, created: Number.NaN }) ?? '', /created 无效/);
  assert.match(explainImageInvalid({ ...base, id: 'bad id' }) ?? '', /图片 id 不合法/);
  assert.equal(imageIsValid(null), false);
});
