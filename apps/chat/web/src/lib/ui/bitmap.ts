/**
 * A Svelte action that draws an ImageBitmap into its canvas: at the bitmap's own size, or with `cover` cut to fill the canvas's box at the
 * screen's scale, as `object-fit: cover` draws an <img> there. The composer's thumb and a pending post draw an attached image's decoded copy
 * this way (lib/api/attached-copy.ts), so the page never decodes the file itself.
 */
export type BitmapDraw = { bitmap: ImageBitmap; cover?: boolean };

export function drawBitmap(canvas: HTMLCanvasElement, draw: BitmapDraw) {
  const paint = ({ bitmap, cover }: BitmapDraw) => {
    if (!bitmap.width || !bitmap.height) return;
    if (!cover) {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
      return;
    }
    const box = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.round(box.width * devicePixelRatio));
    const height = Math.max(1, Math.round(box.height * devicePixelRatio));
    canvas.width = width;
    canvas.height = height;
    const scale = Math.max(width / bitmap.width, height / bitmap.height);
    const [cutWidth, cutHeight] = [width / scale, height / scale];
    const context = canvas.getContext("2d");
    if (!context) return;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, (bitmap.width - cutWidth) / 2, (bitmap.height - cutHeight) / 2, cutWidth, cutHeight, 0, 0, width, height);
  };
  paint(draw);
  return { update: paint };
}
