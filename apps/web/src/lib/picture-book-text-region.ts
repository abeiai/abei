import type { PictureBookTextBox } from "./picture-book-text-layout";

export type Point = { x: number; y: number };
export type CanvasSize = { width: number; height: number };
export { pictureBookAnnotationPath, pictureBookRegionVerticalInset } from "../../../api-core/src/picture-books/picture-book-annotation";

export function regionPosition(box: PictureBookTextBox, point: Point): Partial<PictureBookTextBox> {
  if (!box.tail) return point;
  const unit = (value: number) => Math.max(0, Math.min(1, value));
  return { ...point, tail: { x: unit(box.tail.x + point.x - box.x), y: unit(box.tail.y + point.y - box.y) } };
}
