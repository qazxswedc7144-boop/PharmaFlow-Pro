/** Local-only, browser-guarded image enhancement. Original input is the fail-safe fallback. */
export async function prepareImageForOCR(input: File | string): Promise<File | string> {
  try {
    if (typeof input === 'string' || typeof document === 'undefined' ||
        typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return input;
    const bitmap = await createImageBitmap(input);
    try {
      const scale = Math.min(1, 1800 / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return input;

      context.drawImage(bitmap, 0, 0, width, height);
      const image = context.getImageData(0, 0, width, height);
      const data = image.data;
      for (let offset = 0; offset < data.length; offset += 4) {
        const luminance = 0.299 * data[offset]! + 0.587 * data[offset + 1]! + 0.114 * data[offset + 2]!;
        const contrasted = Math.max(0, Math.min(255, Math.round((luminance - 128) * 1.18 + 128)));
        data[offset] = contrasted;
        data[offset + 1] = contrasted;
        data[offset + 2] = contrasted;
        data[offset + 3] = 255;
      }
      context.putImageData(image, 0, 0);
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      if (!blob.size) return input;
      return new File([blob], input.name.replace(/\.[^.]+$/, '') + '-ocr.png', {
        type: 'image/png',
        lastModified: Date.now()
      });
    } finally {
      bitmap.close();
    }
  } catch {
    return input;
  }
}
