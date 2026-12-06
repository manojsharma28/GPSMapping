import { WebSocketServer, type WebSocket } from 'ws'
import { Subscriber } from 'zeromq'

const socketPort = Number(process.env.WS_PORT || 4174)
const zmqEndpoint = process.env.ZMQ_ENDPOINT || 'tcp://127.0.0.1:5556'
const topic = process.env.ZMQ_TOPIC || ''
const maxPolylineCoordinates = 100
const wss = new WebSocketServer({ port: socketPort })
const clients = new Set<WebSocket>()

type TrackStart = {
  type: 'track-start'
  id: string
  label?: string
  start: { latitude: number; longitude: number }
  end: { latitude: number; longitude: number }
}

type PolylineMessage = {
  type: 'polyline'
  id: string
  label?: string
  positions: [number, number][]
}

function broadcast(message: object) {
  const payload = JSON.stringify(message)
  for (const client of clients) {
    if (client.readyState === client.OPEN) client.send(payload)
  }
}

wss.on('connection', (client) => {
  clients.add(client)
  client.on('close', () => clients.delete(client))
  client.send(JSON.stringify({ type: 'status', upstream: 'connecting', message: `Connecting to ${zmqEndpoint}` }))
})

function parseCoordinateFrame(frame: Buffer): Record<string, unknown> | undefined {
  const text = frame.toString('utf8').trim()
  const candidates = [text, ...text.split(/\r?\n/).reverse()]
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      continue
    }
  }
}

function toFix(payload: Record<string, unknown>) {
  const nested = payload.position && typeof payload.position === 'object'
    ? payload.position as Record<string, unknown>
    : payload
  const latitude = Number(nested.latitude ?? nested.lat)
  const longitude = Number(nested.longitude ?? nested.lon ?? nested.lng)
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return undefined
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return undefined

  const id = String(payload.id ?? payload.deviceId ?? payload.device_id ?? payload.name ?? 'gps-device')
  const timestampValue = payload.timestamp ?? payload.time ?? new Date().toISOString()
  const timestamp = typeof timestampValue === 'number'
    ? new Date(timestampValue < 1e12 ? timestampValue * 1000 : timestampValue).toISOString()
    : String(timestampValue)
  const speed = Number(payload.speed)
  const heading = Number(payload.heading ?? payload.course)

  return {
    id,
    latitude,
    longitude,
    timestamp,
    ...(payload.label || payload.name ? { label: String(payload.label ?? payload.name) } : {}),
    ...(Number.isFinite(speed) ? { speed } : {}),
    ...(Number.isFinite(heading) ? { heading } : {}),
  }
}

function toTrackStart(payload: Record<string, unknown>): TrackStart | undefined {
  if (payload.type !== 'track-start') return undefined
  const id = String(payload.id ?? '').trim()
  if (!id || id.length > 128) return undefined
  const label = payload.label ? String(payload.label).trim() : undefined
  if (label && label.length > 128) return undefined

  const readCoordinate = (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const point = value as Record<string, unknown>
    const latitude = Number(point.latitude ?? point.lat)
    const longitude = Number(point.longitude ?? point.lon ?? point.lng)
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return undefined
    if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return undefined
    return { latitude, longitude }
  }

  const start = readCoordinate(payload.start)
  const end = readCoordinate(payload.end)
  if (!start || !end) return undefined
  return { type: 'track-start', id, ...(label ? { label } : {}), start, end }
}

function toPolyline(payload: Record<string, unknown>): PolylineMessage | undefined {
  if (payload.type !== 'polyline' || !Array.isArray(payload.positions)
    || payload.positions.length < 2 || payload.positions.length > maxPolylineCoordinates) return undefined

  const id = String(payload.id ?? '').trim()
  if (!id || id.length > 128) return undefined
  const label = payload.label ? String(payload.label).trim() : undefined
  if (label && label.length > 128) return undefined

  const positions: [number, number][] = []
  for (const value of payload.positions) {
    if (!Array.isArray(value) || value.length !== 2) return undefined
    const [latitude, longitude] = value
    if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) return undefined
    if (typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return undefined
    positions.push([latitude, longitude])
  }

  return { type: 'polyline', id, ...(label ? { label } : {}), positions }
}

async function runSubscriber() {
  const subscriber = new Subscriber()
  subscriber.receiveTimeout = 1000
  subscriber.connect(zmqEndpoint)
  subscriber.subscribe(topic)
  console.info(`ZeroMQ subscriber connecting to ${zmqEndpoint} (topic: ${topic || '<all>'})`)

  let isConnected = false
  while (!subscriber.closed) {
    try {
      const frames = await subscriber.receive()
      if (!isConnected) {
        isConnected = true
        broadcast({ type: 'status', upstream: 'connected', message: `Subscribed to ${zmqEndpoint}` })
        console.info(`ZeroMQ message received from ${zmqEndpoint}`)
      }
      const payload = parseCoordinateFrame(frames[frames.length - 1])
      if (payload?.type === 'track-start') {
        const trackStart = toTrackStart(payload)
        if (trackStart) {
          broadcast(trackStart)
        } else {
          console.warn('Ignored ZeroMQ track start without valid ID and start/end coordinates')
        }
        continue
      }
      if (payload?.type === 'polyline') {
        const polyline = toPolyline(payload)
        if (polyline) {
          broadcast(polyline)
        } else {
          console.warn('Ignored ZeroMQ polyline without valid ID and coordinates')
        }
        continue
      }
      const fix = payload && toFix(payload)
      if (fix) {
        broadcast({ type: 'fix', fix })
      } else {
        console.warn('Ignored ZeroMQ message without valid latitude/longitude coordinates')
      }
    } catch (error) {
      if (subscriber.closed) break
      if (error instanceof Error && error.message.includes('timed out')) continue
      const message = error instanceof Error ? error.message : String(error)
      if (isConnected) console.error(`ZeroMQ receive error: ${message}`)
      isConnected = false
      broadcast({ type: 'status', upstream: 'error', message: `ZeroMQ receive error: ${message}` })
      await new Promise((resolve) => setTimeout(resolve, 1500))
    }
  }
}

wss.on('listening', () => {
  console.info(`GPS WebSocket bridge listening on ws://localhost:${socketPort}`)
  broadcast({ type: 'status', upstream: 'connecting', message: `Connecting to ${zmqEndpoint}` })
  void runSubscriber().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Could not start ZeroMQ subscriber: ${message}`)
    broadcast({ type: 'status', upstream: 'error', message })
  })
})

wss.on('error', (error) => console.error(`WebSocket server error: ${error.message}`))
