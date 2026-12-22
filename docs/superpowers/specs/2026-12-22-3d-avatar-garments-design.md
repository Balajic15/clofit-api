# CloFit 3D: reusable shopper avatars and garment models

Date: 2026-12-22. Status: draft for approval.

> **Amendment (2026-12-22): GPU host.** The owner wants no card on file, so the GPU host is a **free Hugging Face ZeroGPU Space** owned by the owner's Hugging Face account, not Modal. Modal is removed from the code and docs. What changes:
> - The worker runs as a Gradio app in the Space (`worker3d/space/`). The dispatcher queues each job on the Space's API (`hfSpaceWorker`), signed as before, with the owner's HF token so GPU time counts against that account.
> - Free accounts get about 5 GPU minutes a day. A daily counter (`GPU_DAILY_SECONDS`, default 270) stops new avatars when it's used up ("try again tomorrow"), and garment models wait for the next day. Fits use no GPU and are not limited.
> - The Space is public: its code is visible, its secrets are not, and every job is signed. It sleeps when idle, so the first job after a quiet spell starts slower.
> - Compiled GPU parts (CuMesh, FlexGEMM, o-voxel) are built by us for the Space's Python and CUDA versions; no third-party binaries and no nvdiffrast.
> - The monthly money budget stays in the code for paid hosts later; for a Space the price per second is 0.

## Intent

A shopper uploads one whole-body photo. A 3D version of that person is built in the background. They can then
turn it all the way round, zoom in and out, and switch between garments. Each switch only changes the clothes;
the person is built once. Each shop garment gets its 3D model once, when the shop adds it, and every shopper
reuses that model.

Why: so shoppers can judge fit and look from every side on their own body. Today's "3D" turns a flat try-on
picture into a model, and that is the thing being replaced. The 2D Photoroom try-on stays.

## Goals

- **Shopper avatar.** Built from one validated whole-body photo, in the background, with progress.
  - Keeps the person's proportions, pose, face, skin, hair and visible clothes as well as the models allow.
- **Garment model.** Made once per shop item, at registration, and stored as GLB plus metadata.
  - Optional back and side photos are used to paint those sides, so unseen detail isn't invented.
- **Fit.** The garment is fitted to the avatar using body proportions, pose and the chosen size. Each fit is
  cached per (avatar, garment, size).
- **Viewer.** The existing Three.js viewer gets:
  - full 360° turn, tilt and zoom;
  - instant garment switching;
  - a low-detail model first, then full detail.
- **Responsive.** No request ever waits on AI work.
  - Every heavy step is a background job, with an id, progress, retries, a timeout, recovery and caching.
  - The browser follows jobs by polling. SSE is optional later.
- **Separate heavy work.** AI work runs outside the Express API, in a GPU worker. One setting chooses where it
  runs: a free Hugging Face ZeroGPU Space now; any other GPU host later.
- **Free and licence-safe.**
  - Free, commercially usable software only.
  - No paid per-generation API as a required dependency.
- **Measured.** We measure and report:
  - time for each stage;
  - GPU and system memory;
  - visual quality;
  - 360° consistency;
  - failure recovery;
  - cost per job.

## Non-goals

- A scan-accurate or photoreal 3D twin. One photo cannot show the back; the model infers it, and we say so.
- Animation, walking, or changing pose after the avatar is built.
- Live camera. **Never use getUserMedia.** Uploaded photos only, as today. The shop's add-item page keeps its
  `capture` file input, which opens the phone's camera app for a still photo.
- Replacing anything that works today: login, shops, inventory, orders, the Photoroom 2D try-on and the 2D rail
  try-on.

## Anti-goals (failure even if it "works")

- A slow, blocking screen, or the Express API slowing down because of AI work.
- The live site down or broken when the GPU worker is cold, down or out of budget. In that case the shopper
  gets the 2D try-on.
- A surprise bill. A hard monthly budget switches 3D off before it runs past the host's free allowance (a daily GPU-seconds limit on the free Space).
- A shopper's avatar or photo kept longer than the visit, or used for anything else.
- Shipping any model, checkpoint or library whose licence forbids commercial use.

## Constraints (measured 2026-12-22)

- **Dev laptop:** i5-1335U, 7.7 GB RAM, Intel Iris Xe, no CUDA. It cannot run the GPU models at all.
- **AWS Lightsail main API:** 2 vCPU, 1.9 GB RAM (about 1.2 GB free), no GPU. Only the API and the job
  dispatcher (a separate small Node process) run there; no model runs on this box.
- **GPU host:** a free Hugging Face ZeroGPU Space (about 5 GPU minutes a day, no card). See the amendment above.
  - L4 24 GB costs about $0.000206–0.000222 a second (about $0.75–0.80 an hour), roughly 37–40 GPU-hours a month.
  - Bills by the second and scales to zero.
  - Cold start is about 30–90 s, to be measured.
  - The user creates the account and puts the token in `.env`. I never handle it.
- **TRELLIS.2** officially needs 24 GB of GPU memory. Anything smaller rules it out, so the target card is L4
  24 GB (A10 is a fallback).
- **Redis** (URL supplied by the user, stored only as `REDIS_URL` in `.env` and `/etc/clofit/api.env`) holds the
  BullMQ queue. It must use `maxmemory-policy noeviction`. If it's a free hosted tier with a command limit
  (Upstash, for example), BullMQ's polling counts against it: set `drainDelay` and `stalledInterval` to keep
  idle traffic low, and measure it.
- **MongoDB Atlas** holds the asset records, the job records the browser reads, and the files.
  - The cluster tier is unknown. If it is the free M0 (512 MB), it fits only around 100 garment models.
  - The plan checks the tier first. If space is short, assets go to object storage (S3 or R2) behind the same
    asset URL.
- **Secrets:** the same rules as before.
  - Keys live only in `.env` or `/etc/clofit/api.env`. They never appear in logs or the web app.
  - The worker token is a separate HMAC secret.

## Licences (checked 2026-12-22 on the repos' own LICENSE files)

| Part | Use | Licence | Commercial? |
|---|---|---|---|
| MediaPipe Pose | landmarks, whole-body check (browser today; worker too) | Apache-2.0 | yes |
| SAM 2 (facebookresearch/sam2) | person and garment masks, prompted by landmarks | Apache-2.0 | yes |
| SAM 3D Body (facebookresearch/sam-3d-body) | body shape, pose and camera from the photo | SAM License (Nov 2025) | yes, royalty-free; no military, weapons, nuclear or espionage use; keep the licence text with copies |
| MHR body model (facebookresearch/MHR) | the rigged body the avatar is built on | Apache-2.0 | yes |
| DINOv3 (backbone used by SAM 3D Body and TRELLIS.2) | image features | DINOv3 License (custom, Aug 2025) | yes, with use restrictions; gated download where the user accepts the terms |
| TRELLIS.2-4B (microsoft/TRELLIS.2) | textured 3D surface of the person and the garment | MIT | yes |
| nvdiffrast (used by TRELLIS.2's GLB texture baking) | texture baking | NVIDIA Source Code License (1-Way Commercial): research or evaluation only | **no**: TRELLIS.2's `to_glb` must not be used. We write our own bake (see Approach) |
| nvdiffrec (TRELLIS.2 PBR renderer) | preview rendering only | NVIDIA licence | **no**: not installed |
| CuMesh, FlexGEMM, o-voxel (TRELLIS.2 deps) | mesh extraction | licences to confirm in the spike before use | must be checked |
| Blender (bpy) | clean-up, decimation, fitting (shrinkwrap and cloth), GLB export | GPL-3 (used as a tool; our code isn't linked into it) | yes |
| trimesh, xatlas, meshoptimizer/gltfpack | mesh utilities, UV unwrap, GLB compression | MIT | yes |
| Three.js | viewer (existing) | MIT | yes |

Rejected for licence reasons:
- SMPL, SMPL-X and everything built on them: PIFuHD, ICON, ECON, 4DHumans/HMR2, PSHuman, LHM.
- Anny's SMPL-X topology option.
- Hunyuan3D, whose Tencent licence isn't permissive.
- InstantMesh: the code is Apache-2.0, but the licence of its Zero123++ weights couldn't be confirmed.

## Approaches considered

- **A. GPU only during jobs, on a free host's allowance (chosen by the user; Modal first, then a free Hugging Face ZeroGPU Space, see the amendment).**
  - Pay per second, nothing when idle.
  - The cold-start wait is hidden by warming the worker when the try-on page opens.
- **B. Always-on GPU server** (AWS g6.xlarge or RunPod). No cold start, but about $290–580 a month. Rejected on
  cost.
- **C. CPU only** (a parametric body plus a projected photo). Free, but it gives a mannequin-like look. The user
  chose the detailed GPU version instead.

**Queue: BullMQ on Redis** (the user asked for BullMQ or Celery and will supply the Redis URL; BullMQ is my
pick between the two). Celery needs long-running Python consumers. On a serverless GPU host those would keep GPU containers
alive, and so billing, or would have to sit on the 1.9 GB server. A BullMQ `Worker` is a small Node process
that only dispatches to the GPU worker and waits, so the GPU still scales to zero. BullMQ gives job ids,
progress, attempts with exponential backoff, stalled-job recovery, concurrency limits and rate limiting.
Today's 2D Photoroom jobs stay on their existing Mongo queue: they work, so they are left alone.

## Design

### Pieces

```
Browser (Angular) ──HTTPS──▶ Express API (Lightsail; Render backup)
                               │  Mongo: jobs3d (browser view), avatars, garmentAssets, fits, files
                               │  adds jobs ──▶ Redis (BullMQ queues: garment3d, avatar, fit)
                               ▼
                       clofit-dispatch (separate Node process, BullMQ Worker; systemd service)
                               │  POST to the GPU worker, waits for its callbacks, updates progress
                               ▼
                       GPU worker (Hugging Face Space now, any GPU host later)
                         POST /run   {jobId, kind, inputs: signed URLs, callback URL}
                         GET  /healthz, POST /warm
                         ─▶ pulls inputs from the API, runs the pipeline, posts progress + results back
```

- **Worker container:**
  - Lives in `api/worker3d/`: Python 3.11, a Dockerfile and a FastAPI app.
  - The worker runs in the Hugging Face Space through `worker3d/space/app.py` (Gradio, `@spaces.GPU` on GPU stages),
    or on any GPU box with `docker run`.
  - The Express side only knows `WORKER_URL` and `WORKER_TOKEN`.
- **The worker never sees the database.**
  - It downloads inputs from the API with HMAC-signed requests (the same token as its callbacks).
  - It uploads progress and results to `POST /v1/worker/jobs/:id/{progress,result,fail}`, signed with HMAC
    (`WORKER_TOKEN`).
- **Dispatcher (`clofit-dispatch`, its own process and systemd service, separate from the API):**
  - A BullMQ `Worker` on the three queues. The API only adds jobs (`Queue.add`, with `jobId` = the Mongo job
    id, so a repeated tap doesn't add twice) and reads status from Mongo.
  - For each job: sends it to the GPU worker (returns at once; the worker answers 202), then waits for the
    worker's callbacks. The API's callback route writes progress to Mongo and to `job.updateProgress`.
  - Concurrency: 2 GPU jobs, plus more for cheap `fit` jobs. The budget is checked before each dispatch.
  - Attempts: 3, with exponential backoff (10 s, then 60 s). A job with no progress for 3 minutes counts as
    failed and is retried.
  - If the dispatcher crashes, BullMQ's stalled-job check hands the job to the next run. The GPU worker's
    result callback is idempotent, so a duplicate run is safe.
  - Runs on the AWS server. The Render backup API can add jobs to the same Redis, and the AWS dispatcher
    runs them.
- **Local development:** a CPU stand-in worker (same HTTP contract) returns small sample GLBs after a delay. The
  whole flow then runs and is tested on the laptop without a GPU.

### Jobs

| kind | input | output | cached by |
|---|---|---|---|
| `garment3d` | front cut-out (existing) + optional back and side photos + spec (type, size chart) | `garment.glb` (low and full detail), metadata (type, real measurements, front/back/side used) | garment id + photo hashes: made once, rebuilt only when the photos change |
| `avatar` | person photo + optional height | `avatar.glb` (low and full detail), `body.json` (MHR shape and pose, measurements, body-part label per vertex) | sha256 of the photo, for the visit |
| `fit` | avatar + garment asset + size | `fit.glb` (the garment shaped to this body) | (avatar, garment, size) |

- **Job record:**
  - status, stage and progress 0–100;
  - attempts, lease, error code;
  - GPU-seconds used;
  - timings for each stage.
- **Stages for the shopper:** "Reading your photo", "Building your shape", "Adding detail", "Finishing".

### Garment pipeline (`garment3d`)

1. Masks from SAM 2 for each photo, prompted by the existing cut-out or a box. The background is removed.
2. TRELLIS.2 builds the 3D shape from the front photo.
3. **Our own texture bake**, without nvdiffrast:
   - xatlas UV unwrap;
   - colour sampled from TRELLIS.2's voxel field;
   - the back and side photos projected onto the matching faces where given, so the photo wins over the guess;
   - baked in Blender or a small torch rasteriser that we write.
4. Blender clean-up:
   - keep the outer shell;
   - scale to the size chart's real measurements;
   - align to a standard MHR body in A-pose;
   - transfer skin weights from the nearest body vertices, so the garment can follow any body;
   - decimate to two levels of detail.
5. gltfpack (meshopt + WebP textures). Target: ≤3 MB at full detail, ≤600 KB at low detail.

- **Store:** asset files plus a `garmentAssets` record: status, version, metadata, timings.
- **Shop page:**
  - "Add back photo" and "Add side photo" (both optional).
  - A status line: "3D model: being made / ready / couldn't be made (retry)".

### Avatar pipeline (`avatar`)

1. MediaPipe landmarks (the whole-body check already runs in the browser and runs again here) and a SAM 2
   person mask.
2. SAM 3D Body gives MHR shape, pose and camera. Optional height sets the true scale; without it, an average
   height is assumed and labelled.
3. TRELLIS.2 builds the textured surface of the person: face, hair, skin and their own clothes. The back is
   inferred.
4. Align the TRELLIS.2 surface to the MHR body (landmarks + ICP). Label each surface vertex with its body part
   (torso, arms, legs, head, hands, feet) from the nearest MHR vertex.
5. Our own bake, then gltfpack. A low-detail model is uploaded first so the viewer can show it early; full
   detail follows.

### Fit (`fit`)

Runs on the Space's CPU, outside `@spaces.GPU`, so it uses none of the daily GPU allowance.

- Pose and shape the garment's skin weights to this shopper's MHR body.
- Scale it by the chosen size against the body's measurements.
- Push it out of collisions with a short Blender shrinkwrap and cloth settle.
- Report areas where it's tight or loose.
- Output `fit.glb`.

Fits for the first garment are queued as soon as the avatar is ready, along with the garment the shopper is
viewing.

### Viewer (extends `web/src/app/spin/model-viewer.ts`)

- Loads the avatar GLB, then layers `fit.glb`.
- Hides the avatar's own clothing where the new garment covers it, using the body-part labels: a top hides the
  torso and upper arms; trousers hide the legs.
- Switching garments only swaps the garment layer, so it's instant when the fit is cached. Otherwise the current
  garment stays and a small "fitting" note shows until the new fit lands.
- Changes to the viewer:
  - tilt limit widened so the model can be inspected from above and below;
  - zoom up to 3×;
  - double-tap to reset;
  - full 360°, as today.
- **Preview while waiting:** the shopper's own photo with the stage and progress. The low-detail avatar fades
  in, then full detail.

### Shopper flow

- **Entry points:** the rail, `/own`, and shop items get "See it in 3D" next to the 2D result.
- **Start:** the photo check passes, the avatar job starts, and the worker gets a warm-up call as soon as the
  try-on page opens.
- **Consent:** the existing inline box gains one line: photos go to CloFit's GPU provider (Hugging Face) to build
  the 3D model, and are deleted after the visit. The privacy policy is updated to match.
- **Deletion:** "Remove my photo and finish" deletes the photo, avatar and fits. Otherwise they are deleted
  2 hours after last use, by a TTL index.
- **3D unavailable** (budget used, worker down or a job failed): the shopper sees the 2D try-on with a note,
  never a dead end.

### Budget and limits

- **Daily allowance:** `avatar` and `garment3d` jobs reuse today's `reserve()` daily allowance.
- **Monthly cap:** GPU-seconds are added up per month. Above `GPU_MONTHLY_USD_CAP` (default $25), new avatar
  jobs stop and shoppers get 2D.
- **Who can start what:**
  - Garment jobs: shop owners only.
  - Avatar jobs: logged-in shoppers, rate-limited per user.

## Delivery order (each step usable, tested and committed)

0. **Spike (throwaway, on the Hugging Face Space):**
   - Run SAM 3D Body + TRELLIS.2 on the test photos (`hf-person0.png`, `standing-full.png`) and
     `kurta-product.webp`.
   - Measure cold start, time per stage, peak VRAM and RAM, and cost per job.
   - Look at 360° renders.
   - Confirm the CuMesh, FlexGEMM and o-voxel licences and our own bake.
   - Show the user the GLBs and numbers: go or no-go on quality before building further.
1. **Plumbing:**
   - job kinds;
   - BullMQ queues and the `clofit-dispatch` service;
   - worker HTTP contract;
   - signed URLs and HMAC callbacks;
   - budget;
   - CPU stand-in worker;
   - API tests, including failure recovery (worker dies mid-job, lease expiry, retry, cancel).
2. **Garment pipeline:** in the worker, plus the shop page's back and side photos and the status line.
3. **Avatar pipeline:** in the worker, plus the shopper flow, consent text and deletion.
4. **Fit + viewer:** layering, switching and progressive loading; responsive at 375 px.
5. **Measure and report:**
   - timings, memory and cost;
   - quality and 360° checks on real photos;
   - failure drills;
   - final licence table;
   - infrastructure notes;
   - deploy (the API to AWS as usual; the worker to the Hugging Face Space).

## Left to the builder

- Exact Blender steps for shrinkwrap and cloth, the decimation targets, and the ICP details.
- Whether progress uses SSE or stays on polling. Polling every 1.5 s is the default.
- Where asset files live once the Atlas tier is known: GridFS or object storage.
- Whether TRELLIS.2's multi-image mode, if any, beats projecting the back and side photos.

## Risks

- **Garment models from TRELLIS.2 may be solid shells, not wearable cloth.** Fitting may look stiff on tight
  garments. The spike checks this first.
- **Identity:** the face is only as good as TRELLIS.2 at full-body scale, where a face is small in the photo.
  The fallback is projecting the photo's face onto the front of the head.
- **Cold starts and heavy models (about 10+ GB of weights)** may make the first job of the day slow. Fixes: a
  the Space's disk cache for the weights, and warm-up on page open.
- **The $30 of credit may cover fewer jobs than estimated.** The spike measures the real cost per job before
  anything ships.
