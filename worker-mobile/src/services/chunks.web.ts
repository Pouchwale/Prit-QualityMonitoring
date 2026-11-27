import type { Capture } from '../types'

/** Web app: chunks are slices of the captured file (see chunks.ts). */
export interface ChunkSource {
  size: number
  read(offset: number, length: number): Promise<Uint8Array | Blob>
  close(): void
}

export function openChunks(capture: Capture): ChunkSource {
  const blob = capture.blob
  if (!blob || !blob.size) throw new Error('no file')
  return {
    size: blob.size,
    read: async (offset, length) => blob.slice(offset, Math.min(blob.size, offset + length)),
    close: () => undefined
  }
}

export const chunkUploadAvailable = () => typeof fetch === 'function'

export function sendChunk(url: string, init: { method: string; headers: Record<string, string>; body: Uint8Array | Blob; signal?: AbortSignal }) {
  return fetch(url, init as RequestInit)
}
