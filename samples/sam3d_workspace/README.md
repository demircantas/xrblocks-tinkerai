# SAM3D Workspace Sample

Phase-1 scaffold for the SAM3D XR workflow described in
[`docs/sam3d-xr-strategy.md`](../../docs/sam3d-xr-strategy.md).

## Current Scope

This sample is intentionally narrow. It validates:

- screenshot capture from XR,
- prompt capture through speech recognition,
- visible microphone capability diagnostics,
- a job-based generation flow,
- loading a returned model into an editable `ModelViewer`,
- and save/load of a single asset record.

## Modes

The sample supports two backend modes.

### Frontend-Only Mock

This is still the default if no backend URL is provided.

- `Generate` creates a local mock job.
- The job is polled until completion.
- The completed job returns a mock asset payload with:
  - `assetId`
  - `glbUrl`
  - `latentHandle`
  - `workspaceId`
- `Save Workspace` and `Load Workspace` use browser `localStorage`.

Open:

```text
http://localhost:8080/samples/sam3d_workspace/
```

### Python Mock Backend

A local mock backend now lives in
[`samples/sam3d_workspace/server`](./server/README.md).

It exposes:

- `POST /generate`
- `GET /jobs/<jobId>`
- `POST /workspaces/<workspaceId>/save`
- `GET /workspaces/<workspaceId>`
- `GET /healthz`

Start it in a separate terminal:

```bash
python samples/sam3d_workspace/server/main.py
```

Then open the sample with `backendUrl`:

```text
http://localhost:8080/samples/sam3d_workspace/?backendUrl=http://localhost:8790
```

For Quest over USB, also reverse the backend port:

```bash
adb reverse tcp:8790 tcp:8790
```

## Run

Serve the repository from the root:

```bash
npm run dev
```

The local static server now uses `Cache-Control: no-store`, which helps headset and desktop browsers pick up JS/UI changes reliably.

## Interaction tuning

The workspace uses the candidate chooser for far-field selection and always
checks near-field contact as a complementary targeting path. A single
unambiguous candidate selects directly; multiple exact or conic candidates open
the chooser. Exact ray hits take priority over near-field contact when the ray
crosses a stack. The selection cone defaults to 3 degrees and includes angular
hysteresis for stable hover. Near-field targeting keeps its surface tolerance
and exit padding.
The chooser appears over scene assets and owns pointer clicks while open.
The contextual toolbox is hidden until the chooser closes.
`rayDefaultLength` defaults to 3.5 meters in empty space and over assets.
Over workspace UI, the ray ends at the aiming dot.

The authored root remains the source of saved transforms. The white translation
sphere moves the active asset. Rotation and scale remain available through the
workspace controls, and the two-hand gesture applies combined scaling and
rotation.

Workspace model viewers load with autoplay disabled, including the cat.
Animation support remains available to other XR Blocks viewers.

### Headset validation

- Aim just beside a small or segmented asset and confirm its hover and click
  agree. Confirm a single candidate selects directly and a short pinch opens
  the chooser only when multiple assets are candidates.
- Test adjacent, overlapping, stacked, and enclosed assets. Confirm the chooser
  order follows the first visible surface and excludes unrelated conic assets.
- Open the chooser, select an item, then cancel it. Confirm selection state and
  targeting resume correctly after cancellation.
- Touch a surface with the index fingertip and check near-field tolerance,
  hysteresis, release-to-select, and arbitration against an exact ray stack.
  Disable hand tracking and confirm the ray still targets assets.
- Move with the translation sphere, then use two hands to scale and rotate.
  Save, reload, and confirm authored position, rotation, and scale persist.
- Paint separate keep/discard regions on two assets. Confirm each segmentation
  mask remains independent and contextual toolbox controls follow the active
  asset and tool state.
- Point into empty space and across an asset. Check that the thin ray follows
  the tracked aim at full length. Verify the aiming dot over controls and
  backgrounds in Generate, Segment, Compose, and Debug. Check suppression
  during active tools and when tracking is lost.
- Load the cat, confirm it stays still, then select, segment, move, and save
  it. Reload the workspace and verify the saved transform and selection.

## Helpful URL Params

- `prompt`
  Sets the initial prompt text.
- `mockDelayMs`
  Controls the local frontend mock generation delay.
- `mockModelUrl`
  Overrides the model URL returned by the local scaffold client.
- `workspaceId`
  Overrides the workspace ID.
- `backendUrl`
  Switches the sample from the local mock client to the Python mock backend.
- `artifactHint`
  Forces the Python mock backend to return a specific test model such as `cat` or `pawn`.
- `overlayOnCamera`
  Requests camera-overlay screenshot behavior when available.

Example frontend-only mock URL:

```text
http://localhost:8080/samples/sam3d_workspace/?prompt=Generate%20this%20lamp&mockDelayMs=8000
```

Example backend URL:

```text
http://localhost:8080/samples/sam3d_workspace/?backendUrl=http://localhost:8790&workspaceId=demo-workspace&artifactHint=pawn
```

## Notes

- The Python backend stores generation request metadata and saved workspaces under `samples/sam3d_workspace/server/data/`.
- The mock backend returns a stable asset contract with `assetId`, `glbUrl`, `thumbnailUrl`, `latentHandle`, and `metadata.prompt`.
- This keeps the frontend aligned with the intended SAM3D server contract before the real backend exists.
