// Cache deformation inputs so a stationary skinned asset costs no vertex updates.
export function updatePose(part) {
  const source = part.source;
  const bones = source.isSkinnedMesh ? source.skeleton?.bones || [] : [];
  const morphs = source.morphTargetInfluences || [];
  if (!source.isSkinnedMesh && !morphs.length) return false;
  if (source.isSkinnedMesh) source.updateMatrixWorld(true);
  const size =
    morphs.length + bones.length * 16 + (source.isSkinnedMesh ? 32 : 0);
  const changedSize = !part.pose || part.pose.length !== size;
  if (changedSize) part.pose = new Float64Array(size);
  let changed = changedSize;
  let offset = 0;
  const save = (value) => {
    if (part.pose[offset] !== value) changed = true;
    part.pose[offset++] = value;
  };
  for (const value of morphs) save(value);
  if (source.isSkinnedMesh) {
    for (const value of source.bindMatrix.elements) save(value);
    for (const value of source.bindMatrixInverse.elements) save(value);
    for (const bone of bones)
      for (const value of bone.matrixWorld.elements) save(value);
  }
  return changed;
}
