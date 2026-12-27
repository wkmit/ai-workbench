import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { onPythonSidecarEvent, pythonRequest, stopPythonSidecar } from '../pythonSidecar'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-sidecar-events-'))
const dbPath = path.join(tempDir, 'workbench.db')

afterAll(async () => {
  stopPythonSidecar()
  await new Promise((resolve) => setTimeout(resolve, 200))
  try {
    fs.rmSync(tempDir, { recursive: true, force: true })
  } catch {
    // Windows may still hold the sqlite handle briefly after killing the sidecar.
  }
})

test('Python sidecar emits JSON-line notifications before the RPC response', async () => {
  const received: Array<{ event: string; payload: unknown }> = []
  const unsubscribe = onPythonSidecarEvent((event) => received.push(event))
  try {
    const result = await pythonRequest<{ emitted: boolean }>(
      dbPath, 'agent_event_probe', { event: 'agent:test', payload: { n: 1 } }, 5000
    )
    expect(result).toEqual({ emitted: true })
    expect(received).toContainEqual({ event: 'agent:test', payload: { n: 1 } })
  } finally {
    unsubscribe()
  }
})
