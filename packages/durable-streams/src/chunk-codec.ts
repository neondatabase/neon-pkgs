import { decodeBlockObject, encodeBlockObject } from "./block-codec.js";
import type { Chunk } from "./chunk-types.js";

export type { Chunk, ChunkFrame, ChunkIdentity } from "./chunk-types.js";
export {
	ChunkIntegrityError,
	chunkDigest,
	MAX_CHUNK_BYTES,
} from "./chunk-types.js";

export function encodeChunk(chunk: Chunk): Buffer {
	return encodeBlockObject(chunk).bytes;
}
export const decodeChunk = decodeBlockObject;
