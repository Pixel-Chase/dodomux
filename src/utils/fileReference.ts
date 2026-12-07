/** Keep a path with whitespace or quotes together in the editable reference. */
export function insertFileReference(text: string, start: number, end: number, path: string) {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const reference = '@' + (/[\s"\\]/u.test(path) ? JSON.stringify(path) : path);
  const prefix = before && !/\s$/u.test(before) ? ' ' : '';
  const suffix = after && !/^[\s\p{P}]/u.test(after) ? ' ' : '';
  const inserted = before + prefix + reference;
  return { text: inserted + suffix + after, caret: inserted.length };
}
