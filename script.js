// Full client-side implementation that:
// - loads a TTF/OTF via upload or URL (or default)
// - uses opentype.js to get glyph paths
// - converts glyph paths to THREE.Shape
// - extrudes two meshes: bottom (thick) with base plate, and top (thin)
// - shows preview and produces downloadable STL files (ASCII)
// - optionally zips them together

// Configuration / DOM
const textInput = document.getElementById('textInput');
const fontFileInput = document.getElementById('fontFile');
const fontUrlInput = document.getElementById('fontUrl');
const fontSizeInput = document.getElementById('fontSize');
const bottomThicknessInput = document.getElementById('bottomThickness');
const topThicknessInput = document.getElementById('topThickness');
const basePlateThicknessInput = document.getElementById('basePlateThickness');
const scaleMultiplierInput = document.getElementById('scaleMultiplier');

const loadDefaultBtn = document.getElementById('loadDefaultFont');
const createBtn = document.getElementById('createBtn');
const downloadAllBtn = document.getElementById('downloadAllBtn');
const messages = document.getElementById('messages');
const downloads = document.getElementById('downloads');

let loadedFont = null;
let loadedFontName = null;
let lastGenerated = { top: null, bottom: null };

// Default font file (raw GitHub URL)
const DEFAULT_FONT_URL = 'https://raw.githubusercontent.com/google/fonts/main/apache/roboto/Roboto-Regular.ttf';

function setMessage(msg, isError = false) {
  messages.textContent = msg || '';
  messages.style.color = isError ? '#ffb4b4' : '';
}

// Load default font
loadDefaultBtn.addEventListener('click', () => {
  fontUrlInput.value = DEFAULT_FONT_URL;
  setMessage('Default font URL set. Click Create STLs to load and generate.');
});

// Handle file upload
fontFileInput.addEventListener('change', (ev) => {
  const f = ev.target.files && ev.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      loadedFont = opentype.parse(reader.result);
      loadedFontName = f.name;
      setMessage('Font file loaded: ' + f.name);
    } catch (err) {
      console.error(err);
      setMessage('Failed to parse font file.', true);
    }
  };
  reader.readAsArrayBuffer(f);
});

// Utility: load font (from uploaded parsed font or url)
async function loadFontIfNeeded() {
  if (loadedFont) return loadedFont;
  const url = fontUrlInput.value.trim();
  if (!url) {
    setMessage('No font loaded or provided. Using default font URL.');
    return await new Promise((res, rej) => {
      opentype.load(DEFAULT_FONT_URL, (err, font) => {
        if (err) { setMessage('Failed to load default font: ' + err.message, true); rej(err); }
        else { loadedFont = font; loadedFontName = 'Default Roboto'; res(font); }
      });
    });
  }
  return await new Promise((res, rej) => {
    setMessage('Loading font from URL...');
    opentype.load(url, (err, font) => {
      if (err) { setMessage('Failed to load font: ' + err.message, true); rej(err); }
      else { loadedFont = font; loadedFontName = url; setMessage('Font loaded: ' + url); res(font); }
    });
  });
}

// THREE.js scene setup
let scene, camera, renderer, controls;
function initThree() {
  const container = document.getElementById('viewer');
  // clear
  while (container.firstChild) container.removeChild(container.firstChild);

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x07101b);

  const width = container.clientWidth;
  const height = container.clientHeight;

  camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 10000);
  camera.position.set(0, -200, 400);
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(width, height);
  container.appendChild(renderer.domElement);

  controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.target.set(0, 0, 0);

  const light1 = new THREE.DirectionalLight(0xffffff, 0.9);
  light1.position.set(0.5, 1, 0.75);
  scene.add(light1);
  scene.add(new THREE.AmbientLight(0xffffff, 0.2));

  window.addEventListener('resize', onWindowResize);
  animate();
}

function onWindowResize() {
  const container = document.getElementById('viewer');
  if (!container) return;
  camera.aspect = container.clientWidth / container.clientHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(container.clientWidth, container.clientHeight);
}

function animate() {
  requestAnimationFrame(animate);
  if (controls) controls.update();
  if (renderer) renderer.render(scene, camera);
}

// Convert opentype path to THREE.Shape (handles curves)
function pathToShapes(path, fontScale) {
  // path.commands is an array of {type: 'M'|'L'|'C'|'Q'|'Z', x, y, x1, y1, ...}
  const shapes = [];
  let currentShape = null;
  path.commands.forEach(cmd => {
    const type = cmd.type;
    if (type === 'M') {
      currentShape = new THREE.Shape();
      currentShape.moveTo(cmd.x * fontScale, -cmd.y * fontScale);
      shapes.push(currentShape);
    } else if (type === 'L') {
      if (!currentShape) return;
      currentShape.lineTo(cmd.x * fontScale, -cmd.y * fontScale);
    } else if (type === 'C') {
      if (!currentShape) return;
      currentShape.bezierCurveTo(
        cmd.x1 * fontScale, -cmd.y1 * fontScale,
        cmd.x2 * fontScale, -cmd.y2 * fontScale,
        cmd.x * fontScale, -cmd.y * fontScale
      );
    } else if (type === 'Q') {
      if (!currentShape) return;
      currentShape.quadraticCurveTo(
        cmd.x1 * fontScale, -cmd.y1 * fontScale,
        cmd.x * fontScale, -cmd.y * fontScale
      );
    } else if (type === 'Z') {
      if (!currentShape) return;
      currentShape.closePath();
    }
  });
  return shapes;
}

// Build shapes for full text (handles glyph positioning)
function buildTextShapes(font, text, fontSize) {
  const fontScale = 1 / font.unitsPerEm * fontSize;
  let x = 0;
  const allShapes = [];
  for (const ch of text) {
    const glyph = font.charToGlyph(ch);
    const glyphPath = glyph.getPath(x, 0, fontSize);
    const shapes = pathToShapes(glyphPath, 1); // path already in px size because getPath used fontSize
    // getPath returns absolute positions already positioned at x offset
    shapes.forEach(s => allShapes.push(s));
    x += glyph.advanceWidth * fontScale;
  }
  return allShapes;
}

// Create extruded meshes for top and bottom
function createMeshesFromShapes(shapes, options) {
  // shapes: array of THREE.Shape (may include holes as children if they were created closed)
  // options: {bottomThickness, topThickness, basePlateThickness, scaleMultiplier}
  const { bottomThickness, topThickness, basePlateThickness, scaleMultiplier } = options;

  // Group to compute bounds / center
  const group = new THREE.Group();

  // Create bottom walls (extruded shapes) on top of base plate
  const extrudeSettingsBottom = { depth: bottomThickness, bevelEnabled: false, steps: 1 };
  const bottomMaterial = new THREE.MeshStandardMaterial({ color: 0x000000 });
  const bottomGroup = new THREE.Group();
  shapes.forEach(shape => {
    const geom = new THREE.ExtrudeGeometry(shape, extrudeSettingsBottom);
    geom.computeBoundingBox();
    const mesh = new THREE.Mesh(geom, bottomMaterial);
    bottomGroup.add(mesh);
  });

  // Create base plate (a thin rectangle covering bounding box of shapes)
  // Determine bounds
  const allBoxes = [];
  bottomGroup.children.forEach(m => {
    m.geometry.computeBoundingBox();
    allBoxes.push(m.geometry.boundingBox);
  });

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  if (allBoxes.length === 0) {
    minX = -10; minY = -10; maxX = 10; maxY = 10;
  } else {
    allBoxes.forEach(b => {
      minX = Math.min(minX, b.min.x);
      minY = Math.min(minY, b.min.y);
      maxX = Math.max(maxX, b.max.x);
      maxY = Math.max(maxY, b.max.y);
    });
  }
  // create base plate as simple box
  const plateWidth = (maxX - minX) * scaleMultiplier + 8; // small margin
  const plateDepth = (maxY - minY) * scaleMultiplier + 8;
  const plateGeom = new THREE.BoxGeometry(plateWidth, plateDepth, basePlateThickness);
  const plateMat = new THREE.MeshStandardMaterial({ color: 0x101010 });
  const plate = new THREE.Mesh(plateGeom, plateMat);
  // center plate under shapes and lower slightly
  plate.rotation.x = Math.PI / 2;
  // x,y plane mapping: We used shapes' coordinates as X horizontal and Y vertical (inverted y)
  // three box is created centered at origin; shift so plate top aligns with z = 0
  plate.position.set((minX + maxX) / 2, -(minY + maxY) / 2, -basePlateThickness / 2);

  // shift bottomGroup so they sit on top of plate
  // extruded shapes were created with z from 0 to bottomThickness; we will place them such that bottom of extrude sits on plate top (z = basePlateThickness / 2)
  bottomGroup.children.forEach(m => {
    m.position.set(0, 0, basePlateThickness / 2);
  });

  // create final bottom mesh group
  const bottomFinal = new THREE.Group();
  bottomFinal.add(plate);
  bottomFinal.add(bottomGroup);

  // Top: thin extrude of same shapes (top cover), placed on top of bottom walls
  const extrudeSettingsTop = { depth: topThickness, bevelEnabled: false, steps: 1 };
  const topMaterial = new THREE.MeshStandardMaterial({ color: 0xf8f8f8, opacity: 0.95, transparent: true });
  const topGroup = new THREE.Group();
  shapes.forEach(shape => {
    const geom = new THREE.ExtrudeGeometry(shape, extrudeSettingsTop);
    const mesh = new THREE.Mesh(geom, topMaterial);
    // place top on top of walls: walls' top z coordinate = basePlateThickness + bottomThickness
    mesh.position.set(0, 0, basePlateThickness + bottomThickness);
    topGroup.add(mesh);
  });

  // Apply scaleMultiplier if not 1
  if (scaleMultiplier !== 1) {
    const s = scaleMultiplier;
    bottomFinal.scale.set(s, s, s);
    topGroup.scale.set(s, s, s);
  }

  // Center objects at origin (compute bounding box and center)
  const box = new THREE.Box3().setFromObject(bottomFinal);
  box.union(new THREE.Box3().setFromObject(topGroup));
  const center = box.getCenter(new THREE.Vector3());
  // move groups so center is at origin
  bottomFinal.position.sub(center);
  topGroup.position.sub(center);

  // return
  return { bottom: bottomFinal, top: topGroup };
}

// Export mesh (THREE.Object3D) to STL (ASCII)
function exportToSTL(sceneObject, name) {
  const exporter = new THREE.STLExporter();
  const stlString = exporter.parse(sceneObject, { binary: false });
  const blob = new Blob([stlString], { type: 'model/stl' });
  const url = URL.createObjectURL(blob);
  return { filename: name, blob, url };
}

// Create and show in preview, then provide download links
async function createAndExport() {
  try {
    createBtn.disabled = true;
    setMessage('Preparing font and shapes...');
    const font = await loadFontIfNeeded();
    const text = textInput.value || 'LED';
    if (!text) { setMessage('Please enter text.', true); createBtn.disabled = false; return; }
    const fontSize = parseFloat(fontSizeInput.value) || 200;
    const bottomThickness = parseFloat(bottomThicknessInput.value) || 12;
    const topThickness = parseFloat(topThicknessInput.value) || 2;
    const basePlateThickness = parseFloat(basePlateThicknessInput.value) || 1.5;
    const scaleMultiplier = parseFloat(scaleMultiplierInput.value) || 1;

    setMessage('Building shapes from text...');
    // Build shapes using opentype char positioning
    // Important: use glyph.getPath(x, y, fontSize) to get absolute positions, then convert to THREE shapes
    // We'll iterate glyphs and append shapes, tracking x position with advanceWidth
    const fontScale = 1 / font.unitsPerEm * fontSize;
    let x = 0;
    const shapes = [];
    for (const ch of text) {
      const glyph = font.charToGlyph(ch);
      const glyphPath = glyph.getPath(x, 0, fontSize);
      // Convert path commands
      const localShapes = pathToShapes(glyphPath, 1);
      // Add shapes to array
      localShapes.forEach(s => shapes.push(s));
      x += glyph.advanceWidth * fontScale;
    }

    if (shapes.length === 0) {
      setMessage('No shapes generated from text (empty input or unsupported glyphs).', true);
      createBtn.disabled = false;
      return;
    }

    setMessage('Initializing preview (Three.js)...');
    initThree();

    setMessage('Creating meshes...');
    const meshes = createMeshesFromShapes(shapes, {
      bottomThickness,
      topThickness,
      basePlateThickness,
      scaleMultiplier
    });

    // Add to scene for preview
    scene.add(meshes.bottom);
    scene.add(meshes.top);

    // adjust camera to fit
    const bbox = new THREE.Box3().setFromObject(meshes.bottom);
    bbox.union(new THREE.Box3().setFromObject(meshes.top));
    const size = bbox.getSize(new THREE.Vector3());
    const center = bbox.getCenter(new THREE.Vector3());
    controls.target.copy(center);
    camera.position.set(center.x + size.x * 1.2, center.y - size.y * 1.2, center.z + Math.max(size.x, size.y) * 1.2);
    camera.lookAt(center);

    // Export
    setMessage('Exporting STLs...');
    const bottomExport = exportToSTL(meshes.bottom, 'bottom.stl');
    const topExport = exportToSTL(meshes.top, 'top.stl');

    // Create download links
    downloads.innerHTML = '';
    const aTop = document.createElement('a');
    aTop.href = topExport.url;
    aTop.download = topExport.filename;
    aTop.textContent = 'Download top (thin cover) - top.stl';
    downloads.appendChild(aTop);

    const aBottom = document.createElement('a');
    aBottom.href = bottomExport.url;
    aBottom.download = bottomExport.filename;
    aBottom.textContent = 'Download bottom (base) - bottom.stl';
    downloads.appendChild(aBottom);

    // Offer zip
    downloadAllBtn.disabled = false;
    lastGenerated.top = topExport;
    lastGenerated.bottom = bottomExport;

    setMessage('Done. Preview shown and STL download links ready.');
  } catch (err) {
    console.error(err);
    setMessage('Error: ' + (err.message || err), true);
  } finally {
    createBtn.disabled = false;
  }
}

createBtn.addEventListener('click', async () => {
  await createAndExport();
});

downloadAllBtn.addEventListener('click', async () => {
  if (!lastGenerated.top || !lastGenerated.bottom) return;
  downloadAllBtn.disabled = true;
  setMessage('Creating zip...');
  const zip = new JSZip();
  zip.file(lastGenerated.top.filename, lastGenerated.top.blob);
  zip.file(lastGenerated.bottom.filename, lastGenerated.bottom.blob);
  const content = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(content);
  const a = document.createElement('a');
  a.href = url;
  a.download = '3d-text-stls.zip';
  a.click();
  setMessage('Zip ready and downloaded (or will prompt).');
  downloadAllBtn.disabled = false;
});

// On page load, initialize preview
window.addEventListener('load', () => {
  setMessage('Ready. Enter text, optionally upload a font or set a font URL, then click "Create STLs".');
  initThree();
});