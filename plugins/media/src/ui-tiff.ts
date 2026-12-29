import { decode } from 'tiff';
import { uiText } from '@rho-workspace/plugin-contracts/ui-language';

// Only the first page becomes a display bitmap. Its pixel coordinates and
// source version still refer to the captured TIFF, never to the derived PNG.
const maxPixels = 25_000_000;
export async function tiffPreview(bytes: Uint8Array, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted();
  const limit = new Error(uiText("TIFF preview is limited to 25 megapixels and 32,767 pixels per side."));
  const unsupported = () => new Error(uiText("Cannot preview this TIFF. Use an 8- or 16-bit grayscale or RGB image with standard orientation."));
  try {
    const info = decode(bytes, { pages: [0], ignoreImageData: true })[0];
    if (!info) throw unsupported();
    const { width, height, samplesPerPixel: samples, bitsPerSample: bits, type } = info;
    if (![width, height].every(n => Number.isSafeInteger(n) && n > 0) || width * height > maxPixels || width > 32767 || height > 32767) {
      throw limit;
    }
    const colors = type === 2 ? 3 : 1;
    if (![0, 1, 2].includes(type) || ![8, 16].includes(bits) || (info.orientation ?? 1) !== 1 ||
        (info.get('PlanarConfiguration') ?? 1) !== 1 || samples !== colors + Number(info.alpha) ||
        info.sampleFormat !== 1 || info.tiled) throw unsupported();
    const data = decode(bytes, { pages: [0] })[0]?.data;
    if (!data || data.length !== width * height * samples) throw unsupported();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw unsupported();
    const pixels = ctx.createImageData(width, height);
    const divisor = bits === 16 ? 257 : 1;
    for (let i = 0, j = 0; i < data.length; i += samples, j += 4) {
      pixels.data[j] = data[i]! / divisor;
      pixels.data[j + 1] = data[i + (colors === 3 ? 1 : 0)]! / divisor;
      pixels.data[j + 2] = data[i + (colors === 3 ? 2 : 0)]! / divisor;
      pixels.data[j + 3] = samples === colors ? 255 : data[i + colors]! / divisor;
    }
    ctx.putImageData(pixels, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(unsupported())));
  } catch (error) {
    if (error === limit) throw error;
    throw unsupported();
  }
}
