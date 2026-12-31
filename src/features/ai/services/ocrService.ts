import { ai, PHARMAFLOW_GEMINI_MODEL } from '@features/ai/services/gemini';

export async function extractTextFromImage(file: File | string, options: { signal?: AbortSignal } = {}): Promise<string> {
  if (options.signal?.aborted) {
    const error = new Error('تم إلغاء عملية OCR.');
    error.name = 'AbortError';
    throw error;
  }
  const model = ai.getModel(PHARMAFLOW_GEMINI_MODEL, { throwOnError: true, signal: options.signal });
  if (!model) throw new Error("Failed to initialize Gemini model");

  let imageData: string;
  let mimeType: string;
  if (typeof file === 'string') {
    imageData = file.split(',')[1] || file;
    mimeType = file.match(/data:([^;]+);/)?.[1] || "image/jpeg";
  } else {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let index = 0; index < bytes.byteLength; index++) binary += String.fromCharCode(bytes[index] ?? 0);
    imageData = btoa(binary);
    mimeType = file.type || "application/octet-stream";
  }

  const result = await model.generateContent([
    "Extract all text from this pharmaceutical invoice image accurately. Maintain the structure where possible.",
    { inlineData: { data: imageData, mimeType } }
  ]);
  if (options.signal?.aborted) {
    const error = new Error('تم إلغاء عملية OCR.');
    error.name = 'AbortError';
    throw error;
  }
  const text = typeof result?.text === 'string' ? result.text : "";
  if (!text.trim()) throw new Error("Gemini OCR returned no extracted text.");
  return text;
}
