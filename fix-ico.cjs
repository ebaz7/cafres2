const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/**
 * Generates a 100% Windows 3.00 DIB-compliant multi-resolution ICO file
 * directly from the official Arka Web/PWA 512x512 PNG (public/pwa-512x512.png)
 * with exact area-averaged downsampling to [16, 32, 48, 64, 256].
 * Satisfies electron-builder (>=256x256 required) and MSVC/Tauri RC.EXE cleanly.
 */

function parsePngRgba(pngBuffer) {
  const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (pngBuffer.length < 24 || !pngBuffer.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('Invalid PNG signature');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette = null;
  let trns = null;
  const idatChunks = [];

  while (offset + 8 <= pngBuffer.length) {
    const len = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.subarray(offset + 4, offset + 8).toString('ascii');
    const data = pngBuffer.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (!width || !height || bitDepth !== 8) {
    throw new Error(`Unsupported PNG format (width=${width}, height=${height}, depth=${bitDepth})`);
  }

  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 0;
  if (!channels) {
    throw new Error(`Unsupported PNG colorType=${colorType}`);
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const reconstructed = Buffer.alloc(height * stride);

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[inPos++];
    const rowStart = y * stride;
    const prevRowStart = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[inPos++];
      const a = x >= channels ? reconstructed[rowStart + x - channels] : 0;
      const b = y > 0 ? reconstructed[prevRowStart + x] : 0;
      const c = y > 0 && x >= channels ? reconstructed[prevRowStart + x - channels] : 0;
      let recon = val;
      if (filter === 1) recon = (val + a) & 0xff;
      else if (filter === 2) recon = (val + b) & 0xff;
      else if (filter === 3) recon = (val + Math.floor((a + b) / 2)) & 0xff;
      else if (filter === 4) recon = (val + paeth(a, b, c)) & 0xff;
      reconstructed[rowStart + x] = recon;
    }
  }

  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const outIdx = i * 4;
    if (colorType === 6) {
      rgba[outIdx] = reconstructed[outIdx];
      rgba[outIdx + 1] = reconstructed[outIdx + 1];
      rgba[outIdx + 2] = reconstructed[outIdx + 2];
      rgba[outIdx + 3] = reconstructed[outIdx + 3];
    } else if (colorType === 2) {
      const inIdx = i * 3;
      rgba[outIdx] = reconstructed[inIdx];
      rgba[outIdx + 1] = reconstructed[inIdx + 1];
      rgba[outIdx + 2] = reconstructed[inIdx + 2];
      rgba[outIdx + 3] = 255;
    } else if (colorType === 3 && palette) {
      const palIdx = reconstructed[i];
      rgba[outIdx] = palette[palIdx * 3] || 0;
      rgba[outIdx + 1] = palette[palIdx * 3 + 1] || 0;
      rgba[outIdx + 2] = palette[palIdx * 3 + 2] || 0;
      rgba[outIdx + 3] = trns && palIdx < trns.length ? trns[palIdx] : 255;
    } else if (colorType === 4) {
      const inIdx = i * 2;
      const g = reconstructed[inIdx];
      rgba[outIdx] = g;
      rgba[outIdx + 1] = g;
      rgba[outIdx + 2] = g;
      rgba[outIdx + 3] = reconstructed[inIdx + 1];
    }
  }

  return { width, height, rgba };
}

function downsampleRgbaToBgraBottomUp(src, targetWidth, targetHeight) {
  const { width: srcW, height: srcH, rgba } = src;
  const xorMask = Buffer.alloc(targetWidth * targetHeight * 4);

  for (let y = 0; y < targetHeight; y++) {
    const visualY = targetHeight - 1 - y;
    const srcY0 = Math.floor((visualY * srcH) / targetHeight);
    const srcY1 = Math.max(srcY0 + 1, Math.floor(((visualY + 1) * srcH) / targetHeight));

    for (let x = 0; x < targetWidth; x++) {
      const srcX0 = Math.floor((x * srcW) / targetWidth);
      const srcX1 = Math.max(srcX0 + 1, Math.floor(((x + 1) * srcW) / targetWidth));

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      let count = 0;

      for (let sy = srcY0; sy < srcY1; sy++) {
        for (let sx = srcX0; sx < srcX1; sx++) {
          const idx = (sy * srcW + sx) * 4;
          const a = rgba[idx + 3] / 255;
          sumR += rgba[idx] * a;
          sumG += rgba[idx + 1] * a;
          sumB += rgba[idx + 2] * a;
          sumA += rgba[idx + 3];
          count++;
        }
      }

      const avgA = count > 0 ? Math.round(sumA / count) : 0;
      const outOffset = (y * targetWidth + x) * 4;
      if (avgA === 0) {
        xorMask[outOffset] = 0;
        xorMask[outOffset + 1] = 0;
        xorMask[outOffset + 2] = 0;
        xorMask[outOffset + 3] = 0;
      } else {
        const alphaWeightSum = sumA / 255;
        xorMask[outOffset] = Math.min(255, Math.round(sumB / alphaWeightSum));     // B
        xorMask[outOffset + 1] = Math.min(255, Math.round(sumG / alphaWeightSum)); // G
        xorMask[outOffset + 2] = Math.min(255, Math.round(sumR / alphaWeightSum)); // R
        xorMask[outOffset + 3] = avgA;                                             // A
      }
    }
  }

  return xorMask;
}

function createIcoFromRgba(src, sizes = [16, 32, 48, 64, 256]) {
  const images = sizes.map((size) => {
    const width = size;
    const height = size;

    const dibHeader = Buffer.alloc(40);
    dibHeader.writeUInt32LE(40, 0);
    dibHeader.writeInt32LE(width, 4);
    dibHeader.writeInt32LE(height * 2, 8);
    dibHeader.writeUInt16LE(1, 12);
    dibHeader.writeUInt16LE(32, 14);
    dibHeader.writeUInt32LE(0, 16);
    dibHeader.writeUInt32LE(width * height * 4, 20);

    const xorMask = downsampleRgbaToBgraBottomUp(src, width, height);

    const andRowBytes = Math.ceil(width / 32) * 4;
    const andMask = Buffer.alloc(andRowBytes * height, 0);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const alpha = xorMask[(y * width + x) * 4 + 3];
        if (alpha < 128) {
          const byteIndex = y * andRowBytes + Math.floor(x / 8);
          const bitIndex = 7 - (x % 8);
          andMask[byteIndex] |= (1 << bitIndex);
        }
      }
    }

    const dibData = Buffer.concat([dibHeader, xorMask, andMask]);
    return {
      width: width >= 256 ? 0 : width,
      height: height >= 256 ? 0 : height,
      size: dibData.length,
      dibData,
    };
  });

  const headerSize = 6;
  const dirEntrySize = 16;
  let currentOffset = headerSize + images.length * dirEntrySize;

  const iconDir = Buffer.alloc(headerSize);
  iconDir.writeUInt16LE(0, 0);
  iconDir.writeUInt16LE(1, 2);
  iconDir.writeUInt16LE(images.length, 4);

  const dirEntries = [];
  const dibBuffers = [];
  for (const img of images) {
    const entry = Buffer.alloc(dirEntrySize);
    entry[0] = img.width;
    entry[1] = img.height;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(img.size, 8);
    entry.writeUInt32LE(currentOffset, 12);
    dirEntries.push(entry);
    dibBuffers.push(img.dibData);
    currentOffset += img.size;
  }

  return Buffer.concat([iconDir, ...dirEntries, ...dibBuffers]);
}

try {
  const webPngSrc = path.join(__dirname, 'public', 'pwa-512x512.png');
  const parsedSrc = parsePngRgba(fs.readFileSync(webPngSrc));
  const icoBuffer = createIcoFromRgba(parsedSrc, [16, 32, 48, 64, 256]);

  const targets = [
    path.join(__dirname, 'src', 'assets', 'images', 'arka_logo.ico'),
    path.join(__dirname, 'src-tauri', 'icons', 'icon.ico'),
    path.join(__dirname, 'public', 'favicon.ico'),
  ];
  for (const target of targets) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, icoBuffer);
  }

  const electronPngDest = path.join(__dirname, 'src', 'assets', 'images', 'arka_logo.png');
  fs.mkdirSync(path.dirname(electronPngDest), { recursive: true });
  fs.copyFileSync(webPngSrc, electronPngDest);

  console.log(
    `[+] Generated multi-resolution Windows ICO (16,32,48,64,256; ${icoBuffer.length} bytes) directly from public/pwa-512x512.png.`
  );
} catch (err) {
  console.error('fix-ico.cjs error:', err);
  process.exit(1);
}
