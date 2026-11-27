import http from 'node:http'
import { config } from '../../config'
import { cleanStagedFiles } from '../../services/uploads'
import { cleanUploadSessions, createUploadServiceApp } from './app'
import { onShutdown } from '../shared/lifecycle'

/**
 * Upload service process (started by src/supervisor.ts). Listens on 127.0.0.1 only: phones reach it
 * through the API's port, which forwards /api/worker/upload-sessions here.
 */
const server = http.createServer(createUploadServiceApp())
// One chunk is at most a few MB; a slow phone still gets 5 minutes for it.
server.requestTimeout = 5 * 60_000
server.listen(config.services.uploadPort, '127.0.0.1', () => {
  console.log(`Upload service on http://127.0.0.1:${config.services.uploadPort}`)
})

/** Unfinished uploads left for hours, and files sent ahead but never submitted: every hour. */
async function clean() {
  const removed = await cleanUploadSessions()
  if (removed) console.log(`Upload service: removed ${removed} old upload session(s).`)
  await cleanStagedFiles()
}
void clean().catch((err) => console.error('Upload clean-up failed', err))
setInterval(() => void clean().catch((err) => console.error('Upload clean-up failed', err)), 60 * 60_000)

onShutdown(
  'upload',
  () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeIdleConnections()
    })
)
