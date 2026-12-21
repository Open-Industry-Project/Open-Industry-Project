struct Draw {
    center: vec3f,
    half_size: vec3f,
    first_instance: u32,
}
struct Command {
    index_count: u32,
    count: atomic<u32>,
    first_index: u32,
    base_vertex: i32,
    first_instance: u32,
}
@group(0) @binding(1) var<storage, read> instances: array<Instance>;
@group(0) @binding(2) var<storage, read> draws: array<Draw>;
@group(0) @binding(3) var<storage, read> groups: array<u32>;
@group(0) @binding(4) var<storage, read_write> indirect: array<Command>;
@group(0) @binding(5) var<storage, read_write> visible: array<u32>;

struct Cap {
    center: vec3f,
    radius: f32,
}
struct Ends {
    pair: array<Cap, 2>,
    axis: vec3f,
    command: u32,
    half_length: vec2f,
    first: u32,
    mode: u32,
}
@group(0) @binding(13) var<storage, read> ends: array<Ends>;
const FITTING = 3u;

// Transform each clip plane to local space to account for scale and shear.
fn outside(p: vec4f, d: Draw) -> bool {
    return dot(p.xyz, d.center) + p.w < -dot(abs(p.xyz), d.half_size);
}
fn outside_frustum(m: mat4x4f, d: Draw) -> bool {
    return outside(m[3]+m[0],d) || outside(m[3]-m[0],d) ||
           outside(m[3]+m[1],d) || outside(m[3]-m[1],d) ||
           outside(m[2],d) || outside(m[3]-m[2],d);
}
fn sample_in(pixel: vec2f, radius: vec2f) -> bool {
    if (camera.raster.z == 1.) { return all(abs(fract(pixel) - vec2f(.5)) <= radius); }
    let dx = abs(fract(vec4f(pixel.x) + vec4f(.125,-.375,.375,-.125)) - vec4f(.5));
    let dy = abs(fract(vec4f(pixel.y) + vec4f(.375,.125,-.125,-.375)) - vec4f(.5));
    return any((dx <= vec4f(radius.x)) & (dy <= vec4f(radius.y)));
}
// Bound the change in x/w and y/w using the smallest w in the box.
// The mirror uses the same footprint with a coarser pixel threshold.
fn projected_span(m: mat4x4f, ndc: vec2f, r: vec3f) -> vec2f {
    return vec2f(dot(abs(m[0].xyz-ndc.x*m[3].xyz),r),
                 dot(abs(m[1].xyz-ndc.y*m[3].xyz),r)) * camera.raster.xy;
}

fn hits_sample(m: mat4x4f, d: Draw) -> bool {
    let c = vec4f(d.center,1.);
    let w = dot(m[3],c);
    let near = w - dot(abs(m[3].xyz), d.half_size);
    if (near <= 0.) { return true; }
    let ndc = vec2f(dot(m[0],c),dot(m[1],c))/w;
    let span = projected_span(m,ndc,d.half_size);
    if (all(span >= vec2f(near))) { return true; }
    // Pad for rasterization rounding.
    let radius = span * (.5/near) + vec2f(.01);
    let pixel = (ndc * vec2f(.5,-.5) + vec2f(.5)) * camera.raster.xy;
    return sample_in(pixel,radius);
}

fn extent(v: vec3f, e: Ends, j: u32) -> f32 {
    let along = dot(e.axis, v);
    let cylinder = e.half_length[j] * abs(along) + e.pair[j].radius * length(v - e.axis * along);
    if (e.command == 0u || e.mode == FITTING) {
        return min(cylinder, dot(abs(v), e.pair[1].center));
    }
    return cylinder;
}

// Below one pixel, each sample pattern has at most one candidate per
// offset. Diagonal support also excludes the corners outside a round end.
fn end_sample(pixel: vec2f, radius: vec2f, x: vec3f, y: vec3f, e: Ends, j: u32) -> bool {
    if (any(radius >= vec2f(.5))) { return sample_in(pixel, radius); }
    var dx = vec4f(fract(pixel.x) - .5);
    var dy = vec4f(fract(pixel.y) - .5);
    if (camera.raster.z != 1.) {
        dx = fract(vec4f(pixel.x) + vec4f(.125,-.375,.375,-.125)) - vec4f(.5);
        dy = fract(vec4f(pixel.y) + vec4f(.375,.125,-.125,-.375)) - vec4f(.5);
    }
    let inside = (abs(dx) <= vec4f(radius.x)) & (abs(dy) <= vec4f(radius.y));
    if (!any(inside)) { return false; }
    let a = extent(x+y,e,j) + .02;
    let b = extent(x-y,e,j) + .02;
    return any(inside & (abs(dx+dy) <= vec4f(a)) & (abs(dx-dy) <= vec4f(b)));
}

// Return zero for a miss, one for all faces or two for the reduced indices.
fn section(m: mat4x4f, e: Ends, j: u32) -> u32 {
    let c = vec4f(e.pair[j].center, 1.);
    let w = dot(m[3], c);
    let near = w - extent(m[3].xyz, e, j);
    if (near > 0.) {
        let ndc = vec2f(dot(m[0],c),dot(m[1],c)) / w;
        let span = vec2f(extent(m[0].xyz - ndc.x*m[3].xyz,e,j),
                         extent(m[1].xyz - ndc.y*m[3].xyz,e,j));
        let radius = span * (.5 / near) * camera.raster.xy + vec2f(.01);
        let pixel = (ndc * vec2f(.5,-.5) + vec2f(.5)) * camera.raster.xy;
        let x = (m[0].xyz - ndc.x*m[3].xyz) * (.5 * camera.raster.x / near);
        let y = (m[1].xyz - ndc.y*m[3].xyz) * (-.5 * camera.raster.y / near);
        if (!end_sample(pixel, radius, x, y, e, j)) { return 0u; }
        // The longest chord moves an inner vertex by at most 14% of
        // the radius. Keep the projected change below a fifth of a pixel.
        if (e.mode == 2u && all(radius < vec2f(1.25))) { return 2u; }
        if (e.mode == FITTING && all(radius < vec2f(.95))) { return 2u; }
    }
    return 1u;
}

fn submit_end(m: mat4x4f, e: Ends, j: u32, i: u32, count: u32) {
    var index = j;
    if (camera.cull == 1u && camera.raster.z > 0. && e.mode != 1u) {
        let level = section(m, e, j);
        if (level == 0u) { return; }
        if (level == 2u) { index += 2u; }
    }
    let slot = atomicAdd(&indirect[e.command + index].count, 1u);
    visible[e.first + count*index + slot] = i;
}

@compute @workgroup_size(64)
fn compact(@builtin(global_invocation_id) gid: vec3u) {
    let i = gid.x;
    if (i >= arrayLength(&groups)) { return; }
    if ((materials[i].flags & 0x20000000u) != 0u) { return; }
    if ((camera.cull & 4u) != 0u && (materials[i].flags & 512u) != 0u) { return; }
    if (camera.cull == 2u && (materials[i].flags & 8u) == 0u) { return; }
    // Empty cargo slots have zero opacity even with frustum culling off.
    if (instances[i].color.a <= 0.) { return; }
    let g = groups[i];
    let d = draws[g];
    let m = transpose(camera.vp * instances[i].model);
    if (camera.cull != 0u) {
        if (outside_frustum(m,d)) { return; }
        if (camera.raster.z > 0.) {
            let e = ends[g];
            if ((e.command == 0u || e.mode == FITTING) && e.pair[0].radius > 0. && e.mode != 1u) {
                let level = section(m,e,0u);
                if (level == 0u) { return; }
                if (level == 2u && camera.cull == 1u) {
                    let slot = atomicAdd(&indirect[e.command].count, 1u);
                    visible[e.first + slot] = i;
                    return;
                }
            } else if (!hits_sample(m,d)) { return; }
        }
    }
    let slot = atomicAdd(&indirect[g].count, 1u);
    visible[d.first_instance + slot] = i;
    if (ends[g].command != 0u && ends[g].mode != FITTING) {
        // Draw ranges are contiguous and partition all rows.
        var end = arrayLength(&groups);
        if (g+1u < arrayLength(&draws)) { end = draws[g+1u].first_instance; }
        let count = end - d.first_instance;
        submit_end(m, ends[g], 0u, i, count);
        submit_end(m, ends[g], 1u, i, count);
    }
}

@group(0) @binding(6) var<storage, read> materials: array<Material>;

struct Row {
    @location(5) index: u32,
}
fn instance_of(row: Row) -> Instance {
    return instances[row.index];
}
fn material_of(row: Row) -> Material {
    return materials[row.index];
}
fn submitted(clip: vec4f, row: Row) -> vec4f {
    return clip;
}

struct Selected {
    @location(1) index: u32,
    @location(2) tint: vec4f,
}
fn selected_instance(row: Selected) -> Instance {
    return instances[row.index];
}

// The source frustum omits offscreen objects that are visible from below.
// Reuse the instance and command scratch before culling the main view.
@compute @workgroup_size(64)
fn reflect_rows(@builtin(global_invocation_id) gid: vec3u) {
    let i = gid.x;
    if (i >= arrayLength(&groups)) { return; }
    let flags = materials[i].flags;
    if ((flags & (0x20000000u | 2u | 128u | 512u)) != 0u ||
        (flags & 0x14000000u) == 0x10000000u || instances[i].color.a <= 0.) { return; }
    let g = groups[i];
    let d = draws[g];
    let c = vec4f(d.center,1.);
    var model = instances[i].model;
    let h = (model * c).y - camera.environment.y;
    // A long, thin roller spans far less height than its bounding sphere.
    let r = d.half_size;
    let radius = dot(abs(vec3f(model[0].y,model[1].y,model[2].y)), r);
    if (h + radius < 0. || h - radius > 18.) { return; }
    model[0].y = -model[0].y;
    model[1].y = -model[1].y;
    model[2].y = -model[2].y;
    model[3].y = 2.*camera.environment.y - model[3].y;
    let m = transpose(camera.vp*model);
    if (outside_frustum(m,d)) { return; }
    let w = dot(m[3],c);
    let near = w - dot(abs(m[3].xyz), r);
    // Only the first 18 metres of the reflected path have weight.
    let low = max(h-radius,0.);
    if (near * low > 18.*(camera.eye.y - camera.environment.y + low)) { return; }
    if (near > 0.) {
        let ndc = vec2f(dot(m[0],c), dot(m[1],c)) / w;
        if (all(projected_span(m,ndc,r) < vec2f(2.*near))) { return; }
    }
    let slot = atomicAdd(&indirect[g].count,1u);
    visible[d.first_instance + slot] = i;
}
