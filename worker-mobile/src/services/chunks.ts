import { File } from 'expo-file-system'
import type { Capture } from '../types'

/**
 * Reading a photo or video in chunks for a resumable upload (services/api.ts), on the phone: the file
 * is opened once and read piece by piece from where the server says it stopped, so a dropped
 * connection never means sending the whole video again. The web app uses chunks.web.ts.
 */
export interface ChunkSource {
  size: number
  read(offset: number, length: number): Promise<Uint8Array | Blob>
  close(): void
}

export function openChunks(capture: Capture): ChunkSource {
  const file = new File(capture.uri)
  const size = file.size
  if (!size) throw new Error('empty file')
  const handle = file.open()
  return {
    size,
    read: async (offset, length) => {
      handle.offset = offset
      return handle.readBytes(Math.min(length, size - offset))
    },
    close: () => {
      try {
        handle.close()
      } catch {
        // Already closed.
      }
    }
  }
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: Uint8Array | Blob; signal?: AbortSignal }) => Promise<Response>

/**
 * Sends one chunk. React Native's own fetch cannot send raw bytes, so this uses Expo's native fetch.
 * It is loaded on first use: should this app build not have it, the caller falls back to the
 * whole-file upload instead of the app failing to start.
 */
let expoFetch: Fetch | null | undefined

/** Whether this build can send chunks (Expo's native fetch is there). */
export function chunkUploadAvailable(): boolean {
  if (expoFetch === undefined) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      expoFetch = (require('expo/fetch') as { fetch: Fetch }).fetch ?? null
    } catch {
      expoFetch = null
    }
  }
  return !!expoFetch
}

export function sendChunk(url: string, init: Parameters<Fetch>[1]): Promise<Response> {
  if (!chunkUploadAvailable()) return Promise.reject(new Error('chunk upload not available'))
  return expoFetch!(url, init)
}
