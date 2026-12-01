/** The part of libheif-js's WebAssembly bundle heic.worker.ts uses; the package ships types for its C functions only. */
declare module "libheif-js/libheif-wasm/libheif-bundle.mjs" {
  interface HeifImage {
    get_width(): number;
    get_height(): number;
    /** Writes the decoded pixels, turned by the file's rotation and mirror, into `into`; `done` gets null when the decode failed. */
    display(into: ImageData, done: (shown: ImageData | null) => void): void;
  }
  interface Libheif {
    /** `decode` answers the file's top-level images, the primary one first. */
    HeifDecoder: new () => { decode(bytes: Uint8Array): HeifImage[] };
  }
  export default function libheif(): Promise<Libheif>;
}
