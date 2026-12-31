/** Local-only, browser-guarded image enhancement. Original input is the fail-safe fallback. */
export async function prepareImageForOCR<T extends File | string>(input: T): Promise<T | File> {
  try {
    if (typeof input === 'string' || typeof document === 'undefined' ||
        typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return input;
    const bitmap = await createImageBitmap(input);
    try {
      const scale = Math.min(1, 1900 / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale)), height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(width, height), context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return input;
      context.drawImage(bitmap, 0, 0, width, height);
      const image = context.getImageData(0, 0, width, height), data = image.data;
      const gray = new Uint8Array(width * height), integral = new Float64Array((width + 1) * (height + 1));
      for (let y = 0; y < height; y++) {
        let rowSum = 0;
        for (let x = 0; x < width; x++) {
          const offset = (y * width + x) * 4;
          const luminance = Math.round(0.299 * data[offset]! + 0.587 * data[offset + 1]! + 0.114 * data[offset + 2]!);
          const contrasted = Math.max(0, Math.min(255, Math.round((luminance - 128) * 1.12 + 128)));
          gray[y * width + x] = contrasted; rowSum += contrasted;
          integral[(y + 1) * (width + 1) + x + 1] = integral[y * (width + 1) + x + 1]! + rowSum;
        }
      }
      const radius = Math.max(7, Math.round(Math.min(width, height) * 0.012));
      for (let y = 0; y < height; y++) {
        const y0 = Math.max(0, y - radius), y1 = Math.min(height - 1, y + radius);
        for (let x = 0; x < width; x++) {
          const x0 = Math.max(0, x - radius), x1 = Math.min(width - 1, x + radius), stride = width + 1;
          const sum = integral[(y1 + 1) * stride + x1 + 1]! - integral[y0 * stride + x1 + 1]! -
            integral[(y1 + 1) * stride + x0]! + integral[y0 * stride + x0]!;
          const mean = sum / ((x1 - x0 + 1) * (y1 - y0 + 1));
          const output = gray[y * width + x]! < mean - 9 ? 0 : 255, offset = (y * width + x) * 4;
          data[offset] = output; data[offset + 1] = output; data[offset + 2] = output; data[offset + 3] = 255;
        }
      }
      context.putImageData(image, 0, 0);
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      if (!blob.size) return input;
      return new File([blob], input.name.replace(/\.[^.]+$/, '') + '-ocr.png', { type: 'image/png', lastModified: Date.now() });
    } finally { bitmap.close(); }
  } catch { return input; }
}
