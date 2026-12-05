// Draws icon-192.png and icon-512.png (the same picture as icon.svg) with no image libraries.
import fs from "node:fs";
import zlib from "node:zlib";

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
function draw(n) {
  const px = Buffer.alloc(n * n * 4);
  const s = n / 512;
  const dots = [[256, 106, "#e08a63"], [406, 256, "#4f8cff"], [256, 406, "#b07cff"], [106, 256, "#25d366"]];
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const X = (x + 0.5) / s, Y = (y + 0.5) / s;
      let c = hex("#0b141a");
      const r = Math.hypot(X - 256, Y - 256);
      if (Math.abs(r - 150) < 14) c = hex("#2a3942");
      for (const [cx, cy, col] of dots) if (Math.hypot(X - cx, Y - cy) < 46) c = hex(col);
      const i = (y * n + x) * 4;
      px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = 255;
    }
  const raw = Buffer.alloc((n * 4 + 1) * n);
  for (let y = 0; y < n; y++) px.copy(raw, y * (n * 4 + 1) + 1, y * n * 4, (y + 1) * n * 4);
  const crcTable = Array.from({ length: 256 }, (_, k) => { let c = k; for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcTable[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(n, 0); ihdr.writeUInt32BE(n, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
for (const n of [192, 512]) fs.writeFileSync(`public/icon-${n}.png`, draw(n));
console.log("icons written");
