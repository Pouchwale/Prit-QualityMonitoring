import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { config } from '../config'

/**
 * Report-sized copies of evidence photos (uploads/.report-cache), so a PDF report does not shrink
 * the same photo again every time it is made. A month's Quality Monitoring PDF spent 66 of its ~98
 * seconds preparing 790 photos, and the daily report emails and repeated downloads prepared the same
 * photos over and over. The copy is exactly what the report used to make each time (same size and
 * quality), so the PDF is unchanged.
 *
 * A stored photo never changes (a new file gets a new path), so the copy is named after the photo's
 * path. Removing a photo removes its copy (storage/LocalStorage.ts). The media service makes copies
 * for new photos in the background (warmReportPhotos), so even the first report finds them ready.
 * The folder is left out of backups: it is rebuilt from the photos whenever needed.
 */
export const REPORT_CACHE_DIR = '.report-cache'

const cacheRoot = () => path.join(config.uploadDir, REPORT_CACHE_DIR)

/** Where the report copy of a stored photo is (or would be). */
export function reportCachePath(relPath: string) {
  const name = createHash('sha1').update(relPath).digest('hex')
  return path.join(cacheRoot(), name.slice(0, 2), `${name}.jpg`)
}

/** The report copy, when it is there. */
export async function readReportCopy(relPath: string): Promise<Buffer | null> {
  return fsp.readFile(reportCachePath(relPath)).catch(() => null)
}

/** Keeps a report copy (written to a temporary name first, so a half-written copy is never read). */
export async function saveReportCopy(relPath: string, jpeg: Buffer) {
  const file = reportCachePath(relPath)
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${randomUUID()}.tmp`
    await fsp.writeFile(tmp, jpeg)
    await fsp.rename(tmp, file)
  } catch {
    // Only the saving is lost: the next report makes the copy again.
  }
}

/** Removes the report copy of a photo that is being removed. */
export async function removeReportCopy(relPath: string) {
  const file = reportCachePath(relPath)
  if (fs.existsSync(file)) await fsp.rm(file, { force: true }).catch(() => undefined)
}
