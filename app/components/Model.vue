<template>
  <div
    ref="wrapper"
    class="model"
  >
    <canvas ref="modelCanvas" />
    <canvas ref="glyphCanvas" />
  </div>
</template>

<script setup>
import { useLayoutState } from '@/composables/useLayoutState.js'
import {
  Scene,
  PerspectiveCamera,
  WebGLRenderer,
  AmbientLight,
  Box3,
  Object3D,
  Vector3,
  WebGLRenderTarget,
  MeshNormalMaterial
} from 'three'

const props = defineProps({
  containerSize: {
    type: Number,
    required: true
  }
})

const state = useLayoutState()
const wrapper = useTemplateRef('wrapper')
const modelCanvas = useTemplateRef('modelCanvas')
const glyphCanvas = useTemplateRef('glyphCanvas')

const height = ref(null)
const width = ref(null)
const mouseX = ref(null)
const mouseY = ref(null)
const centerX = ref(null)
const centerY = ref(null)

let pivot
let scene
let camera
let renderer
let rafId
let frame = 0
let disposed = false

// ---- mask ----
const MASK_MAX_SIDE = 400 // px of the longest side
const normalMaterial = new MeshNormalMaterial()
let maskTarget
let maskBuffer
let maskCols
let maskRows

// ---- glyph layer ----
const CHARS = '悪魔モンスター絶望悲しみ愛する平和エントピ'.split('')
const MODEL_FONT = 10 // glyph size (px)
const MODEL_COL = 6 // px between drop columns
const PER_COL = 3 // drops per column
const SUBSTEPS = 2 // glyphs per drop per frame
const DEFLECT = 0.3 // sideways push along the surface
const MAX_SHIFT = 40 // max distance from the drop's own column (px)
const POOLING = 0.85 // slowdown on up-facing surfaces (0 to 1)
const FILL_RATIO = 0.1 // share of covered cells given a glyph per frame
const FILL_MAX = 900 // cap on fill glyphs per frame
const FADE = 0.25 // trail fade, higher = shorter trails

// light direction in view space (upper left, towards the viewer)
const L = [-0.4, 0.6, 0.7]
const Llen = Math.hypot(...L)
const [LX, LY, LZ] = L.map((v) => v / Llen)

// const palette = Array.from(
//   { length: 16 },
//   (_, i) => `hsl(150 90% ${25 + (i / 15) * 65}%)`
// )

// same family as the rain (#03A062 is roughly hsl(158 96% 32%))
const GLYPH_HUE = 158
const GLYPH_SAT = 95
const LIGHT_MIN = 8 // shadows
const LIGHT_MAX = 42 // highlights, just above the rain's own 32%

const palette = Array.from(
  { length: 16 },
  (_, i) =>
    `hsl(${GLYPH_HUE} ${GLYPH_SAT}% ${LIGHT_MIN + (i / 15) * (LIGHT_MAX - LIGHT_MIN)}%)`
)
const hit = { nx: 0, ny: 0, nz: 0, light: 0 }

let gctx
let silCanvas
let silCtx
let silImage
let covered // top-down indices of the mask cells covered by the model
let coveredCount = 0
let drops = []

const clamp = (v, min, max) => Math.min(Math.max(v, min), max)
const randomChar = () => CHARS[Math.floor(Math.random() * CHARS.length)]

function onMouseMove({ clientX, clientY }) {
  mouseX.value = (clientX / window.innerWidth) * 100
  mouseY.value = (clientY / window.innerHeight) * 100
}

onMounted(async () => {
  initSceneAndCamera()
  initMask()
  initGlyphs()
  const { model, gltfScene } = await loadModel()
  if (disposed) return // unmounted while the model was loading
  setPosition()
  setModelCenterAndPosition(model)
  insertModelInScene(model, gltfScene)

  animate()
})

onBeforeUnmount(() => {
  disposed = true
  cancelAnimationFrame(rafId)
  document.removeEventListener('mousemove', onMouseMove)
  maskTarget?.dispose()
  normalMaterial.dispose()
  renderer?.dispose()
})

function initMask() {
  const scale = Math.min(1, MASK_MAX_SIDE / Math.max(width.value, height.value))
  maskCols = Math.max(1, Math.round(width.value * scale))
  maskRows = Math.max(1, Math.round(height.value * scale))

  maskTarget = new WebGLRenderTarget(maskCols, maskRows)
  maskBuffer = new Uint8Array(maskCols * maskRows * 4)
}

// render the scene as normals into the small target, then read it back
function renderMask() {
  if (disposed) return

  const prevAlpha = renderer.getClearAlpha()
  renderer.setClearAlpha(0)

  scene.overrideMaterial = normalMaterial
  renderer.setRenderTarget(maskTarget)
  renderer.clear()
  renderer.render(scene, camera)
  renderer.setRenderTarget(null)
  scene.overrideMaterial = null

  renderer.setClearAlpha(prevAlpha)

  renderer.readRenderTargetPixels(
    maskTarget,
    0,
    0,
    maskCols,
    maskRows,
    maskBuffer
  )
}

// ---------------------------------------------------------- glyph layer

function initGlyphs() {
  const canvas = glyphCanvas.value
  canvas.width = width.value
  canvas.height = height.value
  gctx = canvas.getContext('2d')

  silCanvas = document.createElement('canvas')
  silCanvas.width = maskCols
  silCanvas.height = maskRows
  silCtx = silCanvas.getContext('2d')
  silImage = silCtx.createImageData(maskCols, maskRows)
  covered = new Uint32Array(maskCols * maskRows)

  const columns = Math.round(width.value / MODEL_COL)
  drops = []
  for (let c = 0; c < columns; c++) {
    for (let k = 0; k < PER_COL; k++) {
      const x0 = c * MODEL_COL
      drops.push({
        x0,
        x: x0,
        y: Math.random() * height.value,
        speed: 0.7 + Math.random() * 0.7
      })
    }
  }
}

// fills `hit` from the mask buffer index s (4 values per cell)
function readNormal(s) {
  hit.nx = (maskBuffer[s] / 255) * 2 - 1
  hit.ny = (maskBuffer[s + 1] / 255) * 2 - 1 // up
  hit.nz = (maskBuffer[s + 2] / 255) * 2 - 1 // towards the viewer

  const diffuse = Math.max(hit.nx * LX + hit.ny * LY + hit.nz * LZ, 0)
  const rim = (1 - Math.max(hit.nz, 0)) ** 2
  hit.light = Math.min(diffuse ** 1.2 + rim * 0.5, 1)
}

// normal under a point of the glyph canvas, false if outside the model
function sample(px, py, W, H) {
  const u = px / W
  const v = py / H
  if (u < 0 || u >= 1 || v < 0 || v >= 1) return false

  const mx = Math.floor(u * maskCols)
  const my = Math.floor(v * maskRows)
  const s = ((maskRows - 1 - my) * maskCols + mx) * 4 // WebGL origin is bottom-left
  if (maskBuffer[s + 3] === 0) return false

  readNormal(s)
  return true
}

// dark silhouette image + list of covered cells
function updateSilhouette() {
  const px = silImage.data
  coveredCount = 0

  for (let y = 0; y < maskRows; y++) {
    const srcRow = (maskRows - 1 - y) * maskCols
    for (let x = 0; x < maskCols; x++) {
      const d = (y * maskCols + x) * 4
      if (maskBuffer[(srcRow + x) * 4 + 3] > 0) {
        px[d] = 0
        px[d + 1] = 0
        px[d + 2] = 10
        px[d + 3] = 215
        covered[coveredCount++] = y * maskCols + x
      } else {
        px[d + 3] = 0
      }
    }
  }
  silCtx.putImageData(silImage, 0, 0)
}

function drawGlyphs() {
  const W = glyphCanvas.value.width
  const H = glyphCanvas.value.height

  updateSilhouette()

  // fade previous frame (trails)
  gctx.globalCompositeOperation = 'destination-out'
  gctx.fillStyle = `rgba(0, 0, 0, ${FADE})`
  gctx.fillRect(0, 0, W, H)
  gctx.globalCompositeOperation = 'source-over'

  gctx.font = `${MODEL_FONT}px arial`

  // ---- falling drops, bent by the surface ----
  for (const d of drops) {
    for (let s = 0; s < SUBSTEPS; s++) {
      const step = MODEL_FONT * 0.55 * d.speed

      if (sample(d.x + MODEL_FONT / 2, d.y - MODEL_FONT / 2, W, H)) {
        // slow down on up-facing surfaces, fall freely on vertical ones
        const flow = clamp(1 - hit.ny * hit.ny * POOLING, 0.15, 1)
        d.y += step * flow

        // slide along the surface slope
        d.x = clamp(
          d.x + hit.nx * MODEL_FONT * DEFLECT * 0.5,
          d.x0 - MAX_SHIFT,
          d.x0 + MAX_SHIFT
        )

        gctx.fillStyle = palette[Math.round(hit.light * 15)]
        gctx.fillText(randomChar(), d.x, d.y)
      } else {
        d.y += step
        d.x += (d.x0 - d.x) * 0.2 // ease back into the column
      }
    }

    if (d.y > H + MODEL_FONT) {
      d.y = -Math.random() * H * 0.3
      d.x = d.x0
    }
  }

  // ---- fill pass: random covered cells, density follows the lighting ----
  const n = Math.min(Math.floor(coveredCount * FILL_RATIO), FILL_MAX)
  for (let i = 0; i < n; i++) {
    const c = covered[Math.floor(Math.random() * coveredCount)]
    const cx = c % maskCols
    const cy = Math.floor(c / maskCols)

    readNormal(((maskRows - 1 - cy) * maskCols + cx) * 4)
    if (Math.random() > 0.25 + hit.light * 0.75) continue // dark areas stay sparse

    gctx.fillStyle = palette[Math.round(hit.light * 15)]
    gctx.fillText(
      randomChar(),
      ((cx + 0.5) / maskCols) * W - MODEL_FONT / 2 + hit.nx * MODEL_FONT * 0.4,
      ((cy + 0.5) / maskRows) * H + MODEL_FONT / 2
    )
  }

  // dark silhouette behind the glyphs, hides the original rain under the model
  gctx.globalCompositeOperation = 'destination-over'
  gctx.imageSmoothingEnabled = true
  gctx.drawImage(silCanvas, 0, 0, W, H)
  gctx.globalCompositeOperation = 'source-over'
}

// ------------------------------------------------------- your original logic

function insertModelInScene(model, gltfScene) {
  requestIdleCallback(() => {
    pivot.add(model)
    scene.add(pivot)
    scene.add(gltfScene)
  })
}

function setPosition() {
  pivot = new Object3D()

  if (state.value.isMobile) {
    pivot.position.set(0, -75, 0)
  } else {
    pivot.position.set(0, 0, -900)
  }

  document.addEventListener('mousemove', onMouseMove)
}

function animate() {
  if (disposed) return
  rafId = requestAnimationFrame(animate)

  const mobileMutations = () => {
    // Before the mask has been fully loaded
    if (pivot.position.y < 0) {
      pivot.position.set(0, pivot.position.y + 2, 0)
    }

    if (state.value.openedMenu) {
      pivot.rotation.y =
        pivot.rotation.y > Math.PI * 2 ? 0 : pivot.rotation.y + 0.025
      return
    }

    if (pivot.rotation.y <= Math.PI * 2 && pivot.rotation.y !== 0) {
      pivot.rotation.y =
        pivot.rotation.y + 0.1 * (Math.PI * 2 - pivot.rotation.y)
    } else if (pivot.rotation.y !== 0) {
      pivot.rotation.y = 0
    }
  }

  const desktopMutations = () => {
    // Before the mask has been fully loaded
    if (pivot.position.z < -100) {
      pivot.position.set(0, 0, pivot.position.z + 20)
    } else if (mouseX.value && mouseY.value && !state.value.isMobile) {
      computePivot()
    }
  }

  if (!state.value.isMobile) {
    desktopMutations()
  } else {
    mobileMutations()
  }

  // the model is never drawn, only its mask and the glyphs (~30 fps)
  if (frame++ % 2 === 0) {
    renderMask()
    drawGlyphs()
  }
}

function computePivot() {
  const destinationY = ((mouseX.value - centerX.value) / 100) * 1.2
  const destinationX = ((mouseY.value - centerY.value) / 100) * 1.2

  const maxDistance = 0.1

  if (pivot.rotation.y !== destinationY) {
    pivot.rotation.y = getDistance(pivot.rotation.y, destinationY)
  }
  if (pivot.rotation.x !== destinationX) {
    pivot.rotation.x = getDistance(pivot.rotation.x, destinationX)
  }

  function getDistance(position, destination) {
    const decrease = destination < position
    const diff = decrease ? position - destination : destination - position

    return diff > maxDistance
      ? decrease
        ? position - maxDistance
        : position + maxDistance
      : destination
  }
}

function initSceneAndCamera() {
  width.value = wrapper.value.clientWidth
  height.value = wrapper.value.clientHeight
  camera = new PerspectiveCamera(45, width.value / height.value, 0.1, 1000)
  scene = new Scene()
  renderer = new WebGLRenderer({
    antialias: false, // nothing visible is rendered anymore
    canvas: modelCanvas.value,
    alpha: true
  })

  camera.position.set(0, 0, 200)
  camera.lookAt(0, 0, 0)

  scene.add(new AmbientLight(0x9b9898, 6))

  // false: don't write inline px sizes, the CSS sizes the canvas
  renderer.setSize(width.value, height.value, false)
}

async function loadModel() {
  const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader')
  const loader = new GLTFLoader()
  const gltf = await loader.loadAsync('/models/samuraiMask/scene.gltf')

  return {
    model: gltf.scene.children[0],
    gltfScene: gltf.scene
  }
}

function setModelCenterAndPosition(model) {
  // Model position
  const box = new Box3().setFromObject(model)
  const { y } = box.getSize(new Vector3())
  model.position.set(0, -y, 0)

  // Model center
  const windowWith = window.innerWidth
  const windowHeight = window.innerHeight
  const centerOffsetY = height.value / 2 + 32
  const centerOffsetX =
    height.value / 2 + (windowWith - props.containerSize) / 2

  centerX.value = ((windowWith - centerOffsetX) / windowWith) * 100
  centerY.value = ((centerOffsetY + 300) / windowHeight) * 100
}
</script>

<style scoped lang="scss">
// your former canvas styles, now on the wrapper
.model {
  position: relative;
  width: 12rem;
  height: 100%;
  min-height: 10rem;
  left: 0;
  bottom: 2rem;
  pointer-events: none;

  @include tablet-landscape {
    position: absolute;
    width: 100%;
    height: 100%;
    bottom: 0;
  }
}

canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
</style>
