/** Normalizes Windows separators so image paths look the same on every host. */
function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/');
}

/** Maps raw image paths to the attachment shape carried by NormalizedMessage.images. */
export function toImageAttachments(imagePaths: string[]): Array<{ path: string }> {
  return imagePaths.map((imagePath) => ({ path: toPosixPath(imagePath) }));
}
