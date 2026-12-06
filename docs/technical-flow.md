# GPS Mapping Technical Flow

This document describes how coordinate fixes, pins, polylines, road routes, and MDF4 playback move through the GPS Mapping application.

## System overview

```mermaid
flowchart LR
    Browser["Browser UI<br/>React + Leaflet<br/>Vite :5173"]
    Api["HTTP publisher API<br/>Node.js :4175"]
    ZmqPub["ZeroMQ publisher<br/>PUB :5556"]
    Bridge["ZeroMQ/WebSocket bridge<br/>SUB + WS :4174"]
    Map["Leaflet map"]
    Tiles["OpenStreetMap tiles"]
    External["External GPS producer<br/>PUB or XPUB"]
    Sender["send:coordinate CLI"]
    Mdf["MDF4 player<br/>.NET 9"]
    Osrm["OSRM-compatible routing service"]

    Browser -->|"POST /pins, /coordinates,<br/>/polylines, /track-start"| Api
    Sender -->|"POST /coordinates"| Api
    External -->|"JSON ZeroMQ messages"| Bridge
    Api -->|"JSON ZeroMQ messages"| ZmqPub
    ZmqPub -->|"PUB/SUB"| Bridge
    Browser <-->|"WebSocket events"| Bridge
    Browser --> Map
    Map -->|"HTTPS tile requests"| Tiles

    Browser -->|"POST /paths"| Api
    Api -->|"HTTPS route request"| Osrm
    Osrm -->|"Road geometry"| Api
    Api -->|"Route JSON response"| Browser

    Browser -->|"POST /mdf4<br/>application/octet-stream"| Api
    Api -->|"Spawn dotnet player"| Mdf
    Mdf -->|"POST /track-start and /coordinates"| Api
```

The included publisher and bridge form the default local ZeroMQ path. An external producer can publish directly to the bridge instead, provided its endpoint and message framing match the configured subscription. Road routes are a separate request/response path and do not pass through ZeroMQ.

## Services and default endpoints

| Component | Default endpoint | Responsibility |
|---|---|---|
| Vite browser application | `http://localhost:5173` | Forms, device state, Leaflet markers and lines |
| HTTP publisher API | `http://127.0.0.1:4175` | Validates input, publishes ZeroMQ events, handles route and MDF4 requests |
| Included ZeroMQ publisher | `tcp://0.0.0.0:5556` | Publishes accepted HTTP inputs |
| WebSocket bridge | `ws://localhost:4174` | Subscribes to ZeroMQ, validates events, broadcasts to browser clients |
| Routing service | OSRM demo by default | Calculates drivable route geometry for `POST /paths` |
| Map tiles | OpenStreetMap | Supplies the Leaflet base map |

Endpoints can be changed through `.env`; see `.env.example`. `npm run dev` starts the browser app, bridge, and included publisher. The HTTP publisher binds to loopback by default. Keep these input services on trusted networks unless access control is added.

## Data flows

### Live fix or pin

1. A producer posts JSON to `POST /pins` or `POST /coordinates`; the CLI sender also posts to `/coordinates`.
2. The HTTP publisher validates the coordinates, creates a timestamp if needed, and publishes the fix as one JSON ZeroMQ message.
3. The bridge's SUB socket receives the message, validates and normalizes it, then broadcasts `{ "type": "fix", "fix": ... }` over WebSocket.
4. The browser adds the fix to its in-memory device history, places or updates the device marker, and draws a history line when there is more than one fix.

Coordinates are WGS 84 decimal degrees: latitude is `-90..90`, longitude is `-180..180`. Device IDs group fixes into devices.

### Direct polyline

1. A client posts an `id`, optional `label`, and 2–100 coordinate objects to `POST /polylines`.
2. The publisher validates them and emits a ZeroMQ `polyline` event. Coordinates are converted to `positions` tuples in `[latitude, longitude]` order.
3. The bridge validates the event and broadcasts it over WebSocket.
4. The browser replaces any displayed line with the same ID, selects it, fits the map to its positions, and draws the polyline.

This is a straight line through the submitted points; it does not call the routing service or snap points to roads.

### Road route

1. The browser posts start, optional waypoints, and end to `POST /paths`.
2. The HTTP API converts the points to the routing service's longitude/latitude URL format and requests a driving route.
3. The API validates the returned geometry and responds with `positions` in `[latitude, longitude]` order.
4. The browser stores and draws the planned route directly.

This flow is HTTP request/response only: route geometry is not published over ZeroMQ and is not treated as a stream of live GPS fixes. Route requests allow 2–100 input locations.

### MDF4 playback

1. The browser uploads an MDF4 file to `POST /mdf4` as `application/octet-stream`; playback options are passed in the query string.
2. The publisher enforces a 256 MB upload limit, writes the upload to a temporary directory, and starts the .NET 9 `Mdf4Player`.
3. The player decodes latitude/longitude channels, optionally using a DBC file for raw CAN data. It filters invalid fixes and reduces straight segments, retaining first/last fixes and points at direction changes of at least 8 degrees.
4. The player posts a `track-start` event and then posts fixes to `/coordinates`, using the requested playback speed to control delays.
5. Those requests follow the normal publisher → ZeroMQ → bridge → WebSocket → browser flow. The browser fits the map to track bounds and displays incoming fixes.
6. The player exits with a summary; the HTTP API returns that result to the browser and removes the temporary upload directory.

Playback speed `0` sends fixes as quickly as possible; positive values scale recorded time. The upload endpoint returns an error if decoding or publishing fails.

## ZeroMQ wire protocol

### Transport and framing

- The bridge is a ZeroMQ `SUB` socket; producers use `PUB` or `XPUB`.
- The included publisher binds to `tcp://0.0.0.0:5556`; the bridge connects to `ZMQ_ENDPOINT`, defaulting to `tcp://127.0.0.1:5556`.
- Messages are UTF-8 JSON objects. With an empty `ZMQ_TOPIC`, send a single JSON frame.
- With a non-empty `ZMQ_TOPIC`, the first frame must begin with the configured topic. Send the JSON object as the final frame, e.g. `[topic, JSON]`. The bridge subscribes by prefix and parses the final frame as JSON.
- The included publisher emits single-frame JSON and does not add a topic. Leave `ZMQ_TOPIC` empty when using it.

### GPS fix

Publish one fix object per message. The canonical fields are:

```json
{
  "id": "vehicle-07",
  "label": "North crew",
  "latitude": 37.7749,
  "longitude": -122.4194,
  "timestamp": "2026-12-06T12:00:00.000Z",
  "speed": 12.4,
  "heading": 92
}
```

`id`, `latitude`, and `longitude` should be provided. `label`, `timestamp`, `speed`, and `heading` are optional. ISO 8601 timestamps are recommended; Unix timestamps in seconds or milliseconds are accepted. If omitted, the bridge assigns the current time. Compatibility aliases include `lat`, `lon`, `lng`, nested `position` coordinates, and `deviceId`/`device_id`/`name` for identity.

### Polyline event

```json
{
  "type": "polyline",
  "id": "planned-track",
  "label": "Sample path",
  "positions": [
    [37.7749, -122.4194],
    [37.7780, -122.4160]
  ]
}
```

`id` is required; `label` is optional. `positions` contains 2–100 `[latitude, longitude]` pairs. Each coordinate must be within the valid latitude/longitude ranges. Sending another polyline with the same ID replaces the displayed line.

The HTTP `POST /polylines` request shape differs: it accepts `coordinates` as objects, then the publisher converts them into this ZeroMQ event.

### Track-start event

```json
{
  "type": "track-start",
  "id": "vehicle-07",
  "label": "North crew",
  "start": { "latitude": 37.7749, "longitude": -122.4194 },
  "end": { "latitude": 37.7849, "longitude": -122.4094 }
}
```

The bridge relays this event so the browser can fit the map to the track bounds.

## Reliability and lifecycle

ZeroMQ PUB/SUB does not retain messages or acknowledge delivery. Start the bridge and allow its subscription to connect before publishing; messages sent before the subscription is ready can be lost. There is no replay or persistence layer in this flow.

The browser opens a WebSocket to the bridge and retries after a disconnect. The bridge sends status events to connected clients and broadcasts accepted fix, polyline, and track-start events. New WebSocket clients do not receive earlier messages automatically.

## Related documentation

- [README: local setup and API examples](../README.md)
- [ZeroMQ message protocol in README](../README.md#zeromq-wire-protocol)
