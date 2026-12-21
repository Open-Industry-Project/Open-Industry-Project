// Four 832 x 96 walls above an 832 x 384 plan. Edges stay aligned through mip 5.
const wall_strip = 0.125;
const plan_start = 4.*wall_strip;
const plan_height = 1.-plan_start;
struct Room {
    origin: vec4f, // slab centre and deck height
    basis: vec4f,  // local X axis and half extents
    lamp: vec2f,   // fixture height and roof coverage
    wall_filter: vec2f, // texel density for the X and Z elevations
    sky: vec4f,    // linear backdrop for translucent wall glass
}

fn local_direction(v: vec3f) -> vec3f {
    let x = room.basis.xy;
    return vec3f(dot(v.xz,x),v.y,dot(v.xz,vec2f(-x.y,x.x)));
}

fn half_size() -> vec3f {
    return vec3f(room.basis.z,room.origin.w,room.basis.w);
}

// The roof repeats every ten metres. Keep both perimeter rows and
// two inner rows, with enough room for filtered samples on either side.
const roof_span = vec2f(60.,40.);
fn roof_uv(point: vec2f, extent: vec2f) -> vec2f {
    let margin = .5*(roof_span-10.);
    let repeat = floor((point-margin)/10.)*10.;
    let shift = clamp(repeat,vec2f(0.),max(vec2f(0.),extent-roof_span));
    return (point-shift)/min(extent,roof_span);
}
