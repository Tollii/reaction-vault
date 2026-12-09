declare module "omggif" {
  export class GifReader {
    readonly width: number;
    readonly height: number;
    constructor(buf: Uint8Array);
    numFrames(): number;
    decodeAndBlitFrameRGBA(frameNum: number, pixels: Uint8Array): void;
  }
}

declare module "jpeg-js" {
  export interface RawImageData {
    readonly data: Uint8Array;
    readonly width: number;
    readonly height: number;
  }

  export interface EncodedJpeg {
    readonly data: Uint8Array;
    readonly width: number;
    readonly height: number;
  }

  export function encode(
    imageData: RawImageData,
    quality?: number,
  ): EncodedJpeg;
}
