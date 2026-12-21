// Counts, then full-row IDs and basis offsets padded to a vector boundary.
// The payload holds complete instances, position changes and shared bases.
@group(0) @binding(0) var<storage,read> updates: array<vec4u>;
@group(0) @binding(1) var<storage,read_write> poses: array<vec4u>;

@compute @workgroup_size(64)
fn scatter(@builtin(global_invocation_id) gid: vec3u) {
    let i = gid.x;
    let count = updates[0];
    if (i >= count.x + count.y + count.z) { return; }
    let first = 1u + (count.x + count.z + 3u) / 4u;
    if (i < count.x) {
        let row = updates[1u + i / 4u][i % 4u];
        let base = first + 5u * i;
        for (var k = 0u; k < 5u; k++) {
            poses[5u * row + k] = updates[base + k];
        }
        return;
    }
    let delta = updates[first + 5u * count.x + i - count.x];
    let dest = 5u * delta.x;
    if (i < count.x + count.z) {
        let base = updates[1u + i / 4u][i % 4u];
        poses[dest] = updates[base];
        poses[dest + 1u] = updates[base + 1u];
        poses[dest + 2u] = updates[base + 2u];
    }
    poses[dest + 3u] = vec4u(delta.yzw, bitcast<u32>(1.0));
}
